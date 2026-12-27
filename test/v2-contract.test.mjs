/**
 * contract.test.mjs —— 模块间接口契约校验
 *
 * README §3 声明的导出名必须真实存在。这是「拿到真实校验器就别读源码猜契约」的落地：
 * 由 Node 自己 import 一遍，缺导出当场红。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DSH_SESSION_MYTRASH_NO_LOCK = "1";

const B = "../lib";
const ledger = await import(`${B}/ledger.js`);
const activity = await import(`${B}/activity.js`);
const httpGuard = await import(`${B}/http-guard.js`);
const family = await import(`${B}/family.js`);
const removeSession = await import(`${B}/remove-session.js`);
const trashOps = await import(`${B}/trash-ops.js`);
const sweeper = await import(`${B}/sweeper.js`);
const routes = await import(`${B}/routes.js`);
const index = await import(`${B}/index.js`);

test("契约 · ledger.js 导出齐全", () => {
	for (const name of [
		"LEDGER_VERSION", "DEFAULT_CONFIG", "STATES", "REASONS", "SESSION_ID_PATTERN",
		"dshHome", "ledgerPath", "tokenPath", "entryKey", "emptyLedger",
		"sanitizeConfig", "sanitizeEntry", "sanitizeLedger", "readLedger", "readToken",
		"ensureToken", "acquireLock", "writeLedger", "withLedger", "listEntries", "expiryInfo",
	]) {
		assert.notEqual(ledger[name], undefined, `ledger.js 缺导出 ${name}`);
	}
});

test("契约 · 其余模块导出齐全", () => {
	const groups = [
		["activity.js", activity, ["sessionActivity", "isSessionBusy", "ActivityProbeError"]],
		["http-guard.js", httpGuard, [
			"TOKEN_HEADER", "localAddresses", "authorityName", "loopbackAuthority",
			"trustedHostList", "trustedAuthority", "tokenMatches", "sameOrigin",
		]],
		["family.js", family, ["DESCENDANT_KINDS", "gatherDescendants", "inspectFamily"]],
		["remove-session.js", removeSession, ["directoryFromSnapshot", "removeSession"]],
		["trash-ops.js", trashOps, [
			"REASON_MANUAL", "REASON_HANDOFF", "REASON_ADOPT", "isArchived", "isPinned",
			"computeExpireAt", "moveToTrash", "completePending", "cancelPending", "adopt",
			"restore", "discard", "listTrash", "inspect", "purge", "markExpiring",
			"emptyTrash", "readConfig", "writeConfig", "setRetention",
		]],
		["sweeper.js", sweeper, ["startSweeper"]],
		["routes.js", routes, ["buildRoutes", "ROUTE_PREFIX"]],
		["index.js", index, ["name", "inject", "apply", "ledgerPath"]],
	];
	for (const [label, module, names] of groups) {
		for (const name of names) {
			assert.notEqual(module[name], undefined, `${label} 缺导出 ${name}`);
		}
	}
});

test("契约 · buildRoutes 返回 12 个 exact 路径且 handler 都是函数", () => {
	const specs = routes.buildRoutes({ get: () => undefined, emit() {} }, {});
	assert.equal(specs.length, 12, "12 个路径（/config 同时接受 GET/POST）");
	for (const spec of specs) {
		assert.equal(spec.kind, "exact");
		assert.ok(spec.path.startsWith(routes.ROUTE_PREFIX + "/"));
		assert.equal(typeof spec.handler, "function");
		assert.equal(spec.methods, undefined, "不要把 methods 泄漏给 webServer.register");
	}
});

test("契约 · 状态与常量自洽", () => {
	assert.equal(ledger.LEDGER_VERSION, 2);
	assert.ok(ledger.STATES.includes("expiring"));
	assert.ok(ledger.REASONS.includes("adopt"));
	assert.equal(ledger.DEFAULT_CONFIG.retentionDays, 14);
	assert.equal(ledger.DEFAULT_CONFIG.graceHours, 24);
	assert.equal(index.name, "session-mytrash");
	assert.deepEqual(index.inject, []);
});
