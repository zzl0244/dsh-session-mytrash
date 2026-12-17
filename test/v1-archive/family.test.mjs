/**
 * family.test.mjs —— 会话家族发现（子智能体血统 vs fork 派生独立对话）
 *
 * 关键不变量：**自动清理不得连带删 fork 派生的独立对话**。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

const { gatherDescendants, DESCENDANT_KINDS } = await import("../pkg/lib/family.js");

/**
 * 造一个假 ctx。
 * @param {object[]} sessions - 会话 header 列表。
 * @param {object[]} catalog - 子智能体目录（挂在根会话下）。
 * @param {object[]} descendants - subagents 服务返回的后代。
 * @returns {object} 假 ctx。
 */
function fakeCtx(sessions, catalog = [], descendants = []) {
	return {
		get(name) {
			if (name === "sessionQuery") {
				return {
					async listSessions() {
						return sessions.map((header) => ({ header }));
					},
					async observeSession(id) {
						return {
							projection: {
								subagentCatalog: id === "root" ? catalog : [],
							},
						};
					},
				};
			}
			if (name === "subagents") {
				return {
					async listDescendants() {
						return descendants;
					},
				};
			}
			return undefined;
		},
	};
}

test("家族：header 血缘 ⇒ 子智能体血统与 fork 派生分开标注", async () => {
	const ctx = fakeCtx([
		{ id: "root" },
		{ id: "child-sub", parentSession: "root", origin: "subagent" },
		{ id: "child-fork", parentSession: "root" },
	]);
	const list = await gatherDescendants(ctx, "root");
	const byId = Object.fromEntries(list.map((row) => [row.id, row]));
	assert.equal(byId["child-sub"].kind, DESCENDANT_KINDS.subagent);
	assert.equal(byId["child-fork"].kind, DESCENDANT_KINDS.derived);
	assert.equal(byId["child-sub"].parentId, "root");
});

test("家族：深度降序返回（深的先删）", async () => {
	const ctx = fakeCtx([
		{ id: "root" },
		{ id: "mid", parentSession: "root", origin: "subagent" },
		{ id: "leaf", parentSession: "mid", origin: "subagent" },
	]);
	const list = await gatherDescendants(ctx, "root");
	assert.deepEqual(list.map((row) => row.id), ["leaf", "mid"]);
});

test("家族：子智能体目录里的孩子也能被收到（血缘之外的分支）", async () => {
	const ctx = fakeCtx([{ id: "root" }], [{ id: "cat-child", cwd: "/tmp/x" }]);
	const list = await gatherDescendants(ctx, "root");
	assert.equal(list.length, 1);
	assert.equal(list[0].id, "cat-child");
	assert.equal(list[0].kind, DESCENDANT_KINDS.subagent);
});

test("家族：subagents 服务的后代清单也能被收到", async () => {
	const ctx = fakeCtx([{ id: "root" }], [], [{ id: "svc-child", depth: 1 }]);
	const list = await gatherDescendants(ctx, "root");
	assert.equal(list.length, 1);
	assert.equal(list[0].id, "svc-child");
});

test("家族：没有后代 ⇒ 空数组", async () => {
	const ctx = fakeCtx([{ id: "root" }]);
	assert.deepEqual(await gatherDescendants(ctx, "root"), []);
});

test("家族：环状血缘不会死循环", async () => {
	const ctx = fakeCtx([
		{ id: "a", parentSession: "b" },
		{ id: "b", parentSession: "a" },
	]);
	const list = await gatherDescendants(ctx, "a");
	assert.ok(Array.isArray(list));
});

test("家族：sessionQuery 不可用 ⇒ 记 warning 而不是抛错", async () => {
	const warnings = [];
	const list = await gatherDescendants({ get: () => undefined }, "root", warnings);
	assert.deepEqual(list, []);
	assert.ok(warnings.length > 0);
});
