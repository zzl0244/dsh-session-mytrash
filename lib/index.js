/**
 * index.js —— 宿主半边入口 · v2
 *
 * ## 插件形态（不变）
 * `name = "session-mytrash"`，`inject = []`。
 * ⚠️ `webServer` **故意不在硬依赖里**：headless / test profile 没有它，
 * 写成硬依赖会让插件（乃至整个 profile 的加载链）永远 pending。
 * ⇒ 运行时多路取值 + 退避重试。
 *
 * ## v2 变更
 *  - sweeper 的 `archive` 回调改成 `completePending`（B-1 的核心修复）。
 *  - 新增 `markExpiring` 回调，支撑 24h 反悔窗口（D-12）。
 *  - **webServer 注册失败时 `sweeper.setEnabled(false)`**：没有 UI 就不在后台
 *    静默真删（S-11 / D-16.7）。重试成功再启用。
 *  - 启动时生成脚本通道 token（D-14）。
 *  - 探针目录改为 `join(dshHome(), ...)`，不再硬编码绝对路径。
 */

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	dshHome, readLedger, writeLedger, ledgerPath, ensureToken,
} from "./ledger.js";
import { buildRoutes } from "./routes.js";
import { startSweeper } from "./sweeper.js";
import {
	moveToTrash, completePending, markExpiring, purge, readConfig,
} from "./trash-ops.js";

/** 插件 id（必须与 cordis.patch.yml 里 insert 的 id 一致）。 */
export const name = "session-mytrash";

/** 宿主里要注入的服务。⚠️ webServer 不在硬依赖里。 */
export const inject = [];

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 启动探针：插件被 apply 时写一行（证明「插件真的挂上了」）。
 * @returns {void}
 */
function markLoaded() {
	try {
		const dir = join(dshHome(), "state", "dsh-session-mytrash");
		mkdirSync(dir, { recursive: true });
		appendFileSync(
			join(dir, "loaded.log"),
			`${new Date().toISOString()} pid=${process.pid} name=${name} version=2\n`,
		);
	} catch {
		// 探针失败不影响插件本身
	}
}

/**
 * 宿主插件入口。
 * @param {object} ctx - 插件上下文。
 * @param {object} [config] - 插件配置（patch 里的 config）。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
	markLoaded();
	const logger = ctx.logger ?? console;
	ensureToken();

	// 首次启动时把 patch 里的 config 落进台账（之后**以台账文件为准**）。
	const existing = readLedger();
	const fresh = !existsSync(ledgerPath());
	if (fresh) {
		writeLedger({ ...existing, config: { ...existing.config, ...(config ?? {}) } });
	}
	const initialConfig = { ...existing.config, ...(fresh ? (config ?? {}) : {}) };

	/**
	 * 多路取 webServer（可能是 ctx.get，可能是 ctx.webServer）。
	 * @returns {{value: object|null, via: string|null, failures: string[]}} 取值结果。
	 */
	const pickWebServer = () => {
		const failures = [];
		const tries = [
			["ctx.get(strict=false)", () => ctx.get?.("webServer", false)],
			["ctx.get(default)", () => ctx.get?.("webServer")],
			["ctx.webServer", () => ctx.webServer],
		];
		for (const [via, fn] of tries) {
			try {
				const value = fn();
				if (value) return { value, via, failures };
				failures.push(`${via}=null`);
			} catch (error) {
				failures.push(`${via}=${messageOf(error).slice(0, 60)}`);
			}
		}
		return { value: null, via: null, failures };
	};

	/** @type {object|null} 定时器句柄。 */
	let sweeper = null;
	let routesRegistered = false;
	let startupScanned = false;
	/** @type {Set<string>} 已经注册成功的路由路径。 */
	const registeredPaths = new Set();

	/**
	 * 启动补扫：只在路由注册成功（有 UI 可观测）时执行，避免无 UI 静默删。
	 * @returns {void}
	 */
	const runStartupScan = () => {
		if (startupScanned) return;
		startupScanned = true;
		void (async () => {
			try {
				await sweeper.pollPending();
				await sweeper.sweepExpired();
			} catch (error) {
				logger.warn?.(`[session-mytrash] 启动补扫失败：${messageOf(error)}`);
			}
		})();
	};

	const routeSpecs = buildRoutes(ctx, {
		onConfigChanged: (next) => {
			sweeper?.reconfigure(next);
		},
		refresh: async () => {
			await sweeper?.pollPending();
			await sweeper?.sweepExpired();
		},
	});

	/**
	 * 注册全部路由。
	 * ⚠️ R-06：`webServer.register` 对重复 (kind,path) **抛错**，所以重试时
	 * 必须跳过已经注册成功的路径，否则第二轮必然失败 ⇒ routesRegistered 永远
	 * false ⇒ 自动清扫永久禁用、启动补扫永不执行。
	 * @returns {boolean} 是否已注册。
	 */
	const registerRoutes = () => {
		const picked = pickWebServer();
		if (picked.value === null) return false;
		let ok = true;
		for (const spec of routeSpecs) {
			if (registeredPaths.has(spec.path)) continue;
			try {
				picked.value.register(spec);
				registeredPaths.add(spec.path);
			} catch (error) {
				ok = false;
				logger.warn?.(`[session-mytrash] 路由注册失败（${spec.path}）：${messageOf(error)}`);
			}
		}
		if (ok) {
			routesRegistered = true;
			sweeper?.setEnabled(true);
			runStartupScan();
		}
		return ok;
	};

	// 两个定时器 + 启动补扫。
	sweeper = startSweeper(ctx, {
		config: initialConfig,
		completePending: async (sessionId) => completePending(ctx, sessionId),
		markExpiring: async (sessionId) => markExpiring(ctx, sessionId),
		purge: async (sessionId) => purge(ctx, sessionId, { manual: false, scope: "subagents" }),
		log: (message) => logger.info?.(message),
		enabled: false, // 先禁用，等路由注册成功再启用（S-11）
	});

	if (!registerRoutes()) {
		let attempts = 0;
		const timer = setInterval(() => {
			attempts += 1;
			if (registerRoutes() || attempts >= 10) {
				clearInterval(timer);
				if (attempts >= 10 && !routesRegistered) {
					logger.warn?.(
						"[session-mytrash] webServer 一直不可用：路由未注册、面板不可用，自动清扫已禁用（不会在后台静默删除会话）",
					);
				}
			}
		}, 1500);
		if (typeof timer.unref === "function") timer.unref();
		ctx.on("dispose", () => clearInterval(timer));
	}

	// 启动补扫：只在路由注册成功（有 UI 可观测）时执行，避免无 UI 静默删。
	if (routesRegistered) runStartupScan();

	// 交接自动入站（单向事件；插件不在场时什么也不发生）。
	// 进程内去重：同一 (旧会话, 新会话, requestId) 只处理一次。
	const seenHandoffs = new Set();
	ctx.on("session-handoff-lite/handoff-completed", async (payload) => {
		try {
			const current = readConfig();
			if (current.autoTrashOnHandoff !== true) return;
			const callerSessionId = String(payload?.callerSessionId ?? "");
			const newSessionId = String(payload?.newSessionId ?? "");
			if (callerSessionId === "" || newSessionId === "" || callerSessionId === newSessionId) return;
			const key = `${callerSessionId}\u0000${newSessionId}\u0000${String(payload?.requestId ?? "")}`;
			if (seenHandoffs.has(key)) return;
			seenHandoffs.add(key);
			if (seenHandoffs.size > 1000) seenHandoffs.clear();
			// ⚠️ 永不 force：交接发生在旧会话自己这一回合内。
			// 延迟窗口（默认 60 分钟）由 moveToTrash 按配置写入 notBefore ⇒
			// 「交接后延迟 N 分钟再入站」在面板上可见、可取消。
			const delayMinutes = Number(current.handoffDelayMinutes ?? 0);
			await moveToTrash(ctx, {
				sessionId: callerSessionId,
				reason: "handoff",
				note: delayMinutes > 0
					? `交接投递成功后自动入站（延迟 ${delayMinutes} 分钟后）`
					: "交接投递成功后自动入站",
			});
		} catch (error) {
			logger.warn?.(`[session-mytrash] 交接自动入站失败：${messageOf(error)}`);
		}
	});

	ctx.on("dispose", () => {
		sweeper.stop();
	});
}

/** 供测试与外部读取台账位置。 */
export { ledgerPath };
