/**
 * family.js —— 会话家族发现（谁是这个会话的后代）· v2
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 本文件改编自 **better-dsh-session-deletetool**（MIT License）
 * Copyright (c) 2026 陆知辰 (Lzcdebear)
 * 上游仓库：https://github.com/Lzcdebear/better-dsh-session-deletetool
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## v2 的关键修正（外部评审 B-6 / S-5 / S-6 / D-08）
 *
 * v1 把 `subagentCatalog` 里的每个 id **无条件**标成 `subagent`，且规定
 * 「subagent 标签优先于 derived」⇒ fork 派生一旦混进目录就再也无法改回，
 * 会在自动清理里被**不可逆真删**。
 *
 * 官方权威判据在
 * `$A/dsh-api-session-controller/lib/types/archived-session-gate.js`：
 *   `if (header.origin !== 'subagent' || header.parentSession === undefined) return false;`
 *   注释原话： a fork of an archived Session is an independent conversation
 *
 * ⇒ v2 **只认 `header.origin === 'subagent'`**；catalog / 名册只用来「发现」，
 * 不用来「定性」。无法从 header 确证的后代**保守标 derived**（不自动删）。
 *
 * 另一处修正（S-5）：v1 的 BFS 用 `collected.get(id)` 在 add 之前判断是否入队，
 * 导致「已由目录发现的节点」不再往下展开 header 血缘孙辈。v2 用独立的
 * `expanded` 集合控制展开，与 `discovered` 解耦。
 */

/** 合法 session id 形状（与 deletetool 一致）。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
/** 血缘遍历深度上限。 */
const MAX_LINEAGE_DEPTH = 64;
/** 后代数量上限。 */
const MAX_DESCENDANTS = 200;

/** 两类后代的标签。 */
export const DESCENDANT_KINDS = Object.freeze({
	subagent: "subagent",
	derived: "derived",
});

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 从父会话自己的 `subagentCatalog` 投影往下走，收集 id（**不定性**）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rootId - 起点会话 id。
 * @param {string[]} warnings - 可恢复失败的收集器。
 * @returns {Promise<Array<{id: string, depth: number, parentId?: string, cwd?: string}>>} 层级行。
 */
async function walkSubagentCatalog(ctx, rootId, warnings) {
	const query = ctx.get("sessionQuery");
	if (query === undefined || typeof query.observeSession !== "function") {
		warnings.push("sessionQuery 服务不可用，子智能体目录没有读到");
		return [];
	}
	const rows = [];
	const visited = new Set([rootId]);
	let frontier = [{ id: rootId, depth: 0 }];
	while (frontier.length > 0) {
		const next = [];
		for (const node of frontier) {
			let observation;
			try {
				observation = await query.observeSession(node.id);
				// DSH 0.3.0：观察结果把投影放在 `projections.values` 下
				// （旧版曾用 `projection`）。优先读新形状，兼容旧 fake/宿主。
				const catalog =
					observation?.projections?.values?.subagentCatalog ??
					observation?.projection?.subagentCatalog;
				const children = Array.isArray(catalog) ? catalog : [];
				for (const child of children) {
					const id = typeof child?.id === "string" ? child.id : undefined;
					if (id === undefined || !SESSION_ID_PATTERN.test(id) || visited.has(id)) continue;
					visited.add(id);
					const row = {
						id,
						depth: node.depth + 1,
						parentId: node.id,
						...(typeof child?.cwd === "string" ? { cwd: child.cwd } : {}),
					};
					rows.push(row);
					next.push({ id, depth: row.depth });
					if (rows.length >= MAX_DESCENDANTS) return rows;
				}
			} catch (error) {
				warnings.push(`读取子智能体目录失败（${node.id}）：${messageOf(error)}`);
			} finally {
				// 观察 lease 会钉住查询缓存；DSH 的释放器在 Symbol.dispose 上。
				const release = observation?.[Symbol.dispose];
				if (typeof release === "function") {
					try {
						release.call(observation);
					} catch {
						// 释放失败不改变删除判断。
					}
				}
			}
		}
		frontier = next;
	}
	return rows;
}

/**
 * 收集一个会话的**全部后代**，并按官方门禁口径定性。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 根会话 id。
 * @param {string[]} [warnings] - 可恢复失败的收集器。
 * @returns {Promise<Array<{id: string, depth: number, kind: string, parentId?: string, cwd?: string, title: string}>>} 后代列表（深度降序）。
 */
export async function gatherDescendants(ctx, sessionId, warnings = []) {
	/** @type {Map<string, {origin?: string, parentSession?: string, cwd?: string, title?: string}>} */
	const infoById = new Map();
	/** @type {Map<string, object[]>} */
	const childrenByParent = new Map();

	const query = ctx.get("sessionQuery");
	if (query === undefined || typeof query.listSessions !== "function") {
		warnings.push("sessionQuery 服务不可用，无法判定后代血统；本轮所有后代按 derived 保守处理");
	} else {
		try {
			for (const record of await query.listSessions()) {
				const header = record?.header;
				if (header === undefined || typeof header.id !== "string" || !SESSION_ID_PATTERN.test(header.id)) continue;
				infoById.set(header.id, {
					origin: typeof header.origin === "string" ? header.origin : undefined,
					parentSession: typeof header.parentSession === "string" ? header.parentSession : undefined,
					cwd: typeof header.cwd === "string" ? header.cwd : undefined,
					title: typeof record?.title === "string"
						? record.title
						: (typeof header.title === "string" ? header.title : ""),
				});
				const parent = infoById.get(header.id)?.parentSession;
				if (parent === undefined) continue;
				if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
				childrenByParent.get(parent).push(header);
			}
		} catch (error) {
			warnings.push(`读取会话血缘失败：${messageOf(error)}；本轮所有后代按 derived 保守处理`);
		}
	}

	/** @type {Map<string, {depth: number, parentId?: string, cwd?: string}>} */
	const discovered = new Map();
	/**
	 * 记一个被发现的 id（只记位置，不定性）。
	 * @param {unknown} rawId - id。
	 * @param {number} depth - 深度。
	 * @param {string|undefined} parentId - 父 id。
	 * @param {string|undefined} cwd - 工作目录。
	 * @returns {void}
	 */
	const add = (rawId, depth, parentId, cwd) => {
		if (typeof rawId !== "string" || rawId === sessionId || !SESSION_ID_PATTERN.test(rawId)) return;
		const parent = typeof parentId === "string" && SESSION_ID_PATTERN.test(parentId) ? parentId : undefined;
		const path = typeof cwd === "string" && cwd !== "" ? cwd : undefined;
		const existing = discovered.get(rawId);
		if (existing === undefined) {
			discovered.set(rawId, {
				depth,
				...(parent === undefined ? {} : { parentId: parent }),
				...(path === undefined ? {} : { cwd: path }),
			});
			return;
		}
		existing.depth = Math.min(existing.depth, depth);
		if (existing.parentId === undefined && parent !== undefined) existing.parentId = parent;
		if (existing.cwd === undefined && path !== undefined) existing.cwd = path;
	};

	// ① 父会话自己的子智能体目录（只发现，不定性）
	for (const node of await walkSubagentCatalog(ctx, sessionId, warnings)) {
		add(node.id, node.depth, node.parentId, node.cwd);
	}

	// ② 子智能体服务的后代清单
	const subagents = ctx.get("subagents");
	if (subagents === undefined || typeof subagents.listDescendants !== "function") {
		warnings.push("subagents 服务不可用，子智能体名册没有读到");
	} else {
		try {
			const entries = await subagents.listDescendants(sessionId);
			if (Array.isArray(entries)) {
				for (const entry of entries) {
					add(
						entry?.id,
						typeof entry?.depth === "number" ? entry.depth : 1,
						typeof entry?.parentId === "string" ? entry.parentId : undefined,
					);
				}
			}
		} catch (error) {
			warnings.push(`读取子智能体名册失败：${messageOf(error)}`);
		}
	}

	// ③ header 血缘 BFS（用独立的 expanded 控制展开，修掉 v1 的 S-5）
	const expanded = new Set([sessionId]);
	let frontier = [sessionId];
	for (let depth = 1; frontier.length > 0 && depth <= MAX_LINEAGE_DEPTH; depth += 1) {
		const next = [];
		for (const parentId of frontier) {
			for (const header of childrenByParent.get(parentId) ?? []) {
				if (expanded.has(header.id)) continue;
				expanded.add(header.id);
				add(header.id, depth, parentId, header.cwd);
				next.push(header.id);
				if (discovered.size >= MAX_DESCENDANTS) break;
			}
			if (discovered.size >= MAX_DESCENDANTS) break;
		}
		if (discovered.size >= MAX_DESCENDANTS) break;
		frontier = next;
	}

	// ④ 统一按官方门禁口径定性：只认 header.origin === 'subagent'
	const list = [];
	for (const [id, placement] of discovered.entries()) {
		const info = infoById.get(id);
		let kind = DESCENDANT_KINDS.derived;
		if (info?.origin === "subagent") kind = DESCENDANT_KINDS.subagent;
		else if (info === undefined) {
			warnings.push(`后代 ${id} 没有可读 header，无法确定血统 ⇒ 保守标 derived（不会自动删除）`);
		}
		list.push({
			id,
			depth: placement.depth,
			kind,
			...(placement.parentId === undefined ? {} : { parentId: placement.parentId }),
			...(placement.cwd === undefined ? {} : { cwd: placement.cwd }),
			title: info?.title ?? "",
		});
	}
	list.sort((left, right) => right.depth - left.depth || left.id.localeCompare(right.id));
	return list;
}

/**
 * 给 `/inspect` 用的只读清单：在家族树上补 busy / 标题。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 根会话 id。
 * @param {(id: string) => Promise<boolean>} busyOf - 忙判定回调（由 trash-ops 注入，避免模块循环）。
 * @returns {Promise<{targets: object[], derived: string[], warnings: string[]}>} 清单。
 */
export async function inspectFamily(ctx, sessionId, busyOf) {
	const warnings = [];
	const descendants = await gatherDescendants(ctx, sessionId, warnings);
	const targets = [];
	for (const row of descendants) {
		targets.push({ ...row, busy: await busyOf(row.id) });
	}
	return {
		targets,
		derived: descendants.filter((row) => row.kind === DESCENDANT_KINDS.derived).map((row) => row.id),
		warnings,
	};
}
