/**
 * remove-session.js —— 单会话真删链（本插件唯一的实际删除实现）· v2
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
 * ## v2 的关键修正（外部评审 B-5）
 * v1 在 `locate()` 返回 undefined 时仍继续 detach / 删 projcache /
 * emit('api-session/removed') ⇒ 日志目录还在盘上，但 DSH 里再也查不到，
 * 产生不可恢复的孤儿数据。
 * ⇒ v2 **fail-fast**：定位失败或 rm 失败时立即返回，不动任何状态。
 *
 * ## 语义（与 deletetool 等价）
 * `关闭会话终端 → rm -rf 会话目录 → 各 workspace detachSession
 *  → unarchiveSession + unpinSession → 删 session_projcache 行
 *  → emit('api-session/removed')`
 *
 * live 会话（仍挂在 ctx.sessions / ctx.agents 里）删除时跳过 unarchiveSession：
 * 保留归档标记把它藏住，避免掉进「未分组」变成删不掉的幽灵（重启后消失）。
 *
 * ## 不做的事
 * 不调用任何「停止正在跑的工作」的 Host 接口（评审 D-09：不臆造 API）。
 * 忙判定由 trash-ops.purge 的整组忙检查负责，本函数只在确认空闲后被调用。
 */

import { rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 从公开的持久化快照取会话目录。
 *
 * DSH 0.3.0 起 `SessionPersistenceSnapshot` 有公开的 `location`（后端解析出的
 * 本会话实体文件路径）；这里只取意为目录，不再调用 JSONL 后端的私有
 * `persistence.locate()`。0.4.0 沿用该公开字段。
 *
 * @param {object} snapshot - `sessionPersistence.stat(id)` 的返回。
 * @returns {string|undefined} 目录路径；没有实体文件或形态不对返回 undefined。
 */
export function directoryFromSnapshot(snapshot) {
	const location = snapshot?.location;
	if (location === undefined || location === null) return undefined;
	if (typeof location.path !== "string" || location.path === "") return undefined;
	try {
		return dirname(location.path);
	} catch {
		return undefined;
	}
}

/**
 * 校验台账里记下的会话目录仍指向该会话自己的目录（JSONL 布局的目录名 = 会话 id）。
 * 防异常/陈旧台账给出别的路径而误删。
 *
 * @param {string} sessionId - 会话 id。
 * @param {unknown} value - 台账里的 artifactDirectory。
 * @returns {string|undefined} 绝对路径；不可用返回 undefined。
 */
function knownDirectoryForSession(sessionId, value) {
	if (typeof value !== "string" || value === "") return undefined;
	try {
		const absolute = resolve(value);
		return basename(absolute) === sessionId ? absolute : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 这个会话是否仍挂在 DSH 的内存里。
 *
 * DSH 0.3.0 的已激活会话常驻到 Host 退出；外部删掉日志目录并不会把它从
 * `ctx.sessions` / `ctx.agents` 里拿走。只要 live 还在，侧栏列表仍会返回它。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 仍在内存中为 true。
 */
function isLiveSession(ctx, sessionId) {
	for (const name of ["sessions", "agents"]) {
		try {
			const service = typeof ctx.get === "function" ? ctx.get(name) : undefined;
			if (service !== undefined && typeof service.get === "function" && service.get(sessionId) !== undefined) {
				return true;
			}
		} catch {
			// 服务不可查询时按非 live 处理；清理记录照旧。
		}
	}
	return false;
}

/**
 * 关掉这个会话拥有的终端（与 deletetool 的删除链一致）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {object} report - 正在填写的报告。
 * @returns {Promise<number>} 关掉的终端数。
 */
async function killOwnedTerminals(ctx, sessionId, report) {
	const terminals = typeof ctx.get === "function" ? ctx.get("terminals") : undefined;
	if (terminals === undefined || typeof terminals.list !== "function" || typeof terminals.kill !== "function") {
		return 0;
	}
	let owner;
	try {
		const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
		owner = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
	} catch {
		owner = undefined;
	}
	if (owner === undefined) return 0;
	let killed = 0;
	try {
		for (const snapshot of terminals.list(owner) ?? []) {
			const id = typeof snapshot?.sessionId === "string" ? snapshot.sessionId : "";
			if (id === "") continue;
			try {
				if (await terminals.kill(owner, id, "session deleted")) killed += 1;
			} catch (error) {
				report.warnings.push(`关闭终端 ${id} 失败：${messageOf(error)}`);
			}
		}
	} catch (error) {
		report.warnings.push(`读取终端列表失败：${messageOf(error)}`);
	}
	return killed;
}

/**
 * 把会话 id 从所有工作区记账与全局集合里摘掉。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {object} report - 正在填写的报告。
 * @returns {Promise<void>} 落盘完成后 resolve。
 */
async function detachFromWorkspaces(ctx, sessionId, report) {
	const registry = ctx.get("workspaceRegistry");
	if (registry === undefined) {
		report.warnings.push("workspaceRegistry 未挂载，工作区记账保持原样");
		return;
	}
	try {
		if (typeof registry.list === "function") {
			for (const workspace of registry.list()) {
				if (typeof workspace?.detachSession !== "function") continue;
				await workspace.detachSession(sessionId);
				report.workspaces += 1;
			}
		}
		// live 会话仍在内存里：此时取消归档会让它掉进「未分组」且台账已删、
		// 再也删不掉。保留归档标记把它继续藏起来，Host 重启后自然会消失。
		if (isLiveSession(ctx, sessionId)) {
			report.liveRetained = true;
			report.warnings.push("会话仍在 DSH 内存中，已保留归档标记隐藏；重启 DSH 后彻底消失");
		} else if (typeof registry.unarchiveSession === "function") {
			await registry.unarchiveSession(sessionId);
		}
		if (typeof registry.unpinSession === "function") await registry.unpinSession(sessionId);
	} catch (error) {
		report.warnings.push(`工作区清理失败：${messageOf(error)}`);
	}
}

/**
 * 删掉这个会话的投影缓存行。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {object} report - 正在填写的报告。
 * @returns {Promise<boolean>} 是否真的删掉了一行。
 */
async function dropProjectionCheckpoint(ctx, sessionId, report) {
	const storageDomain = ctx.get("storageDomain");
	if (typeof storageDomain?.get !== "function") {
		report.warnings.push("storageDomain 未挂载，投影缓存保持原样");
		return false;
	}
	try {
		const domain = storageDomain.get("session_projcache");
		const table = typeof domain?.table === "function" ? domain.table("sessions") : undefined;
		if (typeof table?.delete !== "function") return false;
		return (await table.delete(sessionId)) === true;
	} catch (error) {
		report.warnings.push(`投影缓存清理失败：${messageOf(error)}`);
		return false;
	}
}

/**
 * 真删一个会话。**任何前置失败都不产生副作用**（B-5）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {object} [options] - 选项。
 * @param {string} [options.cwd] - 台账里记下的工作目录（保留字段，供调用方透传）。
 * @param {string} [options.artifactDirectory] - 入站时由 `stat().location` 记下的会话目录；会话记录已不在时用它清残留目录。
 * @returns {Promise<{sessionId: string, artifactDirectory: string|null, removed: boolean, reason: string, workspaces: number, projectionCheckpoint: boolean, warnings: string[]}>} 删除报告。
 */
export async function removeSession(ctx, sessionId, options = {}) {
	const report = {
		sessionId,
		artifactDirectory: null,
		removed: false,
		reason: "ok",
		workspaces: 0,
		projectionCheckpoint: false,
		liveRetained: false,
		terminalsKilled: 0,
		warnings: [],
	};

	const persistence = ctx.get("sessionPersistence");
	if (persistence === undefined || typeof persistence.stat !== "function") {
		report.reason = "locate-failed";
		report.warnings.push("sessionPersistence 未挂载，未执行任何删除");
		return report;
	}

	let snapshot;
	let header;
	try {
		snapshot = await persistence.stat(sessionId);
		header = snapshot?.header;
	} catch (error) {
		// 存储层故障（不是「会话不存在」）⇒ 一律不删。
		report.reason = "locate-failed";
		report.warnings.push(`读会话记录失败：${messageOf(error)}，未执行任何删除`);
		return report;
	}
	if (header === undefined) {
		// 已被别人删过 ⇒ 幂等：允许调用方清台账，但不能继续清理状态。
		// 台账里若记着入站时由公开 location 取得的会话目录，可把残留目录一并清掉（R-03）。
		const directory = knownDirectoryForSession(sessionId, options.artifactDirectory);
		if (directory !== undefined) {
			report.terminalsKilled = await killOwnedTerminals(ctx, sessionId, report);
			try {
				await rm(directory, { recursive: true, force: true });
			} catch (error) {
				report.reason = "rm-failed";
				report.warnings.push(`删除会话目录失败：${messageOf(error)}；未执行任何状态清理`);
				return report;
			}
			report.artifactDirectory = directory;
			report.removed = true;
			await detachFromWorkspaces(ctx, sessionId, report);
			report.projectionCheckpoint = await dropProjectionCheckpoint(ctx, sessionId, report);
			ctx.emit("api-session/removed", sessionId);
			return report;
		}
		report.reason = "not-found";
		report.warnings.push("没有持久化记录，可能已经被删除；未执行任何删除");
		return report;
	}

	const directory = directoryFromSnapshot(snapshot);
	if (directory === undefined) {
		report.reason = "locate-failed";
		report.warnings.push("无法从 sessionPersistence.stat().location 定位会话目录，未执行任何删除（避免产生不可恢复的孤儿数据）");
		return report;
	}
	report.artifactDirectory = directory;

	report.terminalsKilled = await killOwnedTerminals(ctx, sessionId, report);
	try {
		await rm(directory, { recursive: true, force: true });
	} catch (error) {
		report.reason = "rm-failed";
		report.warnings.push(`删除会话目录失败：${messageOf(error)}；未执行任何状态清理`);
		return report;
	}

	// 只有日志目录确实删掉了，才动其余状态。
	report.removed = true;
	await detachFromWorkspaces(ctx, sessionId, report);
	report.projectionCheckpoint = await dropProjectionCheckpoint(ctx, sessionId, report);
	ctx.emit("api-session/removed", sessionId);
	return report;
}
