/**
 * trash-ops.test.mjs —— 入站 / 还原 / 真删 / 一致性闸
 *
 * 用假 ctx（不碰真实 DSH 服务）。假 ctx 模拟：
 *   · workspaceRegistry：archivedSessionIds / pinnedSessionIds / archiveSession /
 *     unarchiveSession / pinSession / list()
 *   · sessionPersistence：stat() ⇒ header
 *   · sessionQuery：readTitleSnapshots() / listSessions()
 *   · workspace/session-activity waterfall ⇒ 忙闲
 *   · ctx.emit ⇒ 记录事件
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 台账路径由 DSH_HOME 决定 ⇒ 必须在 import 业务模块**之前**改掉，
// 否则测试会写到真实的 ~/.dsh 或 $DSH_HOME/session-trash.json。
const home = mkdtempSync(join(tmpdir(), "session-trash-home-"));
process.env.DSH_HOME = home;
const path = join(home, "session-trash.json");

const { moveToTrash, restore, purge, listTrash, computeExpireAt, isArchived, readConfig, writeConfig } =
	await import("../pkg/lib/trash-ops.js");
const { withLedger } = await import("../pkg/lib/ledger.js");
const { isSessionBusy, sessionActivity } = await import("../pkg/lib/activity.js");

/**
 * 造一个假宿主上下文。
 * @param {object} [options] - 选项。
 * @param {string[]} [options.busy] - 处于活动中的会话 id。
 * @param {string[]} [options.pinned] - 置顶的会话 id。
 * @param {object[]} [options.sessions] - 会话列表（header 形态）。
 * @returns {object} 假 ctx。
 */
function fakeCtx(options = {}) {
	const busy = new Set(options.busy ?? []);
	const pinned = new Set(options.pinned ?? []);
	const archived = new Set(options.archived ?? []);
	const sessions = options.sessions ?? [];
	const emitted = [];
	const removed = [];
	const workspaces = [
		{
			id: "ws-1",
			sessionIds: sessions.map((row) => row.id),
			detachSession(id) {
				this.sessionIds = this.sessionIds.filter((row) => row !== id);
			},
		},
	];
	const registry = {
		get archivedSessionIds() {
			return [...archived];
		},
		get pinnedSessionIds() {
			return [...pinned];
		},
		archiveSession(id, archiveOptions = {}) {
			if (busy.has(id) && archiveOptions.stopActivity !== true) {
				const error = new Error("session is active");
				error.name = "WorkspaceActiveSessionError";
				throw error;
			}
			archived.add(id);
			pinned.delete(id);
		},
		unarchiveSession(id) {
			archived.delete(id);
		},
		pinSession(id) {
			pinned.add(id);
		},
		unpinSession(id) {
			pinned.delete(id);
		},
		list() {
			return workspaces;
		},
	};
	const ctx = {
		emitted,
		removed,
		get(name) {
			if (name === "workspaceRegistry") return registry;
			if (name === "sessionPersistence") {
				return {
					async stat(id) {
						const header = sessions.find((row) => row.id === id);
						return header === undefined ? undefined : { header };
					},
					locate(header) {
						return { path: `/tmp/dsh-sessions/${header.id}/log.jsonl` };
					},
				};
			}
			if (name === "sessionQuery") {
				return {
					async readTitleSnapshots(ids) {
						return ids.map((id) => ({
							status: "fulfilled",
							value: { title: { title: `标题-${id}` } },
						}));
					},
					async listSessions() {
						return sessions.map((row) => ({ header: row }));
					},
					async observeSession() {
						return { projection: { subagentCatalog: [] } };
					},
				};
			}
			if (name === "subagents") {
				return { async listDescendants() { return []; } };
			}
			if (name === "storageDomain") return undefined;
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			if (event === "workspace/session-activity") {
				return busy.has(payload.sessionId) ? [{ kind: "turn" }] : [];
			}
			return fallback();
		},
		emit(name, payload) {
			emitted.push({ name, payload });
			if (name === "api-session/removed") removed.push(payload);
		},
	};
	return ctx;
}

test("activity：waterfall 返回空数组 ⇒ 不忙（空数组是 truthy 的坑）", async () => {
	const ctx = fakeCtx({});
	assert.deepEqual(await sessionActivity(ctx, "s1"), []);
	assert.equal(await isSessionBusy(ctx, "s1"), false);
});

test("activity：有活动 ⇒ 忙", async () => {
	const ctx = fakeCtx({ busy: ["s1"] });
	assert.equal(await isSessionBusy(ctx, "s1"), true);
	assert.equal(await isSessionBusy(ctx, "s2"), false);
});

test("activity：waterfall 抛错 ⇒ 当作不忙（宁可等下一轮）", async () => {
	const ctx = fakeCtx({});
	ctx.waterfall = async () => {
		throw new Error("nope");
	};
	assert.equal(await isSessionBusy(ctx, "s1"), false);
});

test("入站：空闲 ⇒ 直接 trashed，带到期时间", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-trash-1", cwd: "/tmp/proj" }] });
	await withLedger((ledger) => {
		ledger.entries = {};
		return { ledger, result: undefined };
	}, path);
	const result = await moveToTrash(ctx, { sessionId: "s-trash-1", reason: "manual" });
	assert.equal(result.ok, true);
	assert.equal(result.state, "trashed");
	assert.equal(result.entry.title, "标题-s-trash-1");
	assert.equal(result.entry.cwd, "/tmp/proj");
	assert.ok(result.entry.expireAt > Date.now());
	assert.equal(isArchived(ctx, "s-trash-1"), true);
});

test("入站：忙 ⇒ 落 pending，不归档", async () => {
	const ctx = fakeCtx({ busy: ["s-busy"], sessions: [{ id: "s-busy", cwd: "/tmp/proj" }] });
	const result = await moveToTrash(ctx, { sessionId: "s-busy", reason: "handoff" });
	assert.equal(result.state, "pending");
	assert.equal(result.entry.reason, "handoff");
	assert.equal(isArchived(ctx, "s-busy"), false);
});

test("入站：交接路径永不 force（force=true 由调用方显式给）", async () => {
	const ctx = fakeCtx({ busy: ["s-busy2"], sessions: [{ id: "s-busy2" }] });
	const result = await moveToTrash(ctx, { sessionId: "s-busy2", reason: "handoff", force: false });
	assert.equal(result.state, "pending");
});

test("入站：幂等 —— 已在台账里只续期，不重复归档", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-idem" }] });
	await moveToTrash(ctx, { sessionId: "s-idem" });
	const before = (await listTrash(ctx)).find((row) => row.sessionId === "s-idem");
	const again = await moveToTrash(ctx, { sessionId: "s-idem" });
	assert.equal(again.state, "trashed");
	const after = (await listTrash(ctx)).find((row) => row.sessionId === "s-idem");
	assert.equal(after.requestedAt, before.requestedAt);
});

test("入站：归档抛错 ⇒ 落 pending 待重试", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-boom" }] });
	ctx.get = ((original) => (name) => {
		if (name === "workspaceRegistry") {
			const registry = original(name);
			return {
				...registry,
				get archivedSessionIds() {
					return [];
				},
				archiveSession() {
					throw new Error("磁盘满了");
				},
				unarchiveSession() {},
				list: () => [],
			};
		}
		return original(name);
	})(ctx.get);
	const result = await moveToTrash(ctx, { sessionId: "s-boom" });
	assert.equal(result.state, "pending");
	assert.match(result.entry.note, /磁盘满了/);
});

test("还原：解除归档 + 恢复置顶 + 清台账", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-restore" }], pinned: ["s-restore"] });
	await moveToTrash(ctx, { sessionId: "s-restore" });
	// 归档会清 pin（真源语义），入站时已存快照。
	assert.equal(isArchived(ctx, "s-restore"), true);
	const result = await restore(ctx, "s-restore");
	assert.equal(result.ok, true);
	assert.equal(result.pinnedRestored, true);
	assert.equal(isArchived(ctx, "s-restore"), false);
	const entries = await listTrash(ctx);
	assert.equal(entries.find((row) => row.sessionId === "s-restore"), undefined);
});

test("还原：用户已自己取消归档 ⇒ 当作已还原，只清台账", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-orphan" }] });
	await moveToTrash(ctx, { sessionId: "s-orphan" });
	// 用户在原生归档视图点了取消归档。
	await ctx.get("workspaceRegistry").unarchiveSession("s-orphan");
	const result = await restore(ctx, "s-orphan");
	assert.equal(result.alreadyRestored, true);
	assert.equal((await listTrash(ctx)).find((row) => row.sessionId === "s-orphan"), undefined);
});

test("一致性闸：台账说 trashed 但归档集合里没有 ⇒ 标 orphaned，绝不真删", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-gate" }] });
	await moveToTrash(ctx, { sessionId: "s-gate" });
	await ctx.get("workspaceRegistry").unarchiveSession("s-gate");
	const result = await purge(ctx, "s-gate", { stop: false });
	assert.equal(result.ok, false);
	assert.equal(result.skipped, "orphaned");
	assert.equal(ctx.removed.length, 0);
	const entry = (await listTrash(ctx)).find((row) => row.sessionId === "s-gate");
	assert.equal(entry.state, "orphaned");
});

test("真删：归档中的会话 ⇒ 删目录、发 api-session/removed、清台账", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s-purge" }] });
	await moveToTrash(ctx, { sessionId: "s-purge" });
	const result = await purge(ctx, "s-purge", { stop: true });
	assert.equal(result.ok, true);
	assert.deepEqual(result.removed, ["s-purge"]);
	assert.deepEqual(ctx.removed, ["s-purge"]);
	assert.equal((await listTrash(ctx)).find((row) => row.sessionId === "s-purge"), undefined);
});

test("真删：忙的会话暂缓，不清台账（下一轮再试）", async () => {
	const ctx = fakeCtx({ busy: ["s-busy-purge"], sessions: [{ id: "s-busy-purge" }] });
	await moveToTrash(ctx, { sessionId: "s-busy-purge", force: true });
	const result = await purge(ctx, "s-busy-purge", { stop: false });
	assert.deepEqual(result.removed, []);
	assert.deepEqual(result.deferred, ["s-busy-purge"]);
	const entry = (await listTrash(ctx)).find((row) => row.sessionId === "s-busy-purge");
	assert.notEqual(entry, undefined);
});

test("computeExpireAt：null ⇒ 永久；天数 ⇒ 到期时刻", () => {
	assert.equal(computeExpireAt(null, 1000), null);
	assert.equal(computeExpireAt(14, 1000), 1000 + 14 * 24 * 3600 * 1000);
	assert.equal(computeExpireAt(0, 1000), null);
});

test("配置：写进去能读回来", async () => {
	const before = await readConfig();
	const next = await writeConfig({ retentionDays: 30 });
	assert.equal(next.retentionDays, 30);
	const after = await readConfig();
	assert.equal(after.retentionDays, 30);
	await writeConfig({ retentionDays: before.retentionDays });
});
