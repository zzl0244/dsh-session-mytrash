/**
 * routes.test.mjs —— 同源门禁 + 7 条路由
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "session-trash-routes-"));
process.env.DSH_HOME = home;

const { sameOrigin, trustedAuthority, authorityName, loopbackAuthority } = await import(
	"../pkg/lib/http-guard.js"
);
const { buildRoutes, ROUTE_PREFIX } = await import("../pkg/lib/routes.js");

/**
 * 造一个假请求。
 * @param {object} headers - 头。
 * @returns {object} 假请求。
 */
function fakeRequest(headers = {}) {
	return { method: "POST", headers: { host: "192.168.2.108:3080", ...headers } };
}

/**
 * 造一个假响应（记录状态码与体）。
 * @returns {object} 假响应。
 */
function fakeResponse() {
	const record = { status: 0, body: undefined, headersSent: false, writableEnded: false };
	return {
		record,
		writeHead(status, headers) {
			record.status = status;
			record.headers = headers;
			record.headersSent = true;
		},
		end(body) {
			record.body = body;
			record.writableEnded = true;
		},
	};
}

test("authorityName：去端口、IPv6 去方括号", () => {
	assert.equal(authorityName("192.168.2.108:3080"), "192.168.2.108");
	assert.equal(authorityName("[::1]:3080"), "::1");
	assert.equal(authorityName(""), undefined);
});

test("loopbackAuthority：认得三种回环写法", () => {
	assert.equal(loopbackAuthority("127.0.0.1:3080"), true);
	assert.equal(loopbackAuthority("localhost:3080"), true);
	assert.equal(loopbackAuthority("[::1]:3080"), true);
	assert.equal(loopbackAuthority("192.168.2.108:3080"), false);
});

test("trustedAuthority：本机接口地址算可信（不能只判回环）", () => {
	assert.equal(trustedAuthority("127.0.0.1:3080"), true);
	assert.equal(trustedAuthority("192.168.2.108:3080"), true);
	assert.equal(trustedAuthority("evil.example.com"), false);
});

test("同源门禁：sec-fetch-site=cross-site ⇒ 拒", () => {
	assert.equal(sameOrigin(fakeRequest({ "sec-fetch-site": "cross-site" })), false);
});

test("同源门禁：Origin 与 Host 不同 ⇒ 拒", () => {
	assert.equal(sameOrigin(fakeRequest({ origin: "http://evil.example.com" })), false);
});

test("同源门禁：Origin 与 Host 相同 ⇒ 放行", () => {
	assert.equal(sameOrigin(fakeRequest({ origin: "http://192.168.2.108:3080" })), true);
});

test("同源门禁：无 Origin 头 ⇒ 放行（浏览器跨站写必带 Origin）", () => {
	assert.equal(sameOrigin(fakeRequest({})), true);
});

test("同源门禁：Host 不可信 ⇒ 拒", () => {
	assert.equal(sameOrigin(fakeRequest({ host: "evil.example.com" })), false);
});

test("同源门禁：Origin 解析失败 ⇒ 拒", () => {
	assert.equal(sameOrigin(fakeRequest({ origin: "not a url" })), false);
});

/**
 * 造一个假 ctx。
 * @returns {object} 假 ctx。
 */
function fakeCtx() {
	const archived = new Set();
	return {
		get(name) {
			if (name === "workspaceRegistry") {
				return {
					get archivedSessionIds() {
						return [...archived];
					},
					archiveSession(id) {
						archived.add(id);
					},
					unarchiveSession(id) {
						archived.delete(id);
					},
					pinSession() {},
					list() {
						return [];
					},
				};
			}
			return undefined;
		},
		async waterfall(event, payload, fallback) {
			return fallback();
		},
		emit() {},
	};
}

test("7 条路由都注册了，路径前缀一致", () => {
	const routes = buildRoutes(fakeCtx(), {});
	const paths = routes.map((route) => route.path);
	assert.equal(routes.length, 7);
	for (const suffix of ["list", "trash", "restore", "purge", "empty", "config", "refresh"]) {
		assert.ok(paths.includes(`${ROUTE_PREFIX}/${suffix}`), `缺 ${suffix}`);
	}
	for (const route of routes) assert.equal(route.kind, "exact");
});

test("路由：不可信来源 ⇒ 403 untrusted-origin，不执行处理器", async () => {
	const routes = buildRoutes(fakeCtx(), {});
	const list = routes.find((route) => route.path.endsWith("/list"));
	const response = fakeResponse();
	await list.handler(fakeRequest({ "sec-fetch-site": "cross-site" }), response);
	assert.equal(response.record.status, 403);
	assert.match(response.record.body, /untrusted-origin/);
});

test("路由：list 返回条目数组", async () => {
	const routes = buildRoutes(fakeCtx(), {});
	const list = routes.find((route) => route.path.endsWith("/list"));
	const response = fakeResponse();
	await list.handler(fakeRequest({ origin: "http://192.168.2.108:3080" }), response);
	assert.equal(response.record.status, 200);
	const parsed = JSON.parse(response.record.body);
	assert.equal(parsed.ok, true);
	assert.ok(Array.isArray(parsed.entries));
});

test("路由：trash 缺 sessionId ⇒ 400", async () => {
	const routes = buildRoutes(fakeCtx(), {});
	const route = routes.find((row) => row.path.endsWith("/trash"));
	const response = fakeResponse();
	const request = fakeRequest({ origin: "http://192.168.2.108:3080" });
	request[Symbol.asyncIterator] = async function* () {
		yield Buffer.from(JSON.stringify({}), "utf8");
	};
	await route.handler(request, response);
	assert.equal(response.record.status, 400);
});

test("路由：config GET 读配置、POST 写配置并触发回调", async () => {
	let changed = null;
	const routes = buildRoutes(fakeCtx(), {
		onConfigChanged: (config) => {
			changed = config;
		},
	});
	const route = routes.find((row) => row.path.endsWith("/config"));
	const getResponse = fakeResponse();
	await route.handler(
		{ method: "GET", headers: { host: "192.168.2.108:3080" } },
		getResponse,
	);
	assert.equal(getResponse.record.status, 200);
	assert.equal(JSON.parse(getResponse.record.body).config.retentionDays, 14);

	const postResponse = fakeResponse();
	const postRequest = {
		method: "POST",
		headers: { host: "192.168.2.108:3080" },
		async *[Symbol.asyncIterator]() {
			yield Buffer.from(JSON.stringify({ retentionDays: 21 }), "utf8");
		},
	};
	await route.handler(postRequest, postResponse);
	assert.equal(postResponse.record.status, 200);
	assert.equal(changed.retentionDays, 21);
});

test("路由：config 非 GET/POST ⇒ 405", async () => {
	const routes = buildRoutes(fakeCtx(), {});
	const route = routes.find((row) => row.path.endsWith("/config"));
	const response = fakeResponse();
	await route.handler({ method: "DELETE", headers: { host: "192.168.2.108:3080" } }, response);
	assert.equal(response.record.status, 405);
});

test("路由：处理器抛错 ⇒ 500 而不是崩掉宿主", async () => {
	const ctx = fakeCtx();
	// 先塞一条台账条目，确保 handler 真的会去问 workspaceRegistry。
	const { withLedger } = await import("../pkg/lib/ledger.js");
	await withLedger((ledger) => {
		ledger.entries["boom-1"] = {
			sessionId: "boom-1",
			title: "t",
			cwd: "/tmp",
			workspaceId: "",
			pinned: false,
			state: "trashed",
			reason: "manual",
			requestedAt: Date.now(),
			trashedAt: Date.now(),
			expireAt: null,
			bytes: 0,
			note: "",
		};
		return { ledger, result: undefined };
	});
	ctx.get = () => {
		throw new Error("服务炸了");
	};
	const routes = buildRoutes(ctx, {});
	const route = routes.find((row) => row.path.endsWith("/list"));
	const response = fakeResponse();
	await route.handler({ method: "GET", headers: { host: "192.168.2.108:3080" } }, response);
	assert.equal(response.record.status, 500);
});
