/**
 * http-guard.js —— 路由门禁 · v2
 *
 * ## v1 的实证缺陷（外部评审 B-2）
 * 真机：`GET /list` 无 Origin → 200；`GET /empty` 无 Origin → 200 且真的执行清空。
 * 根因：① 判据 4「无 Origin ⇒ 放行」；② Host 头缺失时跳过 trustedAuthority；
 *       ③ 本机所有网卡地址都算可信；④ 写路由不校验 method（在 routes.js）。
 *
 * ## v2 门禁模型
 *   - 脚本 / 运维通道：带 `X-DSH-Session-Trash-Token`，值与
 *     `$DSH_HOME/session-mytrash.token`（或 DSH_SESSION_MYTRASH_TOKEN）一致。
 *   - 浏览器通道：**交给宿主自己的鉴权**（`connection.requestRejection()`）——
 *     即 Host 栅栏 + 浏览器会话 cookie / operator 凭据，与宿主 `/api` 同级。
 *   - 两条通道都要求 Host 可信、`Sec-Fetch-Site` 非 cross-site。
 *   - `DSH_SESSION_MYTRASH_STRICT_HOSTS=1` 时不再自动信任本机网卡地址，
 *     只认 loopback + 白名单（推荐配合宿主 --trusted-host 使用）。
 *
 * ## v2.1 复核修订（2026-11-12 独立复核 R-01）
 *   v2 初稿把「Origin 同源」当成浏览器身份凭据 —— **错**：Origin 是客户端可自填的
 *   请求头，局域网任意客户端伪造 `Origin: http://<host>` 即可触发清空 / 真删，
 *   与外部评审 B-2 同类。宿主自己的 `/api` 还叠了一层「已认证对端」
 *   （会话 cookie / operator 凭据），裸 webServer 路由默认绕过它。
 *   ⇒ 现在的判定顺序：**token → 宿主鉴权 → （宿主无连接服务时）Origin 兜底**。
 *
 * ## 归属
 * 判据基础改编自 **better-dsh-session-deletetool**（MIT License）
 * Copyright (c) 2026 陆知辰 (Lzcdebear)
 * 上游仓库：https://github.com/Lzcdebear/better-dsh-session-deletetool
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { networkInterfaces } from "node:os";
import { timingSafeEqual } from "node:crypto";
import { readToken } from "./ledger.js";

/** 脚本通道的请求头名。 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export const TOKEN_HEADER = "x-dsh-session-mytrash-token";

/** 本机接口地址缓存。 */
let localAddressCache = null;

/**
 * 本机所有网络接口的地址（小写）。
 * @returns {Set<string>} 地址集合。
 */
export function localAddresses() {
	if (localAddressCache === null) {
		const set = new Set();
		for (const list of Object.values(networkInterfaces())) {
			for (const entry of list ?? []) {
				if (entry?.address) set.add(String(entry.address).toLowerCase());
			}
		}
		localAddressCache = set;
	}
	return localAddressCache;
}

/**
 * 取 authority 里的主机名部分（去掉端口，IPv6 去掉方括号）。
 * @param {string} host - authority。
 * @returns {string|undefined} 主机名。
 */
export function authorityName(host) {
	const lower = String(host ?? "").trim().toLowerCase();
	if (lower === "") return undefined;
	if (lower.startsWith("[")) {
		const end = lower.indexOf("]");
		return end === -1 ? undefined : lower.slice(1, end);
	}
	return lower.split(":")[0];
}

/**
 * 这个 authority 是不是回环。
 * @param {string} host - authority。
 * @returns {boolean} 是回环为 true。
 */
export function loopbackAuthority(host) {
	const lower = String(host ?? "").toLowerCase();
	const name = lower.startsWith("[")
		? lower.slice(0, lower.indexOf("]") + 1)
		: lower.split(":")[0];
	return name === "127.0.0.1" || name === "localhost" || name === "[::1]" || name === "::1";
}

/**
 * 运维额外信任的 authority 列表（逗号分隔，不支持通配）。
 * @returns {string[]} 主机名列表。
 */
export function trustedHostList() {
	const raw = process.env.DSH_SESSION_MYTRASH_TRUSTED_HOSTS ?? "";
	return raw
		.split(",")
		.map((entry) => authorityName(entry))
		.filter((entry) => typeof entry === "string" && entry !== "");
}

/**
 * 这个 Host 是不是本 Harness 回答的 authority。
 * @param {string} host - 请求的 Host 头。
 * @returns {boolean} 可信为 true。
 */
export function trustedAuthority(host) {
	if (loopbackAuthority(host)) return true;
	const name = authorityName(host);
	if (name === undefined || name === "") return false;
	if (trustedHostList().includes(name)) return true;
	if (process.env.DSH_SESSION_MYTRASH_STRICT_HOSTS === "1") return false;
	return localAddresses().has(name);
}

/**
 * 常量时间比较两个字符串。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {boolean} 相等为 true。
 */
function safeEqual(left, right) {
	const a = Buffer.from(String(left), "utf8");
	const b = Buffer.from(String(right), "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/**
 * 脚本通道的 token 是否匹配。
 * 未配置 token（环境变量和文件都没有）时**一律不放行**，避免「默认无鉴权」。
 * @param {object} request - Node 的 IncomingMessage。
 * @returns {boolean} 匹配为 true。
 */
export function tokenMatches(request) {
	const expected = readToken();
	if (expected === "") return false;
	const got = request?.headers?.[TOKEN_HEADER];
	if (typeof got !== "string" || got === "") return false;
	return safeEqual(got.trim(), expected);
}

/**
 * 取宿主自己的连接/鉴权服务（`dsh-client-connection` 注册为 `"connection"`）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @returns {object|undefined} 服务实例；取不到返回 undefined。
 */
function connectionOf(ctx) {
	if (ctx === null || typeof ctx !== "object") return undefined;
	try {
		const viaGet = typeof ctx.get === "function" ? ctx.get("connection", false) : undefined;
		if (viaGet !== undefined && viaGet !== null) return viaGet;
	} catch { /* 继续走属性取值 */ }
	try {
		const viaProperty = Reflect.get(ctx, "connection");
		if (viaProperty !== undefined && viaProperty !== null) return viaProperty;
	} catch { /* 没有这个服务 */ }
	return undefined;
}

/**
 * 解包 cordis 的 traceable 代理，拿回服务原始实例。
 *
 * ⚠️ DSH 0.3.0（cordis 新版）里 `ctx.get("connection")` 返回的是
 * createTraceable 代理：在代理上调 `admit()` 时，方法内部的
 * `this.authentication` 会被 associate 分支重定向成**调用方 fiber** 的
 * 服务查找（`connection.authentication`），而本插件 fiber 没有 inject 它
 * ⇒ 抛 `cannot get property "connection.authentication" without inject`
 * ⇒ guard 一律 403（host-check-failed），面板全灭。
 * `Symbol.for("cordis.original")` 是 cordis 的全局符号，代理的 get 陷阱
 * 会把它映射回原始服务实例；直接在原始实例上调用则 `this` 就是服务本身，
 * 走构造时捕获的字段，不再经过调用方 fiber 的解析。
 * @param {unknown} value - 可能是代理的值。
 * @returns {unknown} 原始值（不是代理时原样返回）。
 */
function rawOf(value) {
	if (value === null || typeof value !== "object") return value;
	try {
		const raw = value[Symbol.for("cordis.original")];
		if (raw !== undefined && raw !== null) return raw;
	} catch { /* 不是 traceable 代理 */ }
	return value;
}

/**
 * 问宿主自己：这个请求算不算已认证的对端？
 *
 * 宿主的 `/api` 栅栏是两层：① `isTrustedApiRequest`（Host / trusted-host / sec-fetch-site）；
 * ② `admit()` 还要**已认证的对端**（浏览器会话 cookie 或已发布的 operator 凭据）。
 * 裸 webServer 路由默认绕过第 ② 层 ⇒ 这里显式把它借过来，否则局域网客户端
 * 只要伪造一个 `Origin` 头就能冒充浏览器（外部评审 B-2 的原形）。
 *
 * ⚠️ 0.3.0 适配：connection 一律先 `rawOf` 解包再调方法（见 rawOf 注释）。
 * `requestRejection` 在 0.2.2-rc.2 已被移除，旧版 DSH 上仍兼容。
 * @param {object} request - Node 的 IncomingMessage。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @returns {{status: number|null, reason: string}} status=null 表示「宿主没有这个服务，判不了」
 */
export function hostRejection(request, ctx) {
	const connection = rawOf(connectionOf(ctx));
	if (connection === undefined) return { status: null, reason: "no-connection-service" };
	try {
		if (typeof connection.requestRejection === "function") {
			const rejection = connection.requestRejection(request);
			if (rejection !== undefined && rejection !== null) {
				return { status: Number(rejection) === 401 ? 401 : 403, reason: "host-unauthenticated" };
			}
			return { status: null, reason: "host-admitted" };
		}
		if (typeof connection.admit === "function") {
			const admission = connection.admit(request);
			if (admission !== null && typeof admission === "object" && "rejection" in admission) {
				return { status: Number(admission.rejection) === 401 ? 401 : 403, reason: "host-unauthenticated" };
			}
			return { status: null, reason: "host-admitted" };
		}
	} catch (error) {
		try {
			appendFileSync(join(process.env.DSH_HOME ?? ".", "state", "dsh-session-mytrash", "guard-errors.log"),
				`[${new Date().toISOString()}] hostRejection threw: ${error?.constructor?.name}: ${error?.message}\n${error?.stack?.split("\n").slice(1, 8).join("\n")}\n---\n`);
		} catch { /* 日志失败不影响 */ }
		return { status: 403, reason: "host-check-failed" };
	}
	return { status: null, reason: "no-connection-service" };
}

/**
 * 判定一个请求能不能碰这台机器上的回收站 API。
 *
 * 通道顺序：
 *  1. **脚本通道**：带正确 token ⇒ 放行（`$DSH_HOME/session-mytrash.token`）。
 *  2. **浏览器通道**：交宿主自己的鉴权（cookie / operator 凭据 + Host 栅栏）⇒ 放行。
 *  3. 宿主没有连接服务时（纯 headless / 测试）⇒ 退回「Origin 同源」旧判据。
 *
 * ⚠️ 不再把「Origin 头同源」当成身份凭据：Origin 是客户端可自填的请求头。
 * @param {object} request - Node 的 IncomingMessage。
 * @param {object} [ctx] - 宿主 Cordis 上下文（有它才能借宿主的鉴权）。
 * @returns {{ok: boolean, status: number, reason: string}} 判定结果。
 */
export function authorize(request, ctx) {
	const host = request?.headers?.host;
	// v1 在 host 缺失时跳过 trustedAuthority 检查 ⇒ 无 Host 请求直接放行。
	if (typeof host !== "string" || host.trim() === "") {
		return { ok: false, status: 403, reason: "missing-host" };
	}
	if (!trustedAuthority(host)) return { ok: false, status: 403, reason: "untrusted-host" };
	if (request?.headers?.["sec-fetch-site"] === "cross-site") {
		return { ok: false, status: 403, reason: "cross-site" };
	}

	// ① 脚本通道：token 优先。
	if (tokenMatches(request)) return { ok: true, status: 200, reason: "token" };

	// ② 浏览器通道：宿主自己的鉴权（含会话 cookie）。
	const hostVerdict = hostRejection(request, ctx);
	// 宿主**已经认证通过** ⇒ 直接放行。
	//
	// ⚠️ 不能把「宿主放行」和「宿主没有连接服务」混为一谈（两者 status 都是 null）：
	//  Desktop 主进程转发页面请求时会**删掉 Origin 头**并换上桌面私有 cookie。
	//  此时 connection.admit() 已经认证通过（host-admitted），但若继续掉进 ③ 的
	//  Origin 同源兜底，请求没有 Origin ⇒ 403 `no-credentials`。
	//  表现：面板能打开，但所有操作（移入/还原/删除/改保留期）一律「操作失败」；
	//  而脚本 token 通道正常（它在前面的 ① 就返回了），浏览器同源请求因为带 Origin
	//  也能走通 ③ ⇒ 这个分支以前从来没被命中过。
	if (hostVerdict.reason === "host-admitted") {
		return { ok: true, status: 200, reason: "host-admitted" };
	}
	if (hostVerdict.status !== null) {
		return hostVerdict.status === 401
			? { ok: false, status: 401, reason: "unauthenticated" }
			: { ok: false, status: 403, reason: hostVerdict.reason };
	}

	// ③ 宿主没有连接服务 ⇒ 退回 Origin 同源判据（无 UI 环境，无实际风险面）。
	const origin = request?.headers?.origin;
	if (typeof origin === "string" && origin.trim() !== "") {
		try {
			return new URL(origin).host === host
				? { ok: true, status: 200, reason: "same-origin" }
				: { ok: false, status: 403, reason: "untrusted-origin" };
		} catch {
			return { ok: false, status: 403, reason: "bad-origin" };
		}
	}
	return { ok: false, status: 403, reason: "no-credentials" };
}

/**
 * 这个请求是不是可信来源（兼容包装）。
 * @param {object} request - Node 的 IncomingMessage。
 * @param {object} [ctx] - 宿主 Cordis 上下文。
 * @returns {boolean} 可信为 true。
 */
export function sameOrigin(request, ctx) {
	return authorize(request, ctx).ok;
}
