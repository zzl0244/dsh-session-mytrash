/**
 * ledger.test.mjs —— 台账读写 / 校验 / 原子写
 *
 * 运行：node --test tests/
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	readLedger,
	writeLedger,
	withLedger,
	sanitizeConfig,
	sanitizeEntry,
	sanitizeLedger,
	emptyLedger,
	listEntries,
	expiryInfo,
	DEFAULT_CONFIG,
} from "../pkg/lib/ledger.js";

/**
 * 造一个临时台账路径。
 * @returns {string} 路径。
 */
function tempPath() {
	return join(mkdtempSync(join(tmpdir(), "session-trash-")), "session-trash.json");
}

test("默认配置：保留期 14 天、轮询 5s、清扫 60min、交接自动入站开", () => {
	assert.equal(DEFAULT_CONFIG.retentionDays, 14);
	assert.equal(DEFAULT_CONFIG.pollIntervalSeconds, 5);
	assert.equal(DEFAULT_CONFIG.sweepIntervalMinutes, 60);
	assert.equal(DEFAULT_CONFIG.autoTrashOnHandoff, true);
	assert.equal(DEFAULT_CONFIG.pendingTimeoutMinutes, 30);
});

test("配置校验：坏值退回默认，retentionDays=0 视为永久", () => {
	const config = sanitizeConfig({
		retentionDays: "abc",
		pollIntervalSeconds: 0,
		sweepIntervalMinutes: -3,
		autoTrashOnHandoff: "yes",
		pendingTimeoutMinutes: 2.9,
	});
	assert.equal(config.retentionDays, 14);
	assert.equal(config.pollIntervalSeconds, 5);
	assert.equal(config.sweepIntervalMinutes, 60);
	assert.equal(config.autoTrashOnHandoff, true);
	assert.equal(config.pendingTimeoutMinutes, 2);
	assert.equal(sanitizeConfig({ retentionDays: 0 }).retentionDays, null);
});

test("条目校验：坏 id / 坏状态被丢弃或归一", () => {
	assert.equal(sanitizeEntry({ sessionId: "../evil" }), null);
	assert.equal(sanitizeEntry({ sessionId: "ok-1" }).state, "pending");
	assert.equal(sanitizeEntry({ sessionId: "ok-1", state: "weird" }).state, "pending");
	assert.equal(sanitizeEntry({ sessionId: "ok-1", reason: "weird" }).reason, "manual");
	assert.equal(sanitizeEntry({ sessionId: "ok-1", expireAt: null }).expireAt, null);
});

test("台账校验：键与 sessionId 不一致的条目被丢弃", () => {
	const ledger = sanitizeLedger({
		version: 1,
		config: {},
		entries: {
			"a-1": { sessionId: "a-1", state: "trashed" },
			"b-1": { sessionId: "other", state: "trashed" },
		},
	});
	assert.deepEqual(Object.keys(ledger.entries), ["a-1"]);
});

test("读台账：文件不存在 ⇒ 空台账；坏 JSON ⇒ 空台账（不抛）", () => {
	const path = tempPath();
	assert.deepEqual(readLedger(path), emptyLedger());
	writeFileSync(path, "{ not json", "utf8");
	assert.deepEqual(readLedger(path), emptyLedger());
});

test("写台账：原子写（不留 .tmp），内容是合法 JSON", () => {
	const path = tempPath();
	writeLedger({ version: 1, config: { retentionDays: 7 }, entries: {} }, path);
	assert.equal(existsSync(`${path}.tmp`), false);
	const parsed = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(parsed.config.retentionDays, 7);
});

test("withLedger：串行改写不丢更新", async () => {
	const path = tempPath();
	await Promise.all([
		withLedger((ledger) => {
			ledger.entries["s1"] = { sessionId: "s1", state: "pending" };
			return { ledger, result: undefined };
		}, path),
		withLedger((ledger) => {
			ledger.entries["s2"] = { sessionId: "s2", state: "pending" };
			return { ledger, result: undefined };
		}, path),
	]);
	const ledger = readLedger(path);
	assert.deepEqual(Object.keys(ledger.entries).sort(), ["s1", "s2"]);
});

test("withLedger：一次写失败不卡死后续写", async () => {
	const path = tempPath();
	await assert.rejects(
		withLedger(() => {
			throw new Error("boom");
		}, path),
		/boom/,
	);
	const result = await withLedger((ledger) => {
		ledger.entries["s3"] = { sessionId: "s3", state: "pending" };
		return { ledger, result: "ok" };
	}, path);
	assert.equal(result, "ok");
	assert.deepEqual(Object.keys(readLedger(path).entries), ["s3"]);
});

test("listEntries：按请求时间倒序", () => {
	const ledger = {
		entries: {
			a: { sessionId: "a", requestedAt: 10 },
			b: { sessionId: "b", requestedAt: 30 },
			c: { sessionId: "c", requestedAt: 20 },
		},
	};
	assert.deepEqual(listEntries(ledger).map((row) => row.sessionId), ["b", "c", "a"]);
});

test("expiryInfo：永久保留没有到期时间；已到期 expired 为 true", () => {
	const now = 1_000_000;
	assert.equal(expiryInfo({ expireAt: null }, now).expired, false);
	assert.equal(expiryInfo({ expireAt: null }, now).remainingMs, null);
	const expired = expiryInfo({ expireAt: now - 1 }, now);
	assert.equal(expired.expired, true);
	assert.ok(expiryInfo({ expireAt: now + 86_400_000 }, now).remainingMs > 0);
});
