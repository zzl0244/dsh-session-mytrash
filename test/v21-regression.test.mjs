/**
 * v21-regression.test.mjs —— 2026-11-12 独立复核的修复回归门（R-01 ～ R-07）
 *
 * 运行：在本包根目录执行 `node --test "tests/*.test.mjs"`
 * 纪律：每个用例独立 DSH_HOME；只测「能区分缺陷与修复」的样例。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DSH_SESSION_MYTRASH_NO_LOCK = "1";
process.env.DSH_SESSION_MYTRASH_TOKEN = "test-token";

const B = "../lib";

const { authorize } = await import(`${B}/http-guard.js`);
const { readLedger, writeLedger, withLedger } = await import(`${B}/ledger.js`);
const { adopt, purge, completePending, listTrash, moveToTrash } = await import(`${B}/trash-ops.js`);
const { buildRoutes } = await import(`${B}/routes.js`);
const { startSweeper } = await import(`${B}/sweeper.js`);
const index = await import(`${B}/index.js`);

/**
 * 造一个假宿主上下文。
 * @param {object} [options] - 选项。
 * @returns {object} ctx。
 */
function fakeCtx(options = {}) {
	const home = mkdtempSync(join(tmpdir(), "st-v21-"));
	process.env.DSH_HOME = home;
	const archived = new Set(options.archived ?? []);
	const pinned = new Set(options.pinned ?? []);
	const busy = new Set(options.busy ?? []);
	const sessions = options.sessions ?? [];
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
		async archiveSession(id) {
			if (options.archiveThrows instanceof Error) throw options.archiveThrows;
			archived.add(id);
			pinned.delete(id);
		},
		async unarchiveSession(id) { archived.delete(id); },
		async pinSession(id) { pinned.add(id); },
		list() { return [{ id: "ws", sessionIds: sessions.map((row) => row.id), async detachSession() {} }]; },
	};
	return {
		home, dirs, archived, pinned, busy, sessions, registry,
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
					if (Array.isArray(options.titleCalls)) options.titleCalls.push([...ids]);
					return ids.map((id) => ({ status: "fulfilled", value: { title: { title: `T-${id}` } } }));
				},
				async listSessions() { return sessions.map((header) => ({ header })); },
				async observeSession(id) {
					return {
						projections: { values: { subagentCatalog: id === "root" ? (options.catalog ?? []) : [] } },
						[Symbol.dispose]() {},
					};
				},
			};
			if (name === "subagents") return { async listDescendants() { return options.descendants ?? []; } };
			if (name === "storageDomain") return { get() { return { table() { return { async delete() { return true; } }; } }; } };
			if (name === "connection") return options.connection;
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			if (event === "workspace/session-activity") return busy.has(payload.sessionId) ? [{ kind: "turn" }] : [];
			return fallback();
		},
		emit() {},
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
		on() {},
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
	const record = { status: 0, payload: null };
	return {
		record,
		headersSent: false,
		writableEnded: false,
		writeHead(status) { record.status = status; this.headersSent = true; return this; },
		end(body) { record.payload = body === undefined ? "" : String(body); this.writableEnded = true; },
	};
}

// ───────────────────────── R-01 门禁 ─────────────────────────

test("R-01 · 伪造 Origin 的局域网客户端必须被宿主鉴权挡住", () => {
	const forged = { headers: { host: "192.168.2.108:3080", origin: "http://192.168.2.108:3080" } };
	// 宿主拒绝（没有会话 cookie）⇒ 403/401，绝不放行。
	const denied = authorize(fakeRequest(forged), { get: () => ({ requestRejection: () => 401 }) });
	assert.equal(denied.ok, false, "宿主判定未认证 ⇒ 必须拒绝");
	assert.equal(denied.status, 401);
	// 宿主放行（浏览器带会话 cookie）⇒ 放行。
	const allowed = authorize(fakeRequest(forged), { get: () => ({ requestRejection: () => undefined }) });
	assert.equal(allowed.ok, true, "宿主已认证 ⇒ 放行");
	// 没有连接服务时才退回 Origin 判据（headless / 测试环境）。
	const fallback = authorize(fakeRequest(forged), { get: () => undefined });
	assert.equal(fallback.ok, true, "无连接服务时退回 Origin 同源判据");
	// token 通道始终可用（脚本运维）。
	const token = authorize(fakeRequest({ headers: { host: "127.0.0.1:3080", "x-dsh-session-mytrash-token": "test-token" } }), {
		get: () => ({ requestRejection: () => 401 }),
	});
	assert.equal(token.ok, true, "脚本通道凭 token 放行");
});

test("R-01 · 路由层：伪造 Origin 的写请求必须拿不到 200", async () => {
	const ctx = fakeCtx({ connection: { requestRejection: () => 401 } });
	ctx.get = (name) => (name === "connection" ? { requestRejection: () => 401 } : undefined);
	const routes = buildRoutes(ctx, {});
	const empty = routes.find((route) => route.path.endsWith("/empty"));
	const response = fakeResponse();
	await empty.handler(fakeRequest({ method: "POST", headers: { host: "192.168.2.108:3080", origin: "http://192.168.2.108:3080" } }), response);
	assert.notEqual(response.record.status, 200, "未通过鉴权 ⇒ 不得执行清空");
	assert.ok(response.record.status === 401 || response.record.status === 403);
});

// ───────────────────────── R-02 配置 400 ─────────────────────────

test("R-02 · /config 写 retentionDays=0 必须回 400 而不是 500", async () => {
	const ctx = fakeCtx();
	const routes = buildRoutes(ctx, {});
	const config = routes.find((route) => route.path.endsWith("/config"));
	const response = fakeResponse();
	const request = fakeRequest({
		method: "POST",
		headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" },
		body: { retentionDays: 0 },
	});
	await config.handler(request, response);
	assert.equal(response.record.status, 400, "非法保留期是客户端错误 ⇒ 400");
});

// ───────────────────────── R-03 purge 幂等 ─────────────────────────

test("R-03 · 会话记录已不存在时 purge 必须算已删并清台账", async () => {
	const ctx = fakeCtx({ archived: ["s1"], sessions: [] });
	await withLedger((ledger) => {
		// cwd 留空 ⇒ 不能走「按 cwd 现算路径」的补漏分支，才测得到幂等语义本身。
		ledger.entries.s1 = {
			sessionId: "s1", title: "", cwd: "", workspaceId: "", pinned: false,
			state: "trashed", reason: "manual", requestedAt: Date.now(), trashedAt: Date.now(),
			expireAt: null, purgeAfter: null, retentionDays: 14, bytes: 0, note: "",
		};
		return { ledger, result: undefined };
	});
	const result = await purge(ctx, "s1", { manual: true, scope: "all" });
	assert.equal(result.ok, true, `not-found 必须算幂等成功，实际：${JSON.stringify(result.failures)}`);
	assert.equal(readLedger().entries.s1, undefined, "台账条目必须被清掉");
});

// ───────────────────────── R-04 父先删 ─────────────────────────

test("R-04 · 后代删失败时父会话必须保留（下一轮才能重试）", async () => {
	const ctx = fakeCtx({
		archived: ["root", "child"],
		sessions: [{ id: "root", cwd: "/tmp/p", origin: "subagent", parentSession: undefined }, { id: "child", cwd: "/tmp/p", origin: "subagent", parentSession: "root" }],
		descendants: [{ id: "child", depth: 1, parentId: "root" }],
	});
	// 让 child 的持久化定位失败（删不掉），root 正常。
	const originalGet = ctx.get.bind(ctx);
	ctx.get = (name) => {
		if (name === "workspaceRegistry") return ctx.registry;
		if (name === "sessionPersistence") {
			return {
				async stat(id) {
					if (id === "child") throw new Error("磁盘故障");
					const row = ctx.sessions.find((item) => item.id === id);
					return row === undefined ? undefined : {
						header: row,
						location: { kind: "jsonl", path: join(ctx.home, "sessions", row.id, "log.jsonl") },
					};
				},
			};
		}
		return originalGet(name);
	};
	await withLedger((ledger) => {
		ledger.entries.root = {
			sessionId: "root", title: "", cwd: "/tmp/p", workspaceId: "", pinned: false,
			state: "trashed", reason: "manual", requestedAt: Date.now(), trashedAt: Date.now(),
			expireAt: null, purgeAfter: null, retentionDays: 14, bytes: 0, note: "",
		};
		return { ledger, result: undefined };
	});
	const result = await purge(ctx, "root", { manual: true, scope: "all" });
	assert.equal(result.ok, false, "有后代没删净 ⇒ 本轮不算成功");
	assert.equal(readLedger().entries.root !== undefined, true, "父台账条目必须保留");
	assert.equal(ctx.archived.has("root"), true, "父会话必须仍在归档集合里（不能先被删掉）");
});

// ───────────────────────── R-05 adopt(orphaned) ─────────────────────────

test("R-05 · orphaned 条目重新入站必须真的重新归档", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await withLedger((ledger) => {
		ledger.entries.s1 = {
			sessionId: "s1", title: "T", cwd: "/tmp/p", workspaceId: "", pinned: false,
			state: "orphaned", reason: "manual", requestedAt: Date.now(), trashedAt: Date.now(),
			expireAt: null, purgeAfter: null, retentionDays: 14, bytes: 0, note: "",
		};
		return { ledger, result: undefined };
	});
	const result = await adopt(ctx, { sessionId: "s1" });
	assert.equal(result.ok, true, `重新入站必须成功：${result.message}`);
	assert.equal(result.state, "trashed");
	assert.equal(ctx.archived.has("s1"), true, "会话必须重新进入归档集合");
	assert.equal(readLedger().entries.s1.state, "trashed", "台账必须改回 trashed");
});

// ───────────────────────── R-07 pending ─────────────────────────

test("R-07 · 会话不存在时 pending 必须被丢弃（不再永远排队）", async () => {
	const unknown = new Error("cannot archive session 's1': no such session");
	unknown.name = "WorkspaceUnknownSessionError";
	// 路径一：入站当场就知道会话不存在。
	const ctx = fakeCtx({ sessions: [], archiveThrows: unknown });
	await moveToTrash(ctx, { sessionId: "s1", reason: "manual" });
	assert.equal(readLedger().entries.s1, undefined, "会话不存在 ⇒ 不该留下永久 pending");

	// 路径二：入站时还在，轮询时才发现会话没了（sweeper 走的就是这条路）。
	const ctx2 = fakeCtx({ sessions: [{ id: "s2", cwd: "/tmp/p" }], archiveThrows: unknown });
	await withLedger((ledger) => {
		ledger.entries.s2 = {
			sessionId: "s2", title: "", cwd: "/tmp/p", workspaceId: "", pinned: false,
			state: "pending", reason: "manual", requestedAt: Date.now(), trashedAt: 0,
			expireAt: null, purgeAfter: null, retentionDays: 14, bytes: 0, note: "",
		};
		return { ledger, result: undefined };
	});
	const result = await completePending(ctx2, "s2");
	assert.equal(result.ok, true);
	assert.equal(result.dropped, true, "轮询时发现会话不存在 ⇒ 必须丢弃条目");
	assert.equal(readLedger().entries.s2, undefined, "pending 条目必须被清掉");
});

test("R-07 · 排队超时要写明已排队时长（并可被面板看到）", async () => {
	const ctx = fakeCtx({ busy: ["s1"], sessions: [{ id: "s1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "s1", reason: "manual" });
	await withLedger((ledger) => {
		const entry = ledger.entries.s1;
		entry.requestedAt = Date.now() - 45 * 60_000;
		ledger.entries.s1 = entry;
		return { ledger, result: undefined };
	});
	const result = await completePending(ctx, "s1");
	assert.equal(result.ok, true);
	assert.equal(result.state, "pending", "仍在运行 ⇒ 继续排队");
	assert.ok(readLedger().entries.s1.note.includes("已排队"), "超时后必须写明排队时长");
	const list = await listTrash(ctx);
	const row = list.entries.find((entry) => entry.sessionId === "s1");
	assert.ok(row.waitingMs >= 44 * 60_000, "列表必须暴露已排队时长");
});

// ───────────────────────── R-10 清扫配额 ─────────────────────────

test("R-10 · 到期条目再多，宽限期条目也必须拿到保底配额", async () => {
	const ctx = fakeCtx({
		sessions: ["t1", "t2", "t3", "t4", "t5", "t6", "g1", "g2"].map((id) => ({ id, cwd: "/tmp/p" })),
	});
	for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
		await moveToTrash(ctx, { sessionId: id, reason: "manual" });
	}
	await withLedger((ledger) => {
		const past = Date.now() - 1000;
		for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
			ledger.entries[id].expireAt = past;
		}
		for (const id of ["g1", "g2"]) {
			ledger.entries[id] = {
				sessionId: id, title: "", cwd: "/tmp/p", workspaceId: "", pinned: false,
				state: "expiring", reason: "manual", requestedAt: Date.now() - 10_000, trashedAt: Date.now() - 10_000,
				expireAt: past, purgeAfter: past, retentionDays: 14, bytes: 0, note: "",
			};
		}
		return { ledger, result: undefined };
	});
	const purged = [];
	const sweeper = startSweeper(ctx, {
		config: { pollIntervalSeconds: 5, sweepIntervalMinutes: 60, graceHours: 24, maxPurgePerSweep: 4 },
		completePending: async () => {},
		markExpiring: async () => {},
		purge: async (id) => { purged.push(id); },
		log: () => {},
		enabled: true,
	});
	await sweeper.sweepExpired();
	sweeper.stop();
	assert.ok(
		purged.some((id) => id === "g1" || id === "g2"),
		`到期条目不能把宽限期的清理饿死，实际处理：${JSON.stringify(purged)}`,
	);
});

// ───────────────────────── R-06 路由重复注册 ─────────────────────────

test("R-06 · 路由注册重试不得重复注册同一路径", async () => {
	const home = mkdtempSync(join(tmpdir(), "st-v21-r6-"));
	process.env.DSH_HOME = home;
	const registered = [];
	const attempts = [];
	let failFirst = true;
	const webServer = {
		register(spec) {
			attempts.push(spec.path);
			if (registered.includes(spec.path)) throw new Error(`duplicate route ${spec.path}`);
			if (failFirst && spec.path.endsWith("/list")) {
				failFirst = false;
				throw new Error("临时冲突");
			}
			registered.push(spec.path);
		},
	};
	const ctx = {
		get: (name) => (name === "webServer" ? webServer : undefined),
		on() {},
		logger: { warn() {}, info() {} },
	};
	index.apply(ctx, {});
	assert.equal(registered.length, 11, `首轮应当有一路失败、其余成功，实际 ${registered.length}`);
	await new Promise((resolve) => setTimeout(resolve, 2200));
	assert.equal(new Set(registered).size, registered.length, "同一路径不得注册两次");
	assert.equal(registered.length, 12, `12 条路由都应注册成功，实际 ${registered.length}`);
	// ⚠️ 关键判据：重试**只补注册失败的那一条**，不能整轮重注册
	//（`webServer.register` 对重复 (kind,path) 抛错 ⇒ 整轮重注册会让 routesRegistered 永远为假）。
	const repeated = attempts.filter((path, index) => attempts.indexOf(path) !== index);
	assert.deepEqual(repeated, ["/dsh-session-mytrash/list"], "只有失败的那条允许重试一次");
});

// ───────────────────────── R-11 标题缓存 ─────────────────────────

test("R-11 · /list 的标题必须缓存：重复调用不再读语料，且标题不串号", async () => {
	const calls = [];
	const ctx = fakeCtx({ archived: ["c-a1", "c-a2"], titleCalls: calls });
	const first = await listTrash(ctx);
	assert.deepEqual(
		first.nativeArchived.map((row) => row.title).sort(),
		["T-c-a1", "T-c-a2"],
		"标题必须来自宿主（不是退回 id）",
	);
	assert.equal(calls.length, 1, "首轮应当只读一次标题");

	const second = await listTrash(ctx);
	assert.equal(calls.length, 1, "第二次必须命中缓存（真机实测：不缓存时 /list 要 3~4 秒）");
	assert.equal(second.nativeArchived.length, 2, "缓存不能影响列表条数");

	ctx.archived.add("c-b1");
	const third = await listTrash(ctx);
	assert.equal(calls.length, 2, "只补读缺失的那一条");
	assert.deepEqual(calls[1], ["c-b1"], "补读请求只能带缺失的 id");
	const byId = Object.fromEntries(third.nativeArchived.map((row) => [row.sessionId, row.title]));
	assert.equal(byId["c-a1"], "T-c-a1", "旧标题不能串号");
	assert.equal(byId["c-b1"], "T-c-b1", "新会话的标题要对得上");
});

// ───────────────────────── R-12 无 UI 兜底（G16 的离线门） ─────────────────────────

test("R-12 · webServer 一直不可用时：自动清扫必须保持禁用，且必须打告警", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "busy9", cwd: "/tmp/p" }], busy: ["busy9"] });
	// 先造一个 pending 条目（会话在忙 ⇒ 不打断，排队）
	const result = await moveToTrash(ctx, { sessionId: "busy9", reason: "manual" });
	assert.equal(result.state, "pending", "忙会话必须排队而不是立刻入站");

	// 现在在一个**没有 webServer** 的宿主里启动插件
	const warns = [];
	const bare = { get: () => undefined, on() {}, logger: { warn: (m) => warns.push(String(m)), info() {} } };
	index.apply(bare, {});
	// 重试 10 次 × 1.5s 后才放弃并告警
	const deadline = Date.now() + 25_000;
	while (Date.now() < deadline && !warns.some((m) => m.includes("webServer"))) {
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	assert.ok(
		warns.some((m) => m.includes("webServer") && m.includes("自动清扫已禁用")),
		"webServer 一直不可用时必须打告警并说明自动清扫已禁用",
	);
	// 清扫没被启用 ⇒ pollPending 不会跑 ⇒ 条目必须还停在 pending（没人在看 ⇒ 不动）
	assert.equal(
		readLedger().entries.busy9.state,
		"pending",
		"没有 UI 可观测时不得在后台静默推进会话",
	);
});

// ───────────────────────── R-13 / R-14 交接延迟窗口 ─────────────────────────

test("R-13 · 交接来源必须在延迟窗口结束后才允许归档（哪怕会话已空闲）", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "h1", cwd: "/tmp/p" }] });
	// 延迟 60 分钟（默认）
	const result = await moveToTrash(ctx, { sessionId: "h1", reason: "handoff" });
	assert.equal(result.state, "pending", "交接来源必须落 pending");
	const entry = readLedger().entries.h1;
	assert.ok(entry.notBefore > Date.now(), "必须写死 notBefore（延迟窗口的终点）");
	assert.ok(!ctx.archived.has("h1"), "延迟窗口内不得归档");

	// 会话已经空闲，但窗口没过 ⇒ completePending 仍不许归档
	const done = await completePending(ctx, "h1");
	assert.equal(done.state, "pending", "窗口内不得转 trashed");
	assert.ok(!ctx.archived.has("h1"), "窗口内绝不能归档");

	// 窗口过了 ⇒ 立刻归档
	await withLedger((ledger) => {
		ledger.entries.h1.notBefore = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const after = await completePending(ctx, "h1");
	assert.equal(after.state, "trashed", "窗口过后应完成入站");
	assert.ok(ctx.archived.has("h1"), "窗口过后必须真的归档");
});

test("R-14 · 延迟窗口不得被 pending 超时提前丢弃（否则交接功能静默失效）", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "h2", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "h2", reason: "handoff" });
	// 模拟：已经排队 40 分钟（> pendingTimeoutMinutes 的 30），延迟窗口是 60 分钟
	await withLedger((ledger) => {
		ledger.entries.h2.requestedAt = Date.now() - 40 * 60_000;
		ledger.entries.h2.notBefore = Date.now() + 20 * 60_000;
		return { ledger, result: undefined };
	});
	// 会话一直忙 ⇒ 会走到「排队超时」分支
	ctx.busy.add("h2");
	const done = await completePending(ctx, "h2");
	assert.equal(done.state, "pending", "窗口内的忙会话不得被丢弃");
	assert.ok(readLedger().entries.h2 !== undefined, "条目不得被丢弃（否则 60 分钟延迟永远等不到）");

	// 窗口过了但会话还忙 ⇒ 依旧排队（窗口结束后**再给** pendingTimeoutMinutes 的宽限）
	await withLedger((ledger) => {
		ledger.entries.h2.notBefore = Date.now() - 1000;
		return { ledger, result: undefined };
	});
	const still = await completePending(ctx, "h2");
	assert.equal(still.state, "pending", "窗口过了但会话仍在跑 ⇒ 继续排队");
	assert.ok(readLedger().entries.h2 !== undefined, "条目不得被丢弃");

	// 宽限也用完（交接 95 分钟前发生，60 分钟窗口在 35 分钟前结束，窗口后又忙了 35 分钟 > 30 宽限）
	await withLedger((ledger) => {
		ledger.entries.h2.requestedAt = Date.now() - 95 * 60_000;
		ledger.entries.h2.notBefore = Date.now() - 35 * 60_000;
		return { ledger, result: undefined };
	});
	const late = await completePending(ctx, "h2");
	assert.equal(late.state, "pending", "仍在跑就继续排队");
	assert.ok(readLedger().entries.h2.note.includes("已排队"), "超时后必须写明已排队时长");
});

test("R-15 · 改延迟必须重算已排队的交接条目，且不影响手动条目", async () => {
	const ctx = fakeCtx({ sessions: [{ id: "h3", cwd: "/tmp/p" }, { id: "m1", cwd: "/tmp/p" }] });
	await moveToTrash(ctx, { sessionId: "h3", reason: "handoff" });
	await moveToTrash(ctx, { sessionId: "m1", reason: "manual" });
	const before = readLedger().entries.h3.notBefore;
	assert.ok(before > 0);

	const { applyHandoffDelay, writeConfig } = await import(`${B}/trash-ops.js`);
	await writeConfig({ handoffDelayMinutes: 120 });
	await applyHandoffDelay(120);
	const ledger = readLedger();
	assert.ok(ledger.entries.h3.notBefore > before, "交接条目的延迟窗口必须被拉长");
	assert.equal(ledger.entries.m1.notBefore, 0, "手动条目不受交接延迟影响");

	// 改成 0 ⇒ 窗口取消
	await writeConfig({ handoffDelayMinutes: 0 });
	await applyHandoffDelay(0);
	assert.equal(readLedger().entries.h3.notBefore, 0, "延迟改成 0 必须取消窗口");
});
