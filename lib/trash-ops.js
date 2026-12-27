/**
 * trash-ops.js —— 回收站的核心动作（入站 / 完成排队 / 还原 / 清单 / 真删）· v2
 *
 * ## 三层模型（不变）
 * 状态层 = DSH 原生归档集合；台账层 = `$DSH_HOME/session-mytrash.json`；
 * 数据层 = 日志原地不动，只有 purge 才真删。
 *
 * ## v2 不变量
 * 1. **pending 由 `completePending()` 独立完成**，绝不复用 `moveToTrash`（B-1）。
 * 2. **先写台账再归档**：归档成功但台账写失败时，pending 条目仍在，
 *    下一轮 `completePending` 检测到 `isArchived` 会补成 trashed（B-8）。
 * 3. **purge 整组先判忙**，全组空闲才开删；任一忙则整组暂缓、父条目保留（B-6/B-7）。
 * 4. **一致性闸**：台账说在回收站但归档集合里没有 ⇒ `orphaned`，绝不自动真删。
 * 5. **fork 派生不自动删**：血统定性只认 `header.origin === 'subagent'`（D-08）。
 * 6. **手动删除两阶段**：`/inspect` 出清单，`/purge` 带 `confirm`，服务端复核（B-4）。
 * 7. 归档会清 pin、`unarchiveSession` 不恢复 pin ⇒ 入站前存快照，还原时按快照恢复。
 */

import {
	readLedger, withLedger, sanitizeConfig, expiryInfo, listEntries,
	DEFAULT_CONFIG, SESSION_ID_PATTERN,
} from "./ledger.js";
import { isSessionBusy } from "./activity.js";
import { gatherDescendants, inspectFamily, DESCENDANT_KINDS } from "./family.js";
import { removeSession, directoryFromSnapshot } from "./remove-session.js";

/** 入站来源：手动。 */
export const REASON_MANUAL = "manual";
/** 入站来源：交接。 */
export const REASON_HANDOFF = "handoff";
/** 入站来源：把原生归档会话转入回收站。 */
export const REASON_ADOPT = "adopt";

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 取归档注册表。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @returns {object|undefined} registry。
 */
function registryOf(ctx) {
	return ctx.get("workspaceRegistry");
}

/**
 * 会话在原生归档集合里吗（**唯一真相**）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 在归档集合里为 true。
 */
export function isArchived(ctx, sessionId) {
	const registry = registryOf(ctx);
	if (registry === undefined) return false;
	try {
		const ids = registry.archivedSessionIds;
		return Array.isArray(ids) && ids.includes(sessionId);
	} catch {
		return false;
	}
}

/**
 * 会话当前是置顶的吗。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 置顶为 true。
 */
export function isPinned(ctx, sessionId) {
	const registry = registryOf(ctx);
	if (registry === undefined) return false;
	try {
		const ids = registry.pinnedSessionIds;
		return Array.isArray(ids) && ids.includes(sessionId);
	} catch {
		return false;
	}
}

/**
 * 算出到期时间戳。
 * @param {number|null} retentionDays - 保留天数；null = 永久。
 * @param {number} from - 起算时刻。
 * @returns {number|null} 到期时刻；null = 永久。
 */
export function computeExpireAt(retentionDays, from = Date.now()) {
	if (retentionDays === null || retentionDays === undefined) return null;
	const days = Number(retentionDays);
	if (!Number.isFinite(days) || days <= 0) return null;
	return from + Math.floor(days) * 24 * 60 * 60 * 1000;
}

/**
 * 规范化保留期输入。0 是非法值（会被误读成「立刻删」），永久保留用 null。
 * @param {unknown} value - 输入值。
 * @param {number|null} fallback - 缺省值。
 * @returns {number|null} 天数或 null。
 */
function normalizeRetention(value, fallback) {
	if (value === undefined) return fallback ?? DEFAULT_CONFIG.retentionDays;
	if (value === null) return null;
	const days = Number(value);
	if (days === 0) throw new Error("retentionDays 不能为 0；永久保留请传 null");
	if (!Number.isFinite(days) || days <= 0) throw new Error("retentionDays 必须是正整数或 null");
	return Math.floor(days);
}

/**
 * 找出会话当前属于哪个工作区。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {string} 工作区 id；找不到返回空串。
 */
function workspaceIdOf(ctx, sessionId) {
	const registry = registryOf(ctx);
	if (registry === undefined || typeof registry.list !== "function") return "";
	for (const workspace of registry.list()) {
		const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [];
		if (ids.includes(sessionId)) return String(workspace?.id ?? "");
	}
	return "";
}

/**
 * 标题缓存（会话 id → 标题 + 读取时间）。
 *
 * ⚠️ 真机实测（2026-11-12）：`sessionQuery.readTitleSnapshots` 会把每个会话的
 * **完整语料**读一遍才能折出标题 —— 30 条原生归档会话时 `/list` 要 3~4 秒，
 * 面板点「还原」后计数要好几秒才更新。标题几乎不变，这里加一层短 TTL 缓存：
 * 命中即返回，只对缺失的 id 发请求。
 */
const titleCache = new Map();

/** 标题缓存有效期（毫秒）。 */
const TITLE_TTL_MS = 5 * 60 * 1000;

/** 标题缓存条目上限（超出就丢掉最老的一批）。 */
const TITLE_CACHE_MAX = 500;

/**
 * 读会话标题（读不到就退回工作区目录名，再退回 id）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {string} cwd - 会话工作目录。
 * @returns {Promise<string>} 标题。
 */
async function titleOf(ctx, sessionId, cwd) {
	const cached = titleCache.get(sessionId);
	if (cached !== undefined && Date.now() - cached.at < TITLE_TTL_MS) return cached.title;
	const query = ctx.get("sessionQuery");
	if (query !== undefined && typeof query.readTitleSnapshots === "function") {
		try {
			const results = await query.readTitleSnapshots([sessionId]);
			if (Array.isArray(results)) {
				for (const result of results) {
					if (result?.status !== "fulfilled") continue;
					const title = result.value?.title?.title;
					if (typeof title === "string" && title.trim() !== "") {
						titleCache.set(sessionId, { title, at: Date.now() });
						return title;
					}
				}
			}
		} catch { /* 标题是可选的 */ }
	}
	if (typeof cwd === "string" && cwd !== "") {
		const parts = cwd.split("/").filter((part) => part !== "");
		const last = parts[parts.length - 1];
		if (typeof last === "string" && last !== "") return last;
	}
	return sessionId;
}

/**
 * 批量读标题（给 nativeArchived 分区用）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string[]} ids - 会话 id 列表。
 * @returns {Promise<Record<string, string>>} id → 标题。
 */
async function titlesOf(ctx, ids) {
	const out = {};
	const now = Date.now();
	const missing = [];
	for (const id of ids) {
		const hit = titleCache.get(id);
		if (hit !== undefined && now - hit.at < TITLE_TTL_MS) {
			out[id] = hit.title;
		} else {
			missing.push(id);
			out[id] = id;
		}
	}
	if (missing.length === 0) return out;
	const query = ctx.get("sessionQuery");
	if (query === undefined || typeof query.readTitleSnapshots !== "function") return out;
	try {
		const results = await query.readTitleSnapshots(missing);
		if (!Array.isArray(results)) return out;
		results.forEach((result, index) => {
			const id = missing[index];
			if (typeof id !== "string") return;
			const title = result?.value?.title?.title;
			if (typeof title === "string" && title.trim() !== "") {
				out[id] = title;
				titleCache.set(id, { title, at: Date.now() });
			}
		});
	} catch { /* 标题是可选的 */ }
	if (titleCache.size > TITLE_CACHE_MAX) {
		const entries = [...titleCache.entries()].sort((a, b) => a[1].at - b[1].at);
		for (const [id] of entries.slice(0, titleCache.size - TITLE_CACHE_MAX)) titleCache.delete(id);
	}
	return out;
}

/**
 * 读会话的持久化快照（公开 API）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object|undefined>} snapshot；读不到返回 undefined。
 */
async function snapshotOf(ctx, sessionId) {
	const persistence = ctx.get("sessionPersistence");
	if (persistence === undefined || typeof persistence.stat !== "function") return undefined;
	try {
		return await persistence.stat(sessionId);
	} catch {
		return undefined;
	}
}

/**
 * 收集入站元数据。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<{title: string, cwd: string, artifactDirectory: string, workspaceId: string, pinned: boolean}>} 元数据。
 */
async function collectMeta(ctx, sessionId) {
	const snapshot = await snapshotOf(ctx, sessionId);
	const cwd = typeof snapshot?.header?.cwd === "string" ? snapshot.header.cwd : "";
	return {
		cwd,
		artifactDirectory: directoryFromSnapshot(snapshot) ?? "",
		title: await titleOf(ctx, sessionId, cwd),
		workspaceId: workspaceIdOf(ctx, sessionId),
		pinned: isPinned(ctx, sessionId),
	};
}

/**
 * 造一条台账条目。
 * @param {object} fields - 字段。
 * @returns {object} 条目。
 */
function makeEntry(fields) {
	return {
		sessionId: fields.sessionId,
		title: fields.title ?? "",
		cwd: fields.cwd ?? "",
		artifactDirectory: fields.artifactDirectory ?? "",
		workspaceId: fields.workspaceId ?? "",
		pinned: fields.pinned === true,
		state: fields.state ?? "pending",
		reason: fields.reason ?? REASON_MANUAL,
		requestedAt: fields.requestedAt ?? Date.now(),
		trashedAt: fields.trashedAt ?? 0,
		expireAt: fields.expireAt ?? null,
		purgeAfter: fields.purgeAfter ?? null,
		// 最早允许归档的时刻；0 = 没有延迟窗口。
		notBefore: fields.notBefore ?? 0,
		retentionDays: fields.retentionDays === undefined ? null : fields.retentionDays,
		bytes: 0,
		note: fields.note ?? "",
	};
}

/**
 * 整条写入台账。
 * @param {string} sessionId - 会话 id。
 * @param {object} entry - 条目。
 * @returns {Promise<void>} 完成。
 */
async function putEntry(sessionId, entry) {
	await withLedger((ledger) => {
		ledger.entries[sessionId] = entry;
		return { ledger, result: undefined };
	});
}

/**
 * 局部更新台账条目（不存在则不动）。
 * @param {string} sessionId - 会话 id。
 * @param {object} patch - 字段补丁。
 * @returns {Promise<object|null>} 更新后的条目。
 */
async function patchEntry(sessionId, patch) {
	return withLedger((ledger) => {
		const current = ledger.entries[sessionId];
		if (current === undefined) return { ledger, result: null };
		const next = { ...current, ...patch, sessionId };
		ledger.entries[sessionId] = next;
		return { ledger, result: next };
	});
}

/**
 * 删除台账条目。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<void>} 完成。
 */
async function dropEntry(sessionId) {
	await withLedger((ledger) => {
		delete ledger.entries[sessionId];
		return { ledger, result: undefined };
	});
}

/**
 * 校验 sessionId，非法直接抛（路由层会转成 400）。
 * @param {unknown} raw - 输入。
 * @returns {string} 合法 id。
 */
function validSessionId(raw) {
	const id = String(raw ?? "");
	if (!SESSION_ID_PATTERN.test(id)) {
		const error = new Error("非法 sessionId");
		error.code = "bad-request";
		throw error;
	}
	return id;
}

// ───────────────────────────── 入站 / 排队 ─────────────────────────────

/**
 * 入站（归档 + 记账）。
 * 幂等：台账里已有该 id 时**原样返回，不改任何字段**（v1 的 S-2 会给 pending 算到期时间）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {object} options - 选项。
 * @param {string} options.sessionId - 会话 id。
 * @param {string} [options.reason] - manual / handoff / adopt。
 * @param {number|null} [options.retentionDays] - 覆盖保留期；null = 永久。
 * @param {string} [options.note] - 备注。
 * @returns {Promise<object>} 结果。
 */
export async function moveToTrash(ctx, options) {
	const sessionId = validSessionId(options?.sessionId);
	const reason = options.reason === REASON_HANDOFF ? REASON_HANDOFF : REASON_MANUAL;
	const registry = registryOf(ctx);
	if (registry === undefined) return { ok: false, code: "no-registry", message: "workspaceRegistry 未挂载" };

	const ledger = readLedger();
	const existing = ledger.entries[sessionId];
	if (existing !== undefined) {
		return { ok: true, state: existing.state, entry: existing, message: "已在回收站中（未改动）" };
	}

	let retentionDays;
	try {
		retentionDays = normalizeRetention(options.retentionDays, ledger.config.retentionDays);
	} catch (error) {
		return { ok: false, code: "bad-retention", message: messageOf(error) };
	}

	const now = Date.now();
	const meta = await collectMeta(ctx, sessionId);
	const note = typeof options.note === "string" && options.note !== ""
		? options.note
		: (reason === REASON_HANDOFF ? "交接后自动入站" : "");

	// ⚠️ 交接来源有**延迟窗口**：交接完成后先等 N 分钟（默认 60）再入站，
	// 给用户「交接完可能还会回旧会话翻东西」的余地。
	// 窗口期内即使会话空闲也不归档 ⇒ notBefore 之前一律不碰。
	const delayMinutes = reason === REASON_HANDOFF
		? Math.max(0, Number(ledger.config.handoffDelayMinutes ?? 0))
		: 0;
	const notBefore = delayMinutes > 0 ? now + delayMinutes * 60_000 : 0;

	// B-8：先写 pending 台账，再归档 ⇒ 任一步失败都留可恢复中间态。
	const pending = makeEntry({
		...meta,
		sessionId,
		state: "pending",
		reason,
		requestedAt: now,
		notBefore,
		retentionDays,
		note,
	});
	await putEntry(sessionId, pending);

	if (notBefore > Date.now()) {
		return {
			ok: true, state: "pending", entry: pending,
			message: `已排队：交接后 ${delayMinutes} 分钟再移入回收站（期间不会打断正在进行的工作）`,
		};
	}

	if (await isSessionBusy(ctx, sessionId)) {
		return {
			ok: true, state: "pending", entry: pending,
			message: "会话正在运行，已排队；空闲后自动移入回收站，不会打断正在进行的工作",
		};
	}

	try {
		await registry.archiveSession(sessionId);
	} catch (error) {
		// 会话不存在 ⇒ 没有可入站的东西，直接丢弃（否则会永远排队）（R-07）。
		if (error?.name === "WorkspaceUnknownSessionError") {
			await dropEntry(sessionId);
			return { ok: false, code: "not-found", message: "会话不存在，未入站" };
		}
		const failed = await patchEntry(sessionId, { note: `归档失败，等待重试：${messageOf(error)}` });
		return {
			ok: true, state: "pending", entry: failed ?? pending,
			message: `归档失败，已排队重试：${messageOf(error)}`,
		};
	}

	const trashedAt = Date.now();
	const trashed = await patchEntry(sessionId, {
		state: "trashed",
		trashedAt,
		expireAt: computeExpireAt(retentionDays, trashedAt),
		purgeAfter: null,
	});
	return { ok: true, state: "trashed", entry: trashed, message: "已进回收站" };
}

/**
 * **完成 pending**（sweeper 专用，B-1 的核心修复）。
 * 绝不调用 moveToTrash，避免撞幂等分支。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object>} 结果。
 */
export async function completePending(ctx, sessionId) {
	const ledger = readLedger();
	const entry = ledger.entries[sessionId];
	if (entry === undefined || entry.state !== "pending") {
		return { ok: false, code: "not-pending", message: "不是待入站条目" };
	}

	const now = Date.now();
	// 归档已经生效（B-8 的中间态，或用户在原生视图手动归档）⇒ 直接补齐台账。
	if (isArchived(ctx, sessionId)) {
		const trashedAt = entry.trashedAt > 0 ? entry.trashedAt : now;
		const updated = await patchEntry(sessionId, {
			state: "trashed",
			trashedAt,
			expireAt: computeExpireAt(entry.retentionDays, trashedAt),
			purgeAfter: null,
		});
		return { ok: true, state: "trashed", entry: updated, message: "已补齐归档状态" };
	}

	// ⚠️ 延迟窗口（交接来源）：notBefore 之前**一律不归档**，哪怕会话已经空闲。
	// 「交接后延迟 N 分钟」就是这个字段在起作用。
	const notBefore = Number(entry.notBefore ?? 0);
	if (notBefore > 0 && now < notBefore) {
		const minutesLeft = Math.ceil((notBefore - now) / 60_000);
		return {
			ok: true, state: "pending", deferred: true, entry,
			message: `等待延迟窗口（还有 ${minutesLeft} 分钟）`,
		};
	}

	// 排队超时标记（R-07）：超过 pendingTimeoutMinutes 就在条目上写明已排队时长，
	// 让用户看得见「它不是卡住了，而是那个会话一直在跑」。
	// ⚠️ 延迟窗口**不计入**排队超时：窗口期内会话一直忙也不该被丢弃
	//（否则 60 分钟延迟 + 30 分钟超时会先把交接条目丢掉，功能静默失效）。
	const timeoutMinutes = Number(ledger.config.pendingTimeoutMinutes);
	const waitedMinutes = Math.floor((now - (entry.requestedAt > 0 ? entry.requestedAt : now)) / 60_000);
	const delayMinutes = notBefore > 0
		? Math.ceil((notBefore - (entry.requestedAt > 0 ? entry.requestedAt : now)) / 60_000)
		: 0;
	const effectiveTimeout = Math.max(timeoutMinutes, delayMinutes + timeoutMinutes);
	const stalled = effectiveTimeout > 0 && waitedMinutes >= effectiveTimeout;

	if (await isSessionBusy(ctx, sessionId)) {
		const updated = stalled
			? await patchEntry(sessionId, { note: `已排队 ${waitedMinutes} 分钟（会话仍在运行，可手动取消排队）` })
			: null;
		return {
			ok: true, state: "pending", deferred: true, entry: updated,
			message: stalled ? `已排队 ${waitedMinutes} 分钟` : "仍在运行，继续排队",
		};
	}

	const registry = registryOf(ctx);
	if (registry === undefined) return { ok: false, code: "no-registry", message: "workspaceRegistry 未挂载" };
	try {
		await registry.archiveSession(sessionId);
	} catch (error) {
		// 会话根本不存在（宿主抛 WorkspaceUnknownSessionError）⇒ 没有可入站的东西，
		// 丢弃条目，别让它永远排队（R-07）。
		if (error?.name === "WorkspaceUnknownSessionError") {
			await dropEntry(sessionId);
			return { ok: true, state: "dropped", dropped: true, message: "会话已不存在，已丢弃该排队条目" };
		}
		if (stalled) {
			const marked = await patchEntry(sessionId, {
				note: `已排队 ${waitedMinutes} 分钟（归档失败：${messageOf(error)}）`,
			});
			return { ok: true, state: "pending", deferred: true, entry: marked, message: `已排队 ${waitedMinutes} 分钟` };
		}
		return { ok: false, code: "archive-failed", message: messageOf(error) };
	}
	const updated = await patchEntry(sessionId, {
		state: "trashed",
		trashedAt: now,
		expireAt: computeExpireAt(entry.retentionDays, now),
		purgeAfter: null,
	});
	return { ok: true, state: "trashed", entry: updated, message: "已移入回收站" };
}

/**
 * 取消 pending 排队（D-09：必须给用户出口）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object>} 结果。
 */
export async function cancelPending(ctx, sessionId) {
	const id = validSessionId(sessionId);
	const entry = readLedger().entries[id];
	if (entry === undefined || entry.state !== "pending") {
		return { ok: false, code: "not-pending", message: "不是待入站条目" };
	}
	await dropEntry(id);
	return { ok: true, message: "已取消排队" };
}

/**
 * 把「原生归档集合里有、台账里没有」的会话登记进回收站（D-13 第三种分歧）。
 * 不重复调用 archiveSession，避免依赖它的幂等性。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {object} options - 选项。
 * @param {string} options.sessionId - 会话 id。
 * @param {number|null} [options.retentionDays] - 覆盖保留期。
 * @returns {Promise<object>} 结果。
 */
export async function adopt(ctx, options) {
	const id = validSessionId(options?.sessionId);
	const ledger = readLedger();
	const existing = ledger.entries[id];
	if (existing !== undefined && existing.state !== "orphaned") {
		return { ok: true, state: existing.state, entry: existing, message: "已在台账中（未改动）" };
	}

	let retentionDays;
	try {
		retentionDays = normalizeRetention(options.retentionDays, ledger.config.retentionDays);
	} catch (error) {
		return { ok: false, code: "bad-retention", message: messageOf(error) };
	}

	// ⚠️ R-05：orphaned 条目（会话已被移出归档）走「重新归档 + 改回 trashed」，
	// 否则面板的「重新入站」按钮点了只是 no-op（会话还是没归档，台账还是 orphaned）。
	if (existing !== undefined && existing.state === "orphaned") {
		const registry = registryOf(ctx);
		if (registry === undefined) return { ok: false, code: "no-registry", message: "workspaceRegistry 未挂载" };
		if (!isArchived(ctx, id)) {
			try {
				await registry.archiveSession(id);
			} catch (error) {
				return { ok: false, code: "adopt-failed", message: `重新归档失败：${messageOf(error)}` };
			}
		}
		const now = Date.now();
		const meta = await collectMeta(ctx, id);
		const entry = makeEntry({
			...existing,
			...meta,
			sessionId: id,
			state: "trashed",
			reason: existing.reason ?? REASON_ADOPT,
			requestedAt: existing.requestedAt ?? now,
			trashedAt: now,
			expireAt: computeExpireAt(retentionDays, now),
			purgeAfter: null,
			retentionDays,
			note: "从 orphaned 重新转入回收站",
		});
		await putEntry(id, entry);
		return { ok: true, state: "trashed", entry, message: "已重新转入回收站" };
	}

	if (!isArchived(ctx, id)) {
		return { ok: false, code: "not-archived", message: "该会话未归档，请用 /trash 入站" };
	}
	const now = Date.now();
	const meta = await collectMeta(ctx, id);
	const entry = makeEntry({
		...meta,
		sessionId: id,
		state: "trashed",
		reason: REASON_ADOPT,
		requestedAt: now,
		trashedAt: now,
		expireAt: computeExpireAt(retentionDays, now),
		retentionDays,
		note: "从原生归档转入回收站",
	});
	await putEntry(id, entry);
	return { ok: true, state: "trashed", entry, message: "已转入回收站" };
}

// ───────────────────────────── 还原 / 记录出口 ─────────────────────────────

/**
 * 还原一个会话（解除归档 + 按快照恢复置顶 + 清台账）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rawId - 会话 id。
 * @returns {Promise<object>} 结果。
 */
export async function restore(ctx, rawId) {
	const id = validSessionId(rawId);
	const registry = registryOf(ctx);
	if (registry === undefined) return { ok: false, code: "no-registry", message: "workspaceRegistry 未挂载" };
	const entry = readLedger().entries[id];

	if (!isArchived(ctx, id)) {
		await dropEntry(id);
		return {
			ok: true,
			alreadyRestored: true,
			message: entry?.state === "orphaned"
				? "已移除回收站记录（会话仍在原处）"
				: "它已经不在归档里了，已按还原处理",
		};
	}

	let pinnedRestored = false;
	try {
		await registry.unarchiveSession(id);
		if (entry?.pinned === true && typeof registry.pinSession === "function") {
			await registry.pinSession(id);
			pinnedRestored = true;
		}
	} catch (error) {
		return { ok: false, code: "restore-failed", message: `还原失败：${messageOf(error)}` };
	}
	await dropEntry(id);
	return { ok: true, pinnedRestored, message: pinnedRestored ? "已还原并恢复置顶" : "已还原" };
}

/**
 * 只删台账记录，不碰归档集合、不碰文件（orphaned 的出口）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rawId - 会话 id。
 * @returns {Promise<object>} 结果。
 */
export async function discard(ctx, rawId) {
	const id = validSessionId(rawId);
	await dropEntry(id);
	return { ok: true, message: "已移除回收站记录（会话本身未改动）" };
}

// ───────────────────────────── 列表 / 清单 ─────────────────────────────

/**
 * 列出回收站条目（**纯读，不写盘**，S-3）+ 原生归档分区 + 配置。
 * cwd 做路径脱敏（只给末级目录名），避免局域网信息泄漏面扩大（D-16.6）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @returns {Promise<object>} 列表结果。
 */
export async function listTrash(ctx) {
	const ledger = readLedger();
	const now = Date.now();
	const entries = listEntries(ledger).map((entry) => {
		const expiry = expiryInfo(entry, now);
		const parts = String(entry.cwd ?? "").split("/").filter((p) => p !== "");
		return {
			...entry,
			cwd: parts.length > 0 ? `…/${parts[parts.length - 1]}` : "",
			archived: isArchived(ctx, entry.sessionId),
			remainingMs: expiry.remainingMs,
			expired: expiry.expired,
			graceRemainingMs: expiry.graceRemainingMs,
			permanent: entry.expireAt === null,
			// pending 已经排了多久（毫秒）——让面板能显示「已排队 N 分钟」（R-07）。
			waitingMs: entry.state === "pending"
				? Math.max(0, now - (entry.requestedAt > 0 ? entry.requestedAt : now))
				: 0,
			// 交接延迟窗口：最早允许归档的时刻 + 还剩多少毫秒（面板显示倒计时）。
			notBefore: Number(entry.notBefore ?? 0),
			delayRemainingMs: Number(entry.notBefore ?? 0) > 0
				? Math.max(0, Number(entry.notBefore) - now)
				: 0,
		};
	});

	let archivedIds = [];
	try {
		const ids = registryOf(ctx)?.archivedSessionIds;
		if (Array.isArray(ids)) archivedIds = ids.filter((id) => typeof id === "string" && ledger.entries[id] === undefined);
	} catch { /* 注册表不可用时分区为空 */ }
	const titles = await titlesOf(ctx, archivedIds);
	const nativeArchived = archivedIds.map((id) => ({ sessionId: id, title: titles[id] ?? id }));

	return { ok: true, entries, nativeArchived, config: ledger.config, now };
}

/**
 * 只读删除清单（两阶段协议的第一阶段，B-4）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rawId - 会话 id。
 * @returns {Promise<object>} 清单。
 */
export async function inspect(ctx, rawId) {
	const id = validSessionId(rawId);
	const warnings = [];
	const family = await inspectFamily(ctx, id, (sessionId) => isSessionBusy(ctx, sessionId));
	warnings.push(...family.warnings);
	const self = {
		id,
		kind: "self",
		depth: 0,
		busy: await isSessionBusy(ctx, id),
		title: readLedger().entries[id]?.title ?? id,
	};
	const entry = readLedger().entries[id];
	return {
		ok: true,
		sessionId: id,
		archived: isArchived(ctx, id),
		state: entry?.state ?? null,
		targets: [self, ...family.targets],
		derived: family.derived,
		warnings,
	};
}

// ───────────────────────────── 真删 ─────────────────────────────

/**
 * 真删一个回收站条目（连带删家族）。
 *
 * - `manual=false`（自动路径）：scope 默认 `subagents`，忙则**整组暂缓**。
 * - `manual=true`（手动路径）：scope 默认 `all`（含 derived），忙则回 409 `busy`；
 *   传了 `confirm` 时必须与服务端重新计算的清单一致，否则 409 `stale-inspect`。
 *
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rawId - 会话 id。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.manual] - 是否手动路径。
 * @param {"self"|"subagents"|"all"} [options.scope] - 级联范围。
 * @param {string[]} [options.confirm] - 客户端在 /inspect 里看到的 id 清单。
 * @returns {Promise<object>} 结果。
 */
export async function purge(ctx, rawId, options = {}) {
	const sessionId = validSessionId(rawId);
	const manual = options.manual === true;
	const scope = options.scope ?? (manual ? "all" : "subagents");
	const warnings = [];

	// 一致性闸：台账说在回收站，但原生归档集合里没有 ⇒ 用户取消过归档。
	if (!isArchived(ctx, sessionId)) {
		await patchEntry(sessionId, { state: "orphaned", expireAt: null, purgeAfter: null });
		return {
			ok: false, code: "orphaned", removed: [], deferred: [], derived: [], warnings,
			message: "该会话已被移出归档（可能你在原生归档视图取消过归档），已标为 orphaned；请用 /discard 或 /adopt 处理",
		};
	}

	const descendants = await gatherDescendants(ctx, sessionId, warnings);
	const derived = descendants
		.filter((row) => row.kind === DESCENDANT_KINDS.derived)
		.map((row) => row.id);
	const subagents = descendants.filter((row) => row.kind === DESCENDANT_KINDS.subagent);
	let targets = [];
	if (scope === "subagents") targets = subagents;
	else if (scope === "all") targets = descendants;

	// 两阶段清单复核（B-4）：confirm 传了才校验，没传（例如 /empty）不校验。
	if (manual && Array.isArray(options.confirm)) {
		const expected = [sessionId, ...targets.map((row) => row.id)].sort();
		const got = [...new Set(options.confirm)].sort();
		if (expected.length !== got.length || expected.some((id, index) => id !== got[index])) {
			return {
				ok: false, code: "stale-inspect", removed: [], deferred: [], derived, warnings,
				expected, message: "删除清单已变化，请重新确认",
			};
		}
	}

	// B-6/B-7：整组先判忙，全组空闲才开删。
	const allIds = [sessionId, ...targets.map((row) => row.id)];
	const busyIds = [];
	for (const id of allIds) {
		if (await isSessionBusy(ctx, id)) busyIds.push(id);
	}
	if (busyIds.length > 0) {
		if (manual) {
			return {
				ok: false, code: "busy", busy: busyIds, removed: [], deferred: [], derived, warnings,
				message: "以下会话仍在运行，未执行任何删除；请等空闲后重试",
			};
		}
		return {
			ok: true, deferred: busyIds, removed: [], derived, warnings,
			message: `整组仍在运行（${busyIds.length} 个），本轮不删任何条目，下一轮自动重试`,
		};
	}

	const removed = [];
	const failures = [];
	const ledger = readLedger();
	/**
	 * 删一个会话；`not-found` 视为「早已删掉」（幂等成功），不该把台账条目永久卡住（R-03）。
	 * @param {string} id - 会话 id。
	 * @returns {Promise<void>} 完成。
	 */
	const removeOne = async (id) => {
		const report = await removeSession(ctx, id, {
			cwd: ledger.entries[id]?.cwd,
			artifactDirectory: ledger.entries[id]?.artifactDirectory,
		});
		if (report.removed || report.reason === "not-found") {
			removed.push(id);
			return;
		}
		failures.push({ id, reason: report.reason, warnings: report.warnings });
	};
	// 深度降序：最深的后代先删，父会话最后删。
	for (const target of [...targets].sort((left, right) => right.depth - left.depth)) {
		await removeOne(target.id);
	}
	// ⚠️ R-04：后代没删干净 ⇒ **本轮不删父会话**。
	// 父会话一旦被删（归档状态 + 文件都没了），下一轮 isArchived(父) 为假 ⇒ 判 orphaned，
	// 剩余的后代就永远不会被重试 ⇒ 文件永久残留。
	if (failures.length === 0) {
		await removeOne(sessionId);
	} else {
		warnings.push(`有 ${failures.length} 个会话未删净，本轮保留父会话，下一轮整组重试`);
	}
	for (const failure of failures) {
		warnings.push(`${failure.id}: ${failure.reason} ${failure.warnings.join("; ")}`.trim());
	}

	if (failures.length === 0) {
		await dropEntry(sessionId);
	} else {
		// 有失败 ⇒ 父条目必须留在台账里，下一轮重新发现未删完的后代（B-7）。
		await patchEntry(sessionId, { note: `上次删除未完成：${failures.map((f) => f.id).join(", ")}` });
	}

	return {
		ok: failures.length === 0,
		...(failures.length > 0 ? { code: "partial-failure" } : {}),
		removed, deferred: [], derived, warnings, failures,
		message: failures.length === 0
			? `已删除 ${removed.length} 个会话`
			: `已删 ${removed.length} 个，${failures.length} 个失败（台账已保留，下轮重试）`,
	};
}

/**
 * 到期 → 进入 24h 宽限期（D-12）。graceHours=0 时返回 skipped，由 sweeper 直接 purge。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} rawId - 会话 id。
 * @returns {Promise<object>} 结果。
 */
export async function markExpiring(ctx, rawId) {
	const id = validSessionId(rawId);
	const ledger = readLedger();
	const entry = ledger.entries[id];
	if (entry === undefined || entry.state !== "trashed") {
		return { ok: false, code: "not-trashed", message: "不是 trashed 条目" };
	}
	const graceHours = Number(ledger.config.graceHours);
	if (!(graceHours > 0)) return { ok: false, code: "grace-disabled", message: "宽限期已关闭" };
	const updated = await patchEntry(id, {
		state: "expiring",
		purgeAfter: Date.now() + graceHours * 3600_000,
	});
	return { ok: true, state: "expiring", entry: updated, message: `已进入 ${graceHours} 小时反悔窗口` };
}

/**
 * 清空回收站：覆盖**全部**状态（S-7）。
 * trashed/expiring → purge；orphaned → discard；pending → cancel。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @returns {Promise<object>} 汇总。
 */
export async function emptyTrash(ctx) {
	const ledger = readLedger();
	const result = { ok: true, removed: [], discarded: [], cancelled: [], skipped: [], warnings: [] };
	for (const entry of listEntries(ledger)) {
		const id = entry.sessionId;
		if (entry.state === "pending") {
			const r = await cancelPending(ctx, id);
			if (r.ok) result.cancelled.push(id); else result.skipped.push({ id, reason: r.code });
		} else if (entry.state === "orphaned") {
			await discard(ctx, id);
			result.discarded.push(id);
		} else {
			const r = await purge(ctx, id, { manual: true, scope: "all" });
			if (r.ok) result.removed.push(...r.removed);
			else result.skipped.push({ id, reason: r.code });
			result.warnings.push(...r.warnings);
		}
	}
	return result;
}

// ───────────────────────────── 配置 ─────────────────────────────

/**
 * 读当前配置（纯读，不写盘）。
 * @returns {object} 配置。
 */
export function readConfig() {
	return readLedger().config;
}

/**
 * 改「交接后延迟入站」的分钟数，并把**已排队的交接条目**按新延迟重算。
 *
 * ⚠️ 为什么连已有条目一起改：延迟窗口管的就是「这条交接什么时候可以被归档」，
 * 用户把它从 60 改成 120，期望的是「以后（含现在这些）交接都等两小时」；
 * 而保留期那套「已有条目按各自的到期时间」是**删除时刻**的语义，两者不同。
 *
 * @param {number} minutes - 新的延迟分钟数（0 = 立即）。
 * @returns {Promise<number>} 被重算的条目数。
 */
export async function applyHandoffDelay(minutes) {
	const value = Math.max(0, Math.floor(Number(minutes) || 0));
	await withLedger((ledger) => {
		let count = 0;
		for (const entry of Object.values(ledger.entries)) {
			if (entry.reason !== REASON_HANDOFF) continue;
			if (entry.state !== "pending") continue;
			const base = entry.requestedAt > 0 ? entry.requestedAt : Date.now();
			entry.notBefore = value > 0 ? base + value * 60_000 : 0;
			count += 1;
		}
		return { ledger, result: count };
	});
	return readLedger().config.handoffDelayMinutes;
}

/**
 * 写配置（**规整后再返回**，B-9）。坏值退回当前值而不是全局默认。
 * @param {object} patch - 要改的字段。
 * @returns {Promise<object>} 新配置。
 */
export async function writeConfig(patch) {
	const source = patch !== null && typeof patch === "object" ? patch : {};
	if (Number(source.retentionDays) === 0 && source.retentionDays !== null && source.retentionDays !== undefined) {
		// ⚠️ 必须带 code：路由层靠 code 把「客户端写错」映射成 400 而不是 500（R-02）。
		const error = new Error("retentionDays 不能为 0；永久保留请传 null");
		error.code = "bad-request";
		throw error;
	}
	const current = readLedger();
	const next = sanitizeConfig({ ...current.config, ...source }, current.config);
	await withLedger((ledger) => {
		ledger.config = next;
		return { ledger, result: next };
	});
	return next;
}

/**
 * 改保留期；可选择是否应用到已有条目（D-07 的 UX 陷阱对冲）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {object} options - 选项。
 * @param {number|null} options.retentionDays - 天数或 null（永久）。
 * @param {boolean} [options.applyToExisting] - 是否重算已有条目的 expireAt。
 * @returns {Promise<object>} 结果。
 */
export async function setRetention(ctx, options) {
	const current = readLedger();
	let retentionDays;
	try {
		retentionDays = normalizeRetention(options?.retentionDays, current.config.retentionDays);
	} catch (error) {
		return { ok: false, code: "bad-retention", message: messageOf(error) };
	}
	const config = await writeConfig({ retentionDays });
	let affected = 0;
	if (options?.applyToExisting === true) {
		const updated = await withLedger((ledger) => {
			let count = 0;
			for (const entry of Object.values(ledger.entries)) {
				if (entry.state !== "trashed" && entry.state !== "expiring") continue;
				const base = entry.trashedAt > 0 ? entry.trashedAt : entry.requestedAt;
				entry.expireAt = computeExpireAt(retentionDays, base);
				entry.retentionDays = retentionDays;
				if (entry.state === "expiring") {
					// 重新给宽限期，避免刚改完就被删。
					entry.purgeAfter = Date.now() + Number(config.graceHours) * 3600_000;
				}
				count += 1;
			}
			return { ledger, result: count };
		});
		affected = updated;
	}
	return {
		ok: true, config, affected,
		message: options?.applyToExisting === true
			? `保留期已更新，并重算了 ${affected} 条已有条目`
			: "保留期已更新；已有条目仍按各自的到期时间，不受影响",
	};
}
