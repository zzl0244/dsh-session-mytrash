/**
 * activity.js —— 会话「忙不忙」的判定
 *
 * 真源：DSH 官方归档准入用的 waterfall 事件 `workspace/session-activity`。
 * `workspaceRegistry.archiveSession()` 内部也是问同一个事件来判断要不要抛
 * `WorkspaceActiveSessionError`。
 *
 * ⚠️ waterfall 返回的是**数组**，不是布尔：空数组是 truthy，
 * `if (activity)` 会恒真 ⇒ 必须 `Array.isArray(v) ? v : []` 再判 `length > 0`。
 *
 * 判不出来（服务缺失 / 抛错）时按「空闲」处理是危险的：v2 的整组忙检查
 * 会因此放行删除。故 v2 把异常单独暴露为 `activityError`，由调用方决定是否保守。
 */

/** 最近一次探针是否出错（供整组忙检查做保守判定）。 */
export class ActivityProbeError extends Error {}

/**
 * 问：这个会话还有什么在跑？
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object[]>} 活动族列表；空数组 = 空闲。
 * @throws {ActivityProbeError} 探针本身不可用或抛错。
 */
export async function sessionActivity(ctx, sessionId) {
	if (typeof ctx?.waterfall !== "function") {
		throw new ActivityProbeError("workspace/session-activity 探针不可用");
	}
	try {
		const value = await ctx.waterfall(
			"workspace/session-activity",
			{ sessionId },
			() => Promise.resolve([]),
		);
		return Array.isArray(value) ? value : [];
	} catch (error) {
		throw new ActivityProbeError(
			`workspace/session-activity 探针失败：${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * 这个会话是不是在忙。
 * 探针出错时**返回 true**（保守：宁可暂缓删除，也不误删正在跑的会话）。
 * @param {object} ctx - 宿主 Cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<boolean>} 忙为 true。
 */
export async function isSessionBusy(ctx, sessionId) {
	try {
		const activity = await sessionActivity(ctx, sessionId);
		return activity.length > 0;
	} catch {
		return true;
	}
}
