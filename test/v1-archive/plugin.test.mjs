/**
 * plugin.test.mjs —— 宿主半边整体行为（apply → 路由注册 / 定时器 / 交接事件）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "session-trash-plugin-"));
process.env.DSH_HOME = home;

const { apply, name } = await import("../pkg/lib/index.js");
const { readLedger, writeConfig } = await import("../pkg/lib/ledger.js");

/**
 * 每个用例一个干净的 DSH_HOME（台账路径是**调用时**读 DSH_HOME 的）。
 * @returns {string} 新的 home 目录。
 */
function freshHome() {
	const dir = mkdtempSync(join(tmpdir(), "session-trash-plugin-"));
	process.env.DSH_HOME = dir;
	return dir;
}

/**
 * 造一个假宿主上下文（带事件总线、webServer、workspaceRegistry）。
 * @param {object} [options] - 选项。
 * @returns {object} 假 ctx。
 */
function fakeCtx(options = {}) {
	const archived = new Set(options.archived ?? []);
	const busy = new Set(options.busy ?? []);
	const listeners = new Map();
	const registered = [];
	const webServer = {
		register(spec) {
			registered.push(spec);
			return spec;
		},
	};
	const ctx = {
		registered,
		listeners,
		logger: { info() {}, warn() {}, error() {} },
		get(serviceName) {
			if (serviceName === "workspaceRegistry") {
				return {
					get archivedSessionIds() {
						return [...archived];
					},
					get pinnedSessionIds() {
						return [];
					},
					archiveSession(id) {
						archived.add(id);
					},
					unarchiveSession(id) {
						archived.delete(id);
					},
					pinSession() {},
					unpinSession() {},
					list() {
						return [];
					},
				};
			}
			if (serviceName === "webServer") return webServer;
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			if (event === "workspace/session-activity") {
				return busy.has(payload.sessionId) ? [{ kind: "turn" }] : [];
			}
			return fallback();
		},
		on(eventName, handler) {
			if (!listeners.has(eventName)) listeners.set(eventName, []);
			listeners.get(eventName).push(handler);
		},
		emit() {},
	};
	return ctx;
}

/**
 * 触发一个宿主事件。
 * @param {object} ctx - 假 ctx。
 * @param {string} eventName - 事件名。
 * @param {object} payload - 载荷。
 * @returns {Promise<void>} 完成。
 */
async function fire(ctx, eventName, payload) {
	for (const handler of ctx.listeners.get(eventName) ?? []) {
		await handler(payload);
	}
}

test("插件名与 inject 符合宿主形态", () => {
	freshHome();
	assert.equal(name, "session-trash");
});

test("apply：注册 7 条路由", () => {
	freshHome();
	const ctx = fakeCtx();
	apply(ctx, { retentionDays: 14 });
	assert.equal(ctx.registered.length, 7);
	for (const spec of ctx.registered) {
		assert.equal(spec.kind, "exact");
		assert.ok(spec.path.startsWith("/dsh-session-trash/"));
	}
});

test("apply：首次启动把 patch 里的 config 落进台账", () => {
	freshHome();
	const ctx = fakeCtx();
	apply(ctx, { retentionDays: 30, autoTrashOnHandoff: true });
	const ledger = readLedger();
	assert.equal(ledger.config.retentionDays, 30);
	assert.equal(ledger.config.autoTrashOnHandoff, true);
});

test("apply：台账已存在时不覆盖用户在面板改过的配置", async () => {
	freshHome();
	const { withLedger } = await import("../pkg/lib/ledger.js");
	await withLedger((ledger) => {
		ledger.config.retentionDays = 7;
		return { ledger, result: undefined };
	});
	const ctx = fakeCtx();
	apply(ctx, { retentionDays: 30 });
	assert.equal(readLedger().config.retentionDays, 7);
});

test("apply：监听交接事件", () => {
	freshHome();
	const ctx = fakeCtx();
	apply(ctx, {});
	const names = [...ctx.listeners.keys()];
	assert.ok(names.includes("session-handoff-lite/handoff-completed"));
	assert.ok(names.includes("dispose"));
});

test("交接事件：旧会话自动入站（pending 或 trashed）", async () => {
	freshHome();
	const ctx = fakeCtx({ busy: ["old-session"] });
	apply(ctx, { autoTrashOnHandoff: true });
	await fire(ctx, "session-handoff-lite/handoff-completed", {
		callerSessionId: "old-session",
		newSessionId: "new-session",
	});
	const ledger = readLedger();
	const entry = ledger.entries["old-session"];
	assert.notEqual(entry, undefined);
	assert.equal(entry.reason, "handoff");
	assert.equal(entry.state, "pending");
});

test("交接事件：开关关掉 ⇒ 什么都不做", async () => {
	freshHome();
	const ctx = fakeCtx();
	apply(ctx, { autoTrashOnHandoff: false });
	await fire(ctx, "session-handoff-lite/handoff-completed", {
		callerSessionId: "off-session",
		newSessionId: "new-session",
	});
	assert.equal(readLedger().entries["off-session"], undefined);
});

test("交接事件：载荷缺 callerSessionId ⇒ 不入站", async () => {
	freshHome();
	const ctx = fakeCtx();
	apply(ctx, { autoTrashOnHandoff: true });
	await fire(ctx, "session-handoff-lite/handoff-completed", {});
	assert.equal(Object.keys(readLedger().entries).length, 0);
});

test("apply：webServer 拿不到时不崩，退避重试不抛", () => {
	freshHome();
	const ctx = fakeCtx();
	ctx.get = (name) => {
		if (name === "workspaceRegistry") return fakeCtx().get("workspaceRegistry");
		return undefined;
	};
	assert.doesNotThrow(() => apply(ctx, {}));
});
