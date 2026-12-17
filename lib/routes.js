/**
 * routes.js —— HTTP 路由 · v2
 *
 * | 路径 | Method | 用途 |
 * |---|---|---|
 * | `/list` | GET | 条目 + nativeArchived 分区 + config |
 * | `/config` | GET / POST | 读 / 写配置（写触发定时器重排） |
 * | `/inspect` | GET | **只读**删除清单（两阶段协议第一阶段） |
 * | `/trash` | POST | 入站 |
 * | `/adopt` | POST | 原生归档会话转入回收站 |
 * | `/restore` | POST | 还原 |
 * | `/discard` | POST | orphaned 出口：只删台账 |
 * | `/cancel` | POST | 取消 pending 排队 |
 * | `/purge` | POST | 立即删除（可带 confirm 清单） |
 * | `/empty` | POST | 清空（覆盖全部状态） |
 * | `/refresh` | POST | 强制重扫 |
 * | `/retention` | POST | 改保留期（可选应用到已有条目） |
 *
 * v2 变更（外部评审 B-2 / B-4 / D-13）：
 *  - **每条路由显式声明 method**，写路由强制 POST，GET /empty 不再能触发清空。
 *  - 门禁交给 http-guard.authorize（token 脚本通道 / 宿主鉴权浏览器通道）。
 *  - 新增 /inspect /adopt /discard /cancel /retention。
 *  - 错误码按 code 映射，不再一律 400 / 200。
 *
 * ⚠️ 插件用 `webServer.register({kind:'exact'})` 直接挂路由 ⇒ 绕过宿主 `/api/*`
 * 的 Connection 信任模型，所以每条路由都必须过 guard。
 * ⚠️ v2.1 独立复核（R-01）：guard 必须把「宿主鉴权」也纳入判据，
 * 只看 Origin 等于让客户端自报身份（局域网可伪造）。
 */

import { authorize } from "./http-guard.js";
import {
	listTrash, moveToTrash, cancelPending, adopt, restore, discard,
	inspect, purge, emptyTrash, readConfig, writeConfig, setRetention, applyHandoffDelay,
} from "./trash-ops.js";

/** 路由前缀。 */
export const ROUTE_PREFIX = "/dsh-session-mytrash";

/** 请求体上限（字节）。 */
const MAX_BODY_BYTES = 65536;

/** JSON 响应头。 */
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"cache-control": "no-store",
};

/**
 * 读一个错误的文案。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 写一个 JSON 响应。
 * @param {object} response - Node 的 ServerResponse。
 * @param {number} status - HTTP 状态码。
 * @param {object} payload - 响应体。
 * @returns {void}
 */
function send(response, status, payload) {
	if (response.headersSent || response.writableEnded) return;
	const body = JSON.stringify(payload);
	response.writeHead(status, {
		...JSON_HEADERS,
		"content-length": Buffer.byteLength(body),
	});
	response.end(body);
}

/**
 * 读一个限长的 JSON 请求体。
 * @param {object} request - Node 的 IncomingMessage。
 * @returns {Promise<object>} 解析后的对象；坏 JSON 返回空对象。
 */
async function readJsonBody(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) throw new Error("请求体过大");
		chunks.push(buffer);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return {};
	try {
		const parsed = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * 读 query 参数（不依赖宿主提供的解析结果）。
 * @param {object} request - Node 的 IncomingMessage。
 * @param {string} key - 参数名。
 * @returns {string} 参数值；没有返回空串。
 */
function queryOf(request, key) {
	try {
		return new URL(String(request?.url ?? "/"), "http://localhost").searchParams.get(key) ?? "";
	} catch {
		return "";
	}
}

/**
 * 业务结果 → HTTP 状态码。
 * @param {object} result - 业务结果。
 * @returns {number} 状态码。
 */
function statusOf(result) {
	if (result?.ok === true) return 200;
	switch (result?.code) {
		case "busy":
		case "stale-inspect":
		case "orphaned":
			return 409;
		case "bad-request":
		case "bad-retention":
		case "not-archived":
		case "not-pending":
		case "not-trashed":
		case "grace-disabled":
		case "no-registry":
			return 400;
		default:
			return 400;
	}
}

/**
 * 生成全部路由的注册规格。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {object} [options] - 选项。
 * @param {(config: object) => void} [options.onConfigChanged] - 配置变更回调。
 * @param {() => Promise<void>} [options.refresh] - 强制重扫回调。
 * @returns {Array<{kind: string, path: string, handler: Function}>} 路由规格。
 */
export function buildRoutes(ctx, options = {}) {
	const onConfigChanged = typeof options.onConfigChanged === "function" ? options.onConfigChanged : () => {};
	const refresh = typeof options.refresh === "function" ? options.refresh : async () => {};

	/**
	 * 包一层门禁：先校验 method，再校验来源，最后执行 handler。
	 * @param {string|string[]} methods - 允许的 method。
	 * @param {Function} handler - 真正的处理器。
	 * @returns {Function} 包装后的处理器。
	 */
	const guard = (methods, handler) => async (request, response) => {
		const allowed = Array.isArray(methods) ? methods : [methods];
		const method = String(request?.method ?? "GET").toUpperCase();
		if (!allowed.includes(method)) {
			send(response, 405, { ok: false, error: "method-not-allowed", allowed });
			return;
		}
		// 门禁：token（脚本通道）或宿主鉴权（浏览器通道）；详见 http-guard.authorize。
		const verdict = authorize(request, ctx);
		if (!verdict.ok) {
			send(response, verdict.status, { ok: false, error: verdict.reason });
			return;
		}
		try {
			await handler(request, response, method);
		} catch (error) {
			const status = error?.code === "bad-request" || error?.code === "bad-retention" ? 400 : 500;
			send(response, status, { ok: false, error: messageOf(error) });
		}
	};

	/** @type {Array<{path: string, methods: string|string[], handler: Function}>} */
	const specs = [
		{
			// 浏览器同源 GET 不带 Origin ⇒ 会被 v2 门禁当成脚本通道而拒绝。
			// 故客户端统一用 POST（同源 POST 必带 Origin）；GET 留给带 token 的运维脚本。
			path: "/list", methods: ["GET", "POST"],
			handler: guard(["GET", "POST"], async (_request, response) => {
				send(response, 200, await listTrash(ctx));
			}),
		},
		{
			path: "/config", methods: ["GET", "POST"],
			handler: guard(["GET", "POST"], async (request, response, method) => {
				if (method === "GET") {
					send(response, 200, { ok: true, config: readConfig() });
					return;
				}
				const body = await readJsonBody(request);
				const config = await writeConfig(body);
				// 「交接后延迟入站」改了 ⇒ 顺手把**已排队的交接条目**按新延迟重算
				//（延迟窗口管的正是「这条交接什么时候可以被归档」）。
				if (body?.handoffDelayMinutes !== undefined) {
					await applyHandoffDelay(config.handoffDelayMinutes);
				}
				onConfigChanged(config);
				send(response, 200, { ok: true, config });
			}),
		},
		{
			path: "/inspect", methods: ["GET", "POST"],
			handler: guard(["GET", "POST"], async (request, response, method) => {
				let sessionId = queryOf(request, "sessionId");
				if (sessionId === "" && method === "POST") {
					const body = await readJsonBody(request);
					sessionId = String(body.sessionId ?? "");
				}
				const result = await inspect(ctx, sessionId);
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/trash", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await moveToTrash(ctx, {
					sessionId: body.sessionId,
					reason: body.reason,
					retentionDays: body.retentionDays,
					note: body.note,
				});
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/adopt", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await adopt(ctx, {
					sessionId: body.sessionId,
					retentionDays: body.retentionDays,
				});
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/restore", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await restore(ctx, body.sessionId);
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/discard", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await discard(ctx, body.sessionId);
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/cancel", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await cancelPending(ctx, body.sessionId);
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/purge", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await purge(ctx, body.sessionId, {
					manual: true,
					scope: typeof body.scope === "string" ? body.scope : undefined,
					confirm: Array.isArray(body.confirm) ? body.confirm : undefined,
				});
				send(response, statusOf(result), result);
			}),
		},
		{
			path: "/empty", methods: "POST",
			handler: guard("POST", async (_request, response) => {
				const result = await emptyTrash(ctx);
				send(response, 200, result);
			}),
		},
		{
			path: "/refresh", methods: "POST",
			handler: guard("POST", async (_request, response) => {
				await refresh();
				send(response, 200, await listTrash(ctx));
			}),
		},
		{
			path: "/retention", methods: "POST",
			handler: guard("POST", async (request, response) => {
				const body = await readJsonBody(request);
				const result = await setRetention(ctx, {
					retentionDays: body.retentionDays,
					applyToExisting: body.applyToExisting === true,
				});
				if (result.ok) onConfigChanged(result.config);
				send(response, statusOf(result), result);
			}),
		},
	];

	// ⚠️ DSH 0.2.2-rc.2 起 webServer 路由默认 `auth: "required"`：宿主先做
	// cookie/凭据准入，无凭据的脚本通道（本插件的 token）会在宿主层就被 401，
	// 根本到不了插件 guard。本插件自带门禁（token + 宿主 admit + Origin 兜底），
	// 故显式声明 anonymous：宿主只保留 Host/Origin 栅栏（connection 监听器活动时），
	// 凭据判定完全交给 guard。见升级指南 v0.2.2-rc.2/connection-page-peer。
	return specs.map((spec) => ({ kind: "exact", path: `${ROUTE_PREFIX}${spec.path}`, handler: spec.handler, auth: "anonymous" }));
}
