/**
 * ledger.js —— 回收站台账（插件自有 JSON 文件）· v2
 *
 * v2 变更（对应外部评审报告）：
 *  - B-9 / S-2：sanitizeConfig 支持 fallback；pending/orphaned 的 expireAt 强制归零。
 *  - S-3：跨进程 O_EXCL 文件锁 + 唯一 tmp；只读路径不再写盘。
 *  - S-4：损坏台账先备份 .corrupt-<ts>，再返回空账本，避免被下一次写覆盖。
 *  - D-12：新增 expiring 状态与 purgeAfter（24h 反悔窗口）。
 *  - D-13：新增 reason='adopt'。
 *  - D-14：新增本地 token（脚本调用通道）。
 *  - D-16.5：entryKey() 预留「cwd + id」复合主键。
 *
 * 三条纪律：原子写（tmp + rename）；手写字段校验（零依赖）；
 *          单进程 Promise 链 + 跨进程文件锁。
 */

import {
	mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, unlinkSync,
	openSync, closeSync, statSync, chmodSync, copyFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** 台账格式版本。v1 → v2 由 sanitizeLedger 自动迁移，无需手工改文件。 */
export const LEDGER_VERSION = 2;

/** 默认配置（patch 里的 config 只在首次启动时生效，之后以台账文件为准）。 */
export const DEFAULT_CONFIG = Object.freeze({
	/** 默认保留期（天）；null = 永久保留。API 禁止传 0。 */
	retentionDays: 14,
	/** pending 空闲轮询间隔（秒）。 */
	pollIntervalSeconds: 5,
	/** pending 排队超过多少分钟后在条目上标注「已排队 N 分钟」（分钟）；0 = 不标注。 */
	pendingTimeoutMinutes: 30,
	/** 到期 / 宽限期清扫间隔（分钟）。 */
	sweepIntervalMinutes: 60,
	/** 交接完成后旧会话自动入站。 */
	autoTrashOnHandoff: true,
	/** 交接完成后**延迟多少分钟**再自动入站（分钟）；0 = 立即（仍要等会话空闲）。 */
	handoffDelayMinutes: 60,
	/** 到期后的反悔窗口（小时）；0 = 到期即删。 */
	graceHours: 24,
	/** 单轮清扫最多处理条目数；超出的留到下一轮（限流，不是全拒）。 */
	maxPurgePerSweep: 20,
});

/** 允许的条目状态。 */
export const STATES = Object.freeze(["pending", "trashed", "expiring", "orphaned"]);

/** 允许的入站来源。 */
export const REASONS = Object.freeze(["manual", "handoff", "adopt"]);

/** 合法 session id 形状（与 deletetool 一致）。 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** 锁陈旧判定（毫秒）。 */
const LOCK_STALE_MS = 30_000;
/** 锁等待次数 × 每次 25ms。 */
const LOCK_ATTEMPTS = 20;

/**
 * 解析 DSH 主目录。
 * @returns {string} 主目录路径。
 */
export function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

/**
 * 台账文件路径。
 * @returns {string} 绝对路径。
 */
export function ledgerPath() {
	return join(dshHome(), "session-mytrash.json");
}

/**
 * 脚本调用 token 文件路径。
 * @returns {string} 绝对路径。
 */
export function tokenPath() {
	return join(dshHome(), "session-mytrash.token");
}

/**
 * 锁文件路径。
 * @param {string} [path] - 台账路径。
 * @returns {string} 锁路径。
 */
function lockPathOf(path) {
	return `${path}.lock`;
}

/**
 * 复合主键（预留给「sessionId 可能跨工作区重复」的场景，见 README §10-5）。
 * 当前台账仍以 sessionId 为主键；本函数供未来平滑切换。
 * @param {object} entry - 条目。
 * @returns {string} 复合键。
 */
export function entryKey(entry) {
	return `${String(entry?.cwd ?? "")}\u0000${String(entry?.sessionId ?? "")}`;
}

/**
 * 造一份空台账。
 * @param {object} [config] - 初始配置。
 * @returns {{version: number, config: object, entries: object}} 空台账。
 */
export function emptyLedger(config = {}) {
	return {
		version: LEDGER_VERSION,
		config: { ...DEFAULT_CONFIG, ...sanitizeConfig(config) },
		entries: {},
	};
}

/**
 * 校验配置字段。
 * 与 v1 的区别：接受第二个 fallback，坏值退回**当前值**而不是全局默认（B-9）。
 * @param {unknown} raw - 原始配置。
 * @param {object} [fallback] - 坏值回退基准，默认 DEFAULT_CONFIG。
 * @returns {object} 合法配置。
 */
export function sanitizeConfig(raw, fallback = DEFAULT_CONFIG) {
	const source = raw !== null && typeof raw === "object" ? raw : {};
	const base = fallback !== null && typeof fallback === "object" ? { ...DEFAULT_CONFIG, ...fallback } : DEFAULT_CONFIG;
	const out = {};

	// 显式 null = 永久保留；0 是 v1 的「永久」写法，兼容迁移为 null。
	// API 层（writeConfig / setRetention）另行拒绝 0，避免「0 天 = 立刻删」的误解。
	const rawDays = source.retentionDays;
	if (rawDays === undefined) out.retentionDays = base.retentionDays ?? DEFAULT_CONFIG.retentionDays;
	else if (rawDays === null || Number(rawDays) === 0) out.retentionDays = null;
	else {
		const days = Number(rawDays);
		out.retentionDays = Number.isFinite(days) && days > 0
			? Math.floor(days)
			: (base.retentionDays ?? DEFAULT_CONFIG.retentionDays);
	}

	const positiveInt = (value, min, key) => {
		const n = Number(value);
		return Number.isFinite(n) && n >= min
			? Math.floor(n)
			: (base[key] ?? DEFAULT_CONFIG[key]);
	};
	out.pollIntervalSeconds = positiveInt(source.pollIntervalSeconds, 1, "pollIntervalSeconds");
	out.pendingTimeoutMinutes = positiveInt(source.pendingTimeoutMinutes, 0, "pendingTimeoutMinutes");
	out.handoffDelayMinutes = positiveInt(source.handoffDelayMinutes, 0, "handoffDelayMinutes");
	out.sweepIntervalMinutes = positiveInt(source.sweepIntervalMinutes, 1, "sweepIntervalMinutes");
	out.graceHours = positiveInt(source.graceHours, 0, "graceHours");
	out.maxPurgePerSweep = positiveInt(source.maxPurgePerSweep, 1, "maxPurgePerSweep");
	out.autoTrashOnHandoff = typeof source.autoTrashOnHandoff === "boolean"
		? source.autoTrashOnHandoff
		: (base.autoTrashOnHandoff ?? DEFAULT_CONFIG.autoTrashOnHandoff);
	return out;
}

/**
 * 校验并规整一个条目。
 * 强制不变量：pending / orphaned 不带到期时间；expiring 必须带 purgeAfter。
 * @param {unknown} raw - 原始条目。
 * @returns {object|null} 合法条目；不合法返回 null。
 */
export function sanitizeEntry(raw) {
	if (raw === null || typeof raw !== "object") return null;
	const id = String(raw.sessionId ?? "");
	if (!SESSION_ID_PATTERN.test(id)) return null;
	const state = STATES.includes(raw.state) ? raw.state : "pending";
	const reason = REASONS.includes(raw.reason) ? raw.reason : "manual";
	const num = (value, fallback) => {
		const n = Number(value);
		return Number.isFinite(n) ? n : fallback;
	};
	const requestedAt = num(raw.requestedAt, 0);
	const trashedAt = num(raw.trashedAt, 0);

	let expireAt = null;
	let purgeAfter = null;
	if (state === "trashed" || state === "expiring") {
		if (raw.expireAt !== null && raw.expireAt !== undefined) {
			const n = Number(raw.expireAt);
			expireAt = Number.isFinite(n) ? n : null;
		}
	}
	if (state === "expiring") {
		const n = Number(raw.purgeAfter);
		purgeAfter = Number.isFinite(n) && n > 0 ? n : Date.now() + DEFAULT_CONFIG.graceHours * 3600_000;
	}

	// 入站时锁定的保留期（供 completePending 补算 expireAt）。
	// 显式 null = 永久保留；字段缺失（v1 台账迁移）退回默认天数，避免遗留 pending 永久不清理。
	let retentionDays = DEFAULT_CONFIG.retentionDays;
	if (raw.retentionDays === null) retentionDays = null;
	else if (raw.retentionDays !== undefined) {
		const n = Number(raw.retentionDays);
		retentionDays = Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CONFIG.retentionDays;
	}

	return {
		sessionId: id,
		title: typeof raw.title === "string" ? raw.title : "",
		cwd: typeof raw.cwd === "string" ? raw.cwd : "",
		// 入站时由公开 stat().location 取得的会话目录；会话记录先消失时用它在 purge 清残留目录。
		artifactDirectory: typeof raw.artifactDirectory === "string" ? raw.artifactDirectory : "",
		workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : "",
		pinned: raw.pinned === true,
		state,
		reason,
		requestedAt,
		trashedAt,
		expireAt,
		purgeAfter,
		// 最早允许归档的时刻（毫秒时间戳）；0 = 没有延迟窗口。
		// 只有交接来源会用到（用户要求「交接后延迟 N 分钟再入站」）。
		notBefore: num(raw.notBefore, 0),
		retentionDays,
		bytes: num(raw.bytes, 0),
		note: typeof raw.note === "string" ? raw.note : "",
	};
}

/**
 * 规整整份台账（读盘后用，含 v1 → v2 迁移）。
 * @param {unknown} raw - 原始内容。
 * @returns {{version: number, config: object, entries: object}} 合法台账。
 */
export function sanitizeLedger(raw) {
	if (raw === null || typeof raw !== "object") return emptyLedger();
	const entries = {};
	const source = raw.entries !== null && typeof raw.entries === "object" ? raw.entries : {};
	for (const [key, value] of Object.entries(source)) {
		const entry = sanitizeEntry(value);
		if (entry !== null && entry.sessionId === key) entries[key] = entry;
	}
	return {
		version: LEDGER_VERSION,
		config: sanitizeConfig(raw.config),
		entries,
	};
}

/**
 * 把损坏的台账备份一份，避免被后续写入静默覆盖（S-4）。
 * @param {string} path - 台账路径。
 * @returns {string|null} 备份路径。
 */
function backupCorrupt(path) {
	try {
		if (!existsSync(path)) return null;
		const backup = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
		copyFileSync(path, backup);
		return backup;
	} catch {
		return null;
	}
}

/**
 * 读台账（纯读，**不写盘**）。
 * 文件不存在 ⇒ 空台账；JSON 坏了 ⇒ 先备份再返回空台账，不抛。
 * @param {string} [path] - 台账路径。
 * @returns {{version: number, config: object, entries: object}} 台账。
 */
export function readLedger(path = ledgerPath()) {
	try {
		if (!existsSync(path)) return emptyLedger();
		const text = readFileSync(path, "utf8");
		if (text.trim() === "") return emptyLedger();
		return sanitizeLedger(JSON.parse(text));
	} catch {
		backupCorrupt(path);
		return emptyLedger();
	}
}

/**
 * 读脚本调用 token（不生成）。
 * 优先环境变量 DSH_SESSION_MYTRASH_TOKEN，其次 $DSH_HOME/session-mytrash.token。
 * @returns {string} token；不存在返回空串。
 */
export function readToken() {
	const fromEnv = process.env.DSH_SESSION_MYTRASH_TOKEN;
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
	try {
		const path = tokenPath();
		if (!existsSync(path)) return "";
		return readFileSync(path, "utf8").trim();
	} catch {
		return "";
	}
}

/**
 * 确保 token 存在（首次启动生成，权限 600）。
 * @returns {string} token。
 */
export function ensureToken() {
	const fromEnv = process.env.DSH_SESSION_MYTRASH_TOKEN;
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
	const path = tokenPath();
	try {
		if (existsSync(path)) {
			const existing = readFileSync(path, "utf8").trim();
			if (existing !== "") return existing;
		}
		mkdirSync(dirname(path), { recursive: true });
		const token = randomBytes(24).toString("hex");
		writeFileSync(path, token, { encoding: "utf8", mode: 0o600 });
		try { chmodSync(path, 0o600); } catch { /* 平台不支持时忽略 */ }
		return token;
	} catch {
		return "";
	}
}

/** 每路径一把锁，支持同进程内重入（withLedger → writeLedger 嵌套）。 */
const locks = new Map();

/**
 * 忙等一小段时间（同步阻塞，仅在跨进程锁竞争时发生）。
 * @param {number} ms - 毫秒。
 * @returns {void}
 */
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 申请跨进程台账锁；返回的 release 必须调用。
 * @param {string} [path] - 台账路径。
 * @returns {() => void} 释放函数。
 */
export function acquireLock(path = ledgerPath()) {
	if (process.env.DSH_SESSION_MYTRASH_NO_LOCK === "1") return () => {};
	const lock = lockPathOf(path);
	const held = locks.get(lock);
	if (held !== undefined) {
		held.depth += 1;
		return () => {
			held.depth -= 1;
			if (held.depth === 0) {
				try { held.release(); } catch { /* 已清理 */ }
				locks.delete(lock);
			}
		};
	}

	mkdirSync(dirname(path), { recursive: true });
	let fd;
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
		try {
			fd = openSync(lock, "wx", 0o600);
			break;
		} catch {
			try {
				const st = statSync(lock);
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					unlinkSync(lock);
					continue;
				}
			} catch { /* 锁刚好被释放，下一轮重试 */ }
			sleepSync(25);
		}
	}
	if (fd === undefined) throw new Error("session-mytrash: 台账锁获取超时（可能有另一个实例长时间持锁）");
	try { closeSync(fd); } catch { /* 已关闭 */ }

	const release = () => { try { unlinkSync(lock); } catch { /* 已不存在 */ } };
	const record = { depth: 1, release };
	locks.set(lock, record);
	return () => {
		record.depth -= 1;
		if (record.depth === 0) {
			try { release(); } catch { /* 已清理 */ }
			locks.delete(lock);
		}
	};
}

/**
 * 原子写台账（唯一 tmp + rename，持跨进程锁）。
 * @param {object} ledger - 台账内容。
 * @param {string} [path] - 台账路径。
 * @returns {void}
 */
export function writeLedger(ledger, path = ledgerPath()) {
	const release = acquireLock(path);
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const target = sanitizeLedger(ledger);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(target, null, 2)}\n`, "utf8");
		renameSync(tmp, path);
	} catch (error) {
		try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* 清理失败不影响主流程 */ }
		throw error;
	} finally {
		release();
	}
}

/** 写队列（保证单进程内并发调用不会互相覆盖）。 */
let chain = Promise.resolve();

/**
 * 以「读 → 改 → 写」的方式操作台账；同一进程同一时刻只有一个在跑。
 * ⚠️ 只读操作请用 readLedger()，不要借本函数读（v1 的 S-3：会让 GET /list 写盘）。
 * @template T
 * @param {(ledger: object) => {ledger: object, result: T} | Promise<{ledger: object, result: T}>} mutator - 修改函数。
 * @param {string} [path] - 台账路径。
 * @returns {Promise<T>} 修改函数的结果。
 */
export function withLedger(mutator, path = ledgerPath()) {
	const run = chain.then(async () => {
		const release = acquireLock(path);
		try {
			const current = readLedger(path);
			const outcome = await mutator(current);
			writeLedger(outcome.ledger, path); // 同路径锁可重入
			return outcome.result;
		} finally {
			release();
		}
	});
	chain = run.then(() => undefined, () => undefined);
	return run;
}

/**
 * 列出条目（按入站时间倒序）。
 * @param {object} ledger - 台账。
 * @returns {object[]} 条目数组。
 */
export function listEntries(ledger) {
	return Object.values(ledger.entries).sort((left, right) => right.requestedAt - left.requestedAt);
}

/**
 * 算一个条目的到期 / 宽限信息。
 * @param {object} entry - 条目。
 * @param {number} [now] - 当前时间戳。
 * @returns {{expireAt: number|null, remainingMs: number|null, expired: boolean, graceRemainingMs: number|null}} 到期信息。
 */
export function expiryInfo(entry, now = Date.now()) {
	const base = {
		expireAt: entry?.expireAt ?? null,
		remainingMs: null,
		expired: false,
		graceRemainingMs: null,
	};
	if (base.expireAt === null) return base;
	base.remainingMs = base.expireAt - now;
	base.expired = base.remainingMs <= 0;
	if (entry?.state === "expiring" && Number(entry.purgeAfter) > 0) {
		base.graceRemainingMs = Number(entry.purgeAfter) - now;
	}
	return base;
}
