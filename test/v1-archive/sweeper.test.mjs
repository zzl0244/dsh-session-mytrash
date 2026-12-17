/**
 * sweeper.test.mjs —— 两个定时器各做一件事 + 启动补扫
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "session-trash-sweeper-"));
process.env.DSH_HOME = home;

const { startSweeper } = await import("../pkg/lib/sweeper.js");
const { withLedger } = await import("../pkg/lib/ledger.js");

/**
 * 造一个假 ctx：归档集合由 archived 集合决定；忙闲由 busy 集合决定。
 * @param {object} [options] - 选项。
 * @returns {object} 假 ctx。
 */
function fakeCtx(options = {}) {
	const archived = new Set(options.archived ?? []);
	const busy = new Set(options.busy ?? []);
	return {
		get(name) {
			if (name === "workspaceRegistry") {
				return {
					get archivedSessionIds() {
						return [...archived];
					},
				};
			}
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			if (event === "workspace/session-activity") {
				return busy.has(payload.sessionId) ? [{ kind: "turn" }] : [];
			}
			return fallback();
		},
	};
}

/**
 * 造一条台账条目。
 * @param {string} id - 会话 id。
 * @param {object} patch - 覆盖字段。
 * @returns {object} 条目。
 */
function entry(id, patch = {}) {
	return {
		sessionId: id,
		title: id,
		cwd: "/tmp",
		workspaceId: "",
		pinned: false,
		state: "pending",
		reason: "manual",
		requestedAt: Date.now(),
		trashedAt: 0,
		expireAt: null,
		bytes: 0,
		note: "",
		...patch,
	};
}

test("pending 轮询：空闲 ⇒ 调 archive；忙 ⇒ 不动", async () => {
	const ctx = fakeCtx({ busy: ["busy-1"] });
	const archivedCalls = [];
	const sweeper = startSweeper(ctx, {
		config: { pollIntervalSeconds: 5, sweepIntervalMinutes: 60 },
		archive: async (id) => {
			archivedCalls.push(id);
		},
		purge: async () => {},
	});
	await withLedger((ledger) => {
		ledger.entries = {
			"idle-1": entry("idle-1"),
			"busy-1": entry("busy-1"),
		};
		return { ledger, result: undefined };
	});
	await sweeper.pollPending();
	assert.deepEqual(archivedCalls, ["idle-1"]);
	sweeper.stop();
});

test("pending 轮询：已被别处归档 ⇒ 补齐台账状态为 trashed", async () => {
	const ctx = fakeCtx({ archived: ["already-1"] });
	const archivedCalls = [];
	const sweeper = startSweeper(ctx, {
		config: {},
		archive: async (id) => {
			archivedCalls.push(id);
		},
		purge: async () => {},
	});
	await withLedger((ledger) => {
		ledger.entries = { "already-1": entry("already-1") };
		return { ledger, result: undefined };
	});
	await sweeper.pollPending();
	assert.deepEqual(archivedCalls, []);
	const ledger = await withLedger((current) => ({ ledger: current, result: current }));
	assert.equal(ledger.entries["already-1"].state, "trashed");
	sweeper.stop();
});

test("到期清扫：只清到期且 trashed 的条目", async () => {
	const ctx = fakeCtx({ archived: ["expired-1", "fresh-1", "pending-1"] });
	const purged = [];
	const sweeper = startSweeper(ctx, {
		config: {},
		archive: async () => {},
		purge: async (id) => {
			purged.push(id);
		},
	});
	await withLedger((ledger) => {
		ledger.entries = {
			"expired-1": entry("expired-1", { state: "trashed", expireAt: Date.now() - 1000 }),
			"fresh-1": entry("fresh-1", { state: "trashed", expireAt: Date.now() + 100000 }),
			"pending-1": entry("pending-1", { state: "pending", expireAt: Date.now() - 1000 }),
		};
		return { ledger, result: undefined };
	});
	await sweeper.sweepExpired();
	assert.deepEqual(purged, ["expired-1"]);
	sweeper.stop();
});

test("reconfigure：换配置后定时器重排（不抛）", () => {
	const ctx = fakeCtx({});
	const sweeper = startSweeper(ctx, { config: {}, archive: async () => {}, purge: async () => {} });
	sweeper.reconfigure({ pollIntervalSeconds: 30, sweepIntervalMinutes: 5 });
	sweeper.stop();
});

test("两个定时器互不越权：poll 不删、sweep 不归档", async () => {
	const ctx = fakeCtx({ archived: ["x-1"] });
	const archivedCalls = [];
	const purged = [];
	const sweeper = startSweeper(ctx, {
		config: {},
		archive: async (id) => archivedCalls.push(id),
		purge: async (id) => purged.push(id),
	});
	await withLedger((ledger) => {
		ledger.entries = {
			"x-1": entry("x-1", { state: "trashed", expireAt: Date.now() + 100000 }),
		};
		return { ledger, result: undefined };
	});
	await sweeper.pollPending();
	assert.deepEqual(archivedCalls, []);
	assert.deepEqual(purged, []);
	sweeper.stop();
});
