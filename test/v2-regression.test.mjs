/**
 * regression.test.mjs —— v2 统计式回归门（对应 README §8 的 G1～G10）
 *
 * 运行：在本包根目录执行 `node --test tests/regression.test.mjs`
 * 落地到项目后：`node --test "tests/*.test.mjs"`（注意引号）
 *
 * 纪律：
 *  - 每个用例独立 DSH_HOME（mkdtempSync），不碰真实台账 / 真实会话目录。
 *  - G1/G2 含**负向验证**：注入 v1 缺陷必须红，还原必须绿。
 *  - 不测「恰好不触发缺陷」的样例。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.DSH_SESSION_MYTRASH_NO_LOCK = "1";
process.env.DSH_SESSION_MYTRASH_TOKEN = "test-token";

const B = "../lib";

const {
	readLedger, writeLedger, withLedger, ledgerPath, sanitizeConfig,
} = await import(`${B}/ledger.js`);
const { sameOrigin } = await import(`${B}/http-guard.js`);
const {
	moveToTrash, completePending, purge, markExpiring, restore, listTrash,
	writeConfig, readConfig,
} = await import(`${B}/trash-ops.js`);
const { gatherDescendants } = await import(`${B}/family.js`);
const { removeSession } = await import(`${B}/remove-session.js`);
const { startSweeper } = await import(`${B}/sweeper.js`);
const { buildRoutes } = await import(`${B}/routes.js`);

/**
 * 造一个独立的假宿主上下文（含真实临时会话目录，可检验 rm 是否真的发生）。
 * @param {object} [options] - 选项。
 * @param {string[]} [options.busy] - 忙会话。
 * @param {string[]} [options.archived] - 已归档会话。
 * @param {string[]} [options.pinned] - 置顶会话。
 * @param {object[]} [options.sessions] - 会话 header 列表。
 * @param {object[]} [options.catalog] - 根会话的 subagentCatalog。
 * @param {object[]} [options.descendants] - subagents 服务返回的后代。
 * @returns {object} ctx（附带 home / dirs / 可变集合）。
 */
function fakeCtx(options = {}) {
	const home = mkdtempSync(join(tmpdir(), "st-regression-"));
	process.env.DSH_HOME = home;
	const archived = new Set(options.archived ?? []);
	const pinned = new Set(options.pinned ?? []);
	const busy = new Set(options.busy ?? []);
	const sessions = options.sessions ?? [];
	const catalog = options.catalog ?? [];
	const live = new Set(options.live ?? []);
	let catalogLeaseReleases = 0;
	const emitted = [];
	const dirs = {};
	for (const session of sessions) {
		const dir = join(home, "sessions", session.id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "log.jsonl"), "", "utf8");
		dirs[session.id] = dir;
	}
	const registry = {
		get archivedSessionIds() { return [...archived]; },
		get pinnedSessionIds() { return [...pinned]; },
		async archiveSession(id) { archived.add(id); pinned.delete(id); },
		async unarchiveSession(id) { archived.delete(id); },
		async pinSession(id) { pinned.add(id); },
		async unpinSession(id) { pinned.delete(id); },
		list() {
			return [{
				id: "ws",
				sessionIds: sessions.map((row) => row.id),
				async detachSession() {},
			}];
		},
	};
	return {
		home, dirs, archived, pinned, busy, sessions, emitted, live,
		getCatalogLeaseReleases() { return catalogLeaseReleases; },
		get(name) {
			if (name === "workspaceRegistry") return registry;
			if (name === "sessionPersistence") return {
				async stat(id) {
					const row = sessions.find((item) => item.id === id);
					return row === undefined ? undefined : {
						header: row,
						location: { kind: "jsonl", path: join(home, "sessions", row.id, "log.jsonl") },
					};
				},
			};
			if (name === "sessionQuery") return {
				async readTitleSnapshots(ids) {
					return ids.map((id) => ({ status: "fulfilled", value: { title: { title: `T-${id}` } } }));
				},
				async listSessions() { return sessions.map((header) => ({ header })); },
				async observeSession(id) {
					return {
						projections: { values: { subagentCatalog: id === "root" ? catalog : [] } },
						[Symbol.dispose]() { catalogLeaseReleases += 1; },
					};
				},
			};
			if (name === "sessions" || name === "agents") {
				return {
					get(id) { return live.has(id) ? { id } : undefined; },
				};
			}
			if (name === "subagents") return {
				async listDescendants() { return options.descendants ?? []; },
			};
			if (name === "storageDomain") return {
				get() { return { table() { return { async delete() { return true; } }; } }; },
			};
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			if (event === "workspace/session-activity") {
				return busy.has(payload.sessionId) ? [{ kind: "turn" }] : [];
			}
			return fallback();
		},
		emit(name, payload) { emitted.push({ name, payload }); },
	};
}

/**
 * 造假请求。
 * @param {object} [options] - 选项。
 * @returns {object} 请求。
 */
function fakeRequest(options = {}) {
	const headers = { host: "127.0.0.1:3080", ...(options.headers ?? {}) };
	return {
		method: options.method ?? "POST",
		url: options.url ?? "/",
		headers,
		async *[Symbol.asyncIterator]() {
			if (options.body !== undefined) yield Buffer.from(JSON.stringify(options.body), "utf8");
		},
	};
}

/**
 * 造假响应。
 * @returns {object} 响应。
 */
function fakeResponse() {
	const record = { status: 0, body: "", headersSent: false, writableEnded: false };
	return {
		record,
		writeHead(status) { record.status = status; record.headersSent = true; },
		end(body) { record.body = body; record.writableEnded = true; },
	};
}

/**
 * 基础 sweeper 配置。
 * @param {object} ctx - 假上下文。
 * @param {object} [patch] - 覆盖。
 * @returns {object} sweeper。
 */
function makeSweeper(ctx, patch = {}) {
	return startSweeper(ctx, {
		config: {
			pollIntervalSeconds: 5, sweepIntervalMinutes: 60,
			graceHours: 24, maxPurgePerSweep: 20,
			...(patch.config ?? {}),
		},
		completePending: (id) => completePending(ctx, id),
		markExpiring: (id) => markExpiring(ctx, id),
		purge: (id) => purge(ctx, id, { manual: false, scope: "subagents" }),
		log: () => {},
		enabled: true,
		...(patch.handlers ?? {}),
	});
}

// ───────────────────────── G1 门禁矩阵 ─────────────────────────

test("G1 · 同源门禁 10 种组合", async () => {
	const ctx = fakeCtx();
	const O = "http://127.0.0.1:3080";
	const cases = [
		["浏览器同源 Origin", { headers: { origin: O } }, true],
		["cross-site", { headers: { "sec-fetch-site": "cross-site", origin: O } }, false],
		["恶意 Origin", { headers: { origin: "http://evil.example.com" } }, false],
		["不可信 Host", { headers: { host: "evil.example.com", origin: O } }, false],
		["无 Host 头（v1 会放行）", { headers: { host: undefined, origin: O } }, false],
		["无 Origin 无 token（v1 会放行）", { headers: {} }, false],
		["无 Origin + 正确 token", { headers: { "x-dsh-session-mytrash-token": "test-token" } }, true],
		["无 Origin + 错误 token", { headers: { "x-dsh-session-mytrash-token": "wrong" } }, false],
		["Origin 解析失败", { headers: { origin: "not a url" } }, false],
		["same-origin + 同源 Origin", { headers: { "sec-fetch-site": "same-origin", origin: O } }, true],
	];
	for (const [label, request, expected] of cases) {
		assert.equal(sameOrigin(fakeRequest(request)), expected, label);
	}

	// 路由层：GET /empty 必须 405（v1 会执行清空）；POST 正常。
	const routes = buildRoutes(ctx, {});
	const empty = routes.find((route) => route.path.endsWith("/empty"));
	const getResponse = fakeResponse();
	await empty.handler(fakeRequest({ method: "GET", headers: { origin: O } }), getResponse);
	assert.equal(getResponse.record.status, 405, "GET /empty 必须是 405");
	const postResponse = fakeResponse();
	await empty.handler(fakeRequest({ method: "POST", headers: { origin: O } }), postResponse);
	assert.equal(postResponse.record.status, 200, "POST /empty 应正常执行");

	// 所有写路径都不得允许 GET（负向验证的静态版）。
	// 真机负向验证步骤见 README §8：临时注释 guard 的 method 检查跑 GET /empty
	// 必须复现 v1 的 200，还原后必须回到 405。
	const writePaths = ["/empty", "/trash", "/purge", "/restore", "/discard", "/cancel", "/adopt", "/refresh", "/retention"];
	for (const route of routes) {
		if (!writePaths.some((suffix) => route.path.endsWith(suffix))) continue;
		const response = fakeResponse();
		await route.handler(fakeRequest({ method: "GET", headers: { origin: O } }), response);
		assert.equal(response.record.status, 405, `${route.path} 不得允许 GET`);
	}
});

// ───────────────────────── G2 pending 全链路 ─────────────────────────

test("G2 · pending 空闲后连跑 3 轮必须转 trashed（含负向验证）", async () => {
	const ctx = fakeCtx({ busy: ["s1"], sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	// 本用例只验「pending → trashed」这条老链路；v2 新增的「交接延迟窗口」
	// 单独由 R-13 覆盖 ⇒ 这里把延迟关掉，免得两件事互相干扰。
	await writeConfig({ handoffDelayMinutes: 0 });
	const first = await moveToTrash(ctx, { sessionId: "s1", reason: "handoff" });
	assert.equal(first.state, "pending", "忙时应落 pending");
	assert.equal(first.entry.expireAt, null, "pending 不该有到期时间（v1 的 S-2）");

	ctx.busy.clear();
	const sweeper = makeSweeper(ctx);
	for (let i = 0; i < 3; i += 1) await sweeper.pollPending();
	const entry = readLedger().entries["s1"];
	assert.equal(entry.state, "trashed", "必须转成 trashed");
	assert.ok(entry.expireAt > 0, "必须有到期时间");
	assert.ok(ctx.archived.has("s1"), "必须在原生归档集合里");
	sweeper.stop();

	// 负向验证：把 sweeper 的回调换回 v1 的 moveToTrash ⇒ 必须复现死锁。
	const bad = fakeCtx({ busy: ["s1"], sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await writeConfig({ handoffDelayMinutes: 0 });
	await moveToTrash(bad, { sessionId: "s1", reason: "handoff" });
	bad.busy.clear();
	const broken = makeSweeper(bad, {
		handlers: { completePending: (id) => moveToTrash(bad, { sessionId: id, reason: "manual" }) },
	});
	for (let i = 0; i < 3; i += 1) await broken.pollPending();
	assert.equal(readLedger().entries["s1"].state, "pending", "v1 写法必须复现死锁（负向验证）");
	broken.stop();
});

test("G2b · 归档已生效但台账停在 pending ⇒ completePending 补齐状态", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "s1" });
	await withLedger((ledger) => {
		ledger.entries["s1"] = { ...ledger.entries["s1"], state: "pending", trashedAt: 0, expireAt: null };
		return { ledger, result: undefined };
	});
	const result = await completePending(ctx, "s1");
	assert.equal(result.state, "trashed");
	assert.ok(readLedger().entries["s1"].expireAt > 0);
});

// ───────────────────────── G3 整组忙检查 ─────────────────────────

test("G3 · 父空闲子忙 ⇒ 一个都不删；子空闲后整组都删", async () => {
	const ctx = fakeCtx({
		sessions: [
			{ id: "root", cwd: "/tmp/p" },
			{ id: "child", cwd: "/tmp/p", origin: "subagent", parentSession: "root" },
		],
		catalog: [{ id: "child" }],
	});
	await moveToTrash(ctx, { sessionId: "root" });
	ctx.busy.add("child");

	const first = await purge(ctx, "root", { manual: false, scope: "subagents" });
	assert.deepEqual(first.removed, [], "整组有忙 ⇒ 一个都不能删");
	assert.ok(first.deferred.includes("child"));
	assert.ok(existsSync(ctx.dirs.root), "父目录必须还在");
	assert.ok(existsSync(ctx.dirs.child), "子目录必须还在");
	assert.ok(readLedger().entries.root, "父台账条目必须保留（B-7）");

	ctx.busy.clear();
	const second = await purge(ctx, "root", { manual: false, scope: "subagents" });
	assert.ok(second.removed.includes("root") && second.removed.includes("child"));
	assert.equal(existsSync(ctx.dirs.child), false);
	assert.equal(existsSync(ctx.dirs.root), false);
	assert.equal(readLedger().entries.root, undefined);
});

// ───────────────────────── G4 expiring 宽限期 ─────────────────────────

test("G4 · 到期先进 24h 宽限，宽限期内可还原；宽限期到才真删", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "s1" });
	await withLedger((ledger) => {
		ledger.entries.s1.expireAt = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const sweeper = makeSweeper(ctx);
	await sweeper.sweepExpired();
	assert.equal(readLedger().entries.s1.state, "expiring", "到期应进宽限期");
	assert.ok(existsSync(ctx.dirs.s1), "宽限期内不能删");

	const restored = await restore(ctx, "s1");
	assert.equal(restored.ok, true, "宽限期内必须能救回");
	sweeper.stop();

	// 宽限期到 ⇒ 真删
	const second = fakeCtx({ sessions: [{ id: "s2", cwd: "/tmp/p" }] });
	await moveToTrash(second, { sessionId: "s2" });
	await withLedger((ledger) => {
		ledger.entries.s2.state = "expiring";
		ledger.entries.s2.expireAt = Date.now() - 1000;
		ledger.entries.s2.purgeAfter = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const sweeper2 = makeSweeper(second);
	await sweeper2.sweepExpired();
	assert.equal(existsSync(second.dirs.s2), false, "宽限期到应真删");
	sweeper2.stop();
});

// ───────────────────────── G5 时钟保护与限流 ─────────────────────────

test("G5 · 时钟倒退整轮跳过；单轮到期限流", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "s1" });
	await withLedger((ledger) => {
		ledger.entries.s1.requestedAt = Date.now() + 3600_000; // 未来时间戳 = 时钟倒退的特征
		ledger.entries.s1.expireAt = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const sweeper = makeSweeper(ctx);
	await sweeper.sweepExpired();
	assert.equal(readLedger().entries.s1.state, "trashed", "时钟异常时不得迁移状态");
	assert.ok(existsSync(ctx.dirs.s1));
	sweeper.stop();

	const many = fakeCtx({
		sessions: ["a", "b", "c", "d"].map((id) => ({ id, cwd: "/tmp/p" })),
	});
	for (const id of ["a", "b", "c", "d"]) {
		await moveToTrash(many, { sessionId: id });
	}
	await withLedger((ledger) => {
		for (const id of ["a", "b", "c", "d"]) ledger.entries[id].expireAt = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const limited = makeSweeper(many, { config: { maxPurgePerSweep: 2, graceHours: 24 } });
	await limited.sweepExpired();
	const states = Object.values(readLedger().entries).filter((row) => row.state === "expiring");
	assert.ok(states.length <= 2, `单轮最多处理 2 条，实际 ${states.length}`);
	limited.stop();
});

// ───────────────────────── G6 两阶段删除 ─────────────────────────

test("G6 · confirm 清单不一致 ⇒ stale-inspect；derived 不进自动路径", async () => {
	const ctx = fakeCtx({
		sessions: [
			{ id: "root", cwd: "/tmp/p" },
			{ id: "forked", cwd: "/tmp/p", parentSession: "root" },
			{ id: "child", cwd: "/tmp/p", origin: "subagent", parentSession: "root" },
		],
		catalog: [{ id: "child" }],
	});
	await moveToTrash(ctx, { sessionId: "root" });

	const stale = await purge(ctx, "root", { manual: true, scope: "all", confirm: ["root", "wrong"] });
	assert.equal(stale.code, "stale-inspect");
	assert.deepEqual(stale.removed, []);

	const family = await gatherDescendants(ctx, "root", []);
	const derived = family.filter((row) => row.kind === "derived").map((row) => row.id);
	assert.ok(derived.includes("forked"), "fork 派生必须标 derived");
	const auto = await purge(ctx, "root", { manual: false, scope: "subagents" });
	assert.ok(!auto.removed.includes("forked"), "自动路径不得删 fork 派生");
});

// ───────────────────────── G7 配置规整 ─────────────────────────

test("G7 · 坏配置退回当前值、0 被拒、只读不写盘", async () => {
	fakeCtx();
	const config = await writeConfig({ retentionDays: "abc" });
	assert.equal(config.retentionDays, 14, "响应必须是规整后的值，不能是 'abc'");
	await assert.rejects(() => writeConfig({ retentionDays: 0 }), /不能为 0/);
	assert.equal(readConfig().retentionDays, 14);

	// 只读路径不产生写盘
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "s1" });
	const before = readFileSync(ledgerPath(), "utf8");
	await listTrash(ctx);
	assert.equal(readFileSync(ledgerPath(), "utf8"), before, "GET /list 对应的纯读操作不得改写台账");
});

// ───────────────────────── G8 血统定性 ─────────────────────────

test("G8 · catalog 里的 fork 派生不能被误标成 subagent", async () => {
	const ctx = fakeCtx({
		sessions: [{ id: "root" }, { id: "fork1", parentSession: "root" }],
		catalog: [{ id: "fork1" }],
	});
	const list = await gatherDescendants(ctx, "root", []);
	assert.equal(list.find((row) => row.id === "fork1").kind, "derived");
});

test("G8b · 子智能体目录读 DSH 0.3.0 的 projections.values 并释放观察 lease", async () => {
	const ctx = fakeCtx({
		sessions: [{ id: "root" }, { id: "child", origin: "subagent", cwd: "/tmp/p" }],
		catalog: [{ id: "child", cwd: "/tmp/p" }],
	});
	const list = await gatherDescendants(ctx, "root", []);
	const child = list.find((row) => row.id === "child");
	assert.ok(child, "catalog 里的子会话必须被发现");
	assert.equal(child.kind, "subagent");
	assert.equal(child.parentId, "root");
	assert.ok(ctx.getCatalogLeaseReleases() >= 1, "每次 observeSession 的 lease 都必须释放");
});

// ───────────────────────── G9 台账健壮 ─────────────────────────

test("G9 · 损坏台账先备份再返回空账本", async () => {
	const ctx = fakeCtx();
	const path = ledgerPath();
	writeFileSync(path, "{ broken json", "utf8");
	const ledger = readLedger();
	assert.deepEqual(ledger.entries, {});
	const backups = readdirSync(dirname(path)).filter((name) => name.includes(".corrupt-"));
	assert.ok(backups.length > 0, "必须留下 .corrupt-* 备份");
	assert.equal(readFileSync(path, "utf8"), "{ broken json", "不能静默覆盖损坏文件");
	void ctx;
});

// ───────────────────────── G10 删除链 fail-fast ─────────────────────────

test("G10 · stat().location 缺失时不动任何状态、不发 emit", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	const originalGet = ctx.get;
	ctx.get = (name) => {
		if (name === "sessionPersistence") return {
			async stat() { return { header: { id: "s1", cwd: "/tmp/p" } }; },
		};
		return originalGet(name);
	};
	const report = await removeSession(ctx, "s1");
	assert.equal(report.removed, false);
	assert.equal(report.reason, "locate-failed");
	assert.equal(ctx.emitted.length, 0, "绝不能 emit api-session/removed");
	assert.ok(existsSync(ctx.dirs.s1), "日志目录必须还在");
});

test("G10b · live 会话删除后保留归档标记，不落进未分组；非 live 照常取消归档", async () => {
	const liveCtx = fakeCtx({
		sessions: [{ id: "s1", cwd: "/tmp/p" }],
		archived: ["s1"],
		live: ["s1"],
	});
	const liveReport = await removeSession(liveCtx, "s1");
	assert.equal(liveReport.removed, true);
	assert.equal(existsSync(liveCtx.dirs.s1), false, "日志目录必须已经删掉");
	assert.equal(liveCtx.archived.has("s1"), true, "live 会话必须保留归档标记，避免出现在未分组");
	assert.equal(liveReport.liveRetained, true);

	const coldCtx = fakeCtx({
		sessions: [{ id: "s2", cwd: "/tmp/p" }],
		archived: ["s2"],
	});
	const coldReport = await removeSession(coldCtx, "s2");
	assert.equal(coldReport.removed, true);
	assert.equal(coldCtx.archived.has("s2"), false, "非 live 会话照常从归档集合移除");
	assert.equal(coldReport.liveRetained, false);
});

test("G10d · 记录已不存在时用台账 artifactDirectory 清残留目录（不依赖私有 locate）", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	const originalGet = ctx.get;
	ctx.get = (name) => {
		if (name === "sessionPersistence") return {
			async stat() { return undefined; },
		};
		return originalGet(name);
	};
	const report = await removeSession(ctx, "s1", { cwd: "/tmp/p", artifactDirectory: ctx.dirs.s1 });
	assert.equal(report.removed, true);
	assert.equal(report.reason, "ok");
	assert.equal(existsSync(ctx.dirs.s1), false, "残留目录必须清掉");
	assert.equal(ctx.emitted.length, 1, "必须 emit api-session/removed");
});

test("G10e · 台账目录名与会话 id 不符时拒绝删除", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	const originalGet = ctx.get;
	ctx.get = (name) => {
		if (name === "sessionPersistence") return {
			async stat() { return undefined; },
		};
		return originalGet(name);
	};
	const wrong = join(ctx.home, "sessions", "other-session");
	mkdirSync(wrong, { recursive: true });
	writeFileSync(join(wrong, "log.jsonl"), "", "utf8");
	const report = await removeSession(ctx, "s1", { artifactDirectory: wrong });
	assert.equal(report.removed, false);
	assert.equal(report.reason, "not-found");
	assert.ok(existsSync(wrong), "目录名不匹配时绝不能删");
});

test("G10f · 入站时把 stat().location 的会话目录写入台账（artifactDirectory）", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	const result = await moveToTrash(ctx, { sessionId: "s1" });
	assert.equal(result.ok, true);
	const ledger = readLedger();
	assert.equal(ledger.entries.s1.artifactDirectory, ctx.dirs.s1);
});

test("G10c · 删除会话时关闭它拥有的终端", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	const originalGet = ctx.get;
	const killed = [];
	ctx.get = (name) => {
		if (name === "agents") return { get: () => ({ id: "s1" }) };
		if (name === "terminals") {
			return {
				list: () => [{ sessionId: "t1" }],
				kill: async (_owner, id) => { killed.push(id); return true; },
			};
		}
		return originalGet(name);
	};
	const report = await removeSession(ctx, "s1");
	assert.deepEqual(killed, ["t1"]);
	assert.equal(report.terminalsKilled, 1);
});

// ───────────────────────── 附加：状态机与迁移 ─────────────────────────

test("附加 · pending/orphaned 的 expireAt 被强制归零；v1 台账自动迁移", () => {
	const raw = {
		version: 1,
		config: { retentionDays: 14 },
		entries: {
			p1: { sessionId: "p1", state: "pending", expireAt: 9999999999999 },
			o1: { sessionId: "o1", state: "orphaned", expireAt: 9999999999999 },
		},
	};
	const clean = writeLedger(raw);
	void clean;
	const ledger = readLedger();
	assert.equal(ledger.version, 2);
	assert.equal(ledger.entries.p1.expireAt, null);
	assert.equal(ledger.entries.o1.expireAt, null);
	assert.equal(ledger.entries.p1.retentionDays, 14, "v1 遗留 pending 退回默认天数，不会永久卡住");
});

test("附加 · sanitizeConfig 坏值退回传入的 fallback", () => {
	assert.equal(sanitizeConfig({ retentionDays: "abc" }, { retentionDays: 30 }).retentionDays, 30);
	assert.equal(sanitizeConfig({ retentionDays: null }, { retentionDays: 30 }).retentionDays, null);
	assert.equal(sanitizeConfig({ retentionDays: 7 }, {}).retentionDays, 7);
});
