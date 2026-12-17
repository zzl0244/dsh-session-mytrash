/**
 * sweeper.js —— 两个定时器 + 启动补扫 · v2
 *
 * | 定时器 | 默认 | 只做一件事 |
 * |---|---|---|
 * | ① pending 空闲轮询 | 5 秒 | pending → `completePending()`（**不是** moveToTrash，B-1） |
 * | ② 到期 / 宽限期清扫 | 60 分钟 | trashed 到期 → `markExpiring()`；expiring 到期 → `purge()` |
 *
 * v2 变更：
 *  - 回调签名改为 `completePending` / `markExpiring` / `purge`（v1 的 `archive` 会撞幂等分支）。
 *  - 只读路径用 `readLedger()`，**不写盘**（S-3）。
 *  - in-flight 标志：上一轮没跑完不启动下一轮（D-16.1）。
 *  - 时钟倒退检测 + 单轮到期限流（D-16.3）：不再因为系统时间前跳而一次性真删全部。
 *  - `setEnabled(false)`：webServer 不可用时禁用自动清扫，避免「无 UI 静默删」（S-11 / D-16.7）。
 */

import { readLedger } from "./ledger.js";

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 启动并管理两个定时器。
 * @param {object} ctx - 宿主 Cordis 上下文（本模块不直接使用，保留给回调与真机调试）。
 * @param {object} options - 选项。
 * @param {object} options.config - 初始配置。
 * @param {(id: string) => Promise<unknown>} options.completePending - 完成一个 pending 条目。
 * @param {(id: string) => Promise<unknown>} options.markExpiring - 进入宽限期。
 * @param {(id: string) => Promise<unknown>} options.purge - 真删一个条目。
 * @param {(message: string) => void} [options.log] - 日志回调。
 * @param {boolean} [options.enabled] - 初始是否启用，默认 true。
 * @returns {{stop: () => void, pollPending: () => Promise<void>, sweepExpired: () => Promise<void>, reconfigure: (next: object) => void, setEnabled: (value: boolean) => void, isEnabled: () => boolean}} 控制句柄。
 */
export function startSweeper(ctx, options) {
	void ctx;
	const log = typeof options.log === "function" ? options.log : () => {};
	let config = { ...options.config };
	let enabled = options.enabled !== false;
	let pollTimer = null;
	let sweepTimer = null;
	let pollRunning = false;
	let sweepRunning = false;

	/**
	 * pending 轮询：把已空闲的条目交给 completePending()。
	 * 忙判定在 trash-ops.completePending 内部完成，本函数只负责调度。
	 * @returns {Promise<void>} 本轮完成。
	 */
	async function pollPending() {
		if (pollRunning) return;
		pollRunning = true;
		try {
			const ledger = readLedger();
			const pending = Object.values(ledger.entries).filter((entry) => entry.state === "pending");
			for (const entry of pending) {
				try {
					await options.completePending(entry.sessionId);
				} catch (error) {
					log(`[session-mytrash] pending 处理失败（${entry.sessionId}）：${messageOf(error)}`);
				}
			}
		} finally {
			pollRunning = false;
		}
	}

	/**
	 * 到期清扫：trashed → expiring → purge。
	 * @returns {Promise<void>} 本轮完成。
	 */
	async function sweepExpired() {
		if (sweepRunning) return;
		sweepRunning = true;
		try {
			const ledger = readLedger();
			const now = Date.now();
			const entries = Object.values(ledger.entries);

			// 时钟倒退检测：当前时间比最老的请求时间还早 ⇒ 系统时间被往回调，整轮跳过。
			// ⚠️ 初值必须是 Infinity（用 now 会让 reduce 永远不触发）。
			let oldest = Infinity;
			for (const entry of entries) oldest = Math.min(oldest, Number(entry.requestedAt) || now);
			if (entries.length > 0 && now < oldest - 60_000) {
				log(`[session-mytrash] 时钟异常（now=${now} < 最早入站时间 ${oldest}），本轮清扫已跳过`);
				return;
			}

			const dueTrashed = entries.filter(
				(entry) => entry.state === "trashed" && entry.expireAt !== null && Number(entry.expireAt) <= now,
			);
			const dueGrace = entries.filter(
				(entry) => entry.state === "expiring" && Number(entry.purgeAfter) > 0 && Number(entry.purgeAfter) <= now,
			);
			const max = Math.max(1, Number(config.maxPurgePerSweep) || 20);
			const total = dueTrashed.length + dueGrace.length;
			if (total > max) {
				// 限流而不是全拒：真的有 100 条到期时分多轮删完，不会卡死；
				// 时钟前跳造成的「批量瞬间到期」也只会在第一轮删掉 max 条。
				log(`[session-mytrash] 本轮到期 ${total} 条，超过单轮上限 ${max}，只处理前 ${max} 条`);
			}

			const graceHours = Number(config.graceHours);
			// R-10：宽限期条目至少留一半额度，避免到期条目把反悔窗口的清理饿死。
			const graceQuota = Math.max(1, Math.floor(max / 2));
			const trashedQuota = Math.max(1, max - graceQuota);
			for (const entry of dueTrashed.slice(0, trashedQuota)) {
				try {
					if (graceHours > 0) await options.markExpiring(entry.sessionId);
					else await options.purge(entry.sessionId);
				} catch (error) {
					log(`[session-mytrash] 到期处理失败（${entry.sessionId}）：${messageOf(error)}`);
				}
			}
			for (const entry of dueGrace.slice(0, graceQuota)) {
				try {
					await options.purge(entry.sessionId);
				} catch (error) {
					log(`[session-mytrash] 宽限期清理失败（${entry.sessionId}）：${messageOf(error)}`);
				}
			}
		} finally {
			sweepRunning = false;
		}
	}

	/**
	 * 按当前配置重排两个定时器。
	 * @returns {void}
	 */
	function schedule() {
		if (pollTimer !== null) clearInterval(pollTimer);
		if (sweepTimer !== null) clearInterval(sweepTimer);
		const pollMs = Math.max(1, Number(config.pollIntervalSeconds) || 5) * 1000;
		const sweepMs = Math.max(1, Number(config.sweepIntervalMinutes) || 60) * 60 * 1000;
		pollTimer = setInterval(() => {
			if (enabled) void pollPending();
		}, pollMs);
		sweepTimer = setInterval(() => {
			if (enabled) void sweepExpired();
		}, sweepMs);
		if (typeof pollTimer.unref === "function") pollTimer.unref();
		if (typeof sweepTimer.unref === "function") sweepTimer.unref();
	}

	schedule();

	return {
		/**
		 * 停掉定时器。
		 * @returns {void}
		 */
		stop() {
			if (pollTimer !== null) clearInterval(pollTimer);
			if (sweepTimer !== null) clearInterval(sweepTimer);
			pollTimer = null;
			sweepTimer = null;
		},
		/**
		 * 用新配置重排定时器。
		 * @param {object} next - 新配置。
		 * @returns {void}
		 */
		reconfigure(next) {
			config = { ...config, ...(next ?? {}) };
			schedule();
		},
		/**
		 * 启用 / 禁用自动清扫（webServer 不可用时由 index.js 调 false）。
		 * @param {boolean} value - 是否启用。
		 * @returns {void}
		 */
		setEnabled(value) {
			enabled = value === true;
			if (!enabled) log("[session-mytrash] webServer 不可用，已禁用自动清扫（不会在后台静默删除）");
		},
		/**
		 * 当前是否启用。
		 * @returns {boolean} 启用为 true。
		 */
		isEnabled() {
			return enabled;
		},
		pollPending,
		sweepExpired,
	};
}
