/**
 * client.js —— dsh-session-mytrash 的浏览器半边（M2 完整实现）· v2
 *
 * ## 设计依据（外部评审报告）
 *  - D-01：没有通用成功提示服务；`workspace.toast` 是 keyed slot、数据源是
 *    workspace 私有 store ⇒ 外部注入不渲染。改为 `shell.overlay` 自渲染 toast。
 *  - D-02：primitives 走同一个 `makeRequire` 的 seed，可以 require，但**无版本护栏**
 *    ⇒ 所有图标判空 + 自绘 SVG fallback。
 *  - D-03：`workspaces` 服务降级为可选 `ctx.get("workspaces", false)`。
 *  - D-05：**直接用官方 `sidebar.footer.action` 渲染可见按钮**（它收到 `wide`），
 *    不抄 deletetool 的隐藏占位 + DOM insertBefore + MutationObserver。
 *    若 `[data-windows-titlebar]` 折叠态把 footer 隐藏，用户仍可从会话 ⋯ 菜单的
 *    「打开回收站」进入面板（零额外 slot 依赖的兜底）。
 *  - D-15：locale NS = `session-mytrash`；文案内联字典（`locale/*.json` 只服务宿主）；
 *    弹层用自写 store 驱动开关，不用 `closeTopModal` / `useModalLayer`。
 *  - B-4：立即删除走「/inspect 列清单 → 用户确认 → /purge 带 confirm」两阶段。
 *
 * ⚠️ 客户端**所有请求统一 POST**，且必须带宿主会话 cookie（`credentials:"same-origin"`）。
 *    v2.1 复核修订（R-01）：门禁不再认「Origin 同源」当身份凭据，而是借宿主自己的
 *    鉴权（`connection.requestRejection()` ⇒ 会话 cookie / operator 凭据）。
 *    没有 cookie 的局域网客户端即使伪造 Origin 也会被拒（401/403）。
 */

window.__ModuleLoader__.load({
	id: "dsh-session-mytrash",
	factory(require) {
		const React = require("react");
		const h = React.createElement;
		const NS = "session-mytrash";
		const PREFIX = "/dsh-session-mytrash";
		const ICON_KEY = "dsh-session-mytrash.trash";
		const ICON_OPEN_KEY = "dsh-session-mytrash.open";

		// ── primitives：seed word 可解析，但导出名没有版本护栏 ⇒ 判空 + fallback ──
		let primitives = {};
		try {
			const loaded = require("@deepseek-ai/dsh-client-ui-primitives");
			if (loaded && typeof loaded === "object") primitives = loaded;
		} catch {
			primitives = {};
		}

		/**
		 * 按候选名取一个图标组件。
		 * @param {...string} names - 候选导出名。
		 * @returns {Function|null} React 组件。
		 */
		function pickIcon(...names) {
			for (const name of names) {
				const candidate = primitives[name];
				if (typeof candidate === "function" || typeof candidate === "object") return candidate;
			}
			return null;
		}

		/**
		 * 自绘 SVG 图标（零依赖 fallback）。
		 * @param {object} props - { size, path, viewBox }。
		 * @returns {object} React 元素。
		 */
		function SvgIcon(props) {
			const size = Number(props?.size) || 18;
			return h(
				"svg",
				{
					width: size, height: size, viewBox: props?.viewBox ?? "0 0 24 24",
					fill: "none", stroke: "currentColor", strokeWidth: 1.6,
					strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true",
				},
				...(props?.paths ?? []).map((d, index) => h("path", { key: index, d })),
			);
		}

		const TRASH_PATHS = [
			"M3 6h18",
			"M8 6V4h8v2",
			"M5 6l1 14h12l1-14",
			"M10 11v5",
			"M14 11v5",
		];
		const OPEN_PATHS = [
			"M4 7h16",
			"M6 7l1 13h10l1-13",
			"M9 11a3 3 0 0 1 6 0v4H9z",
		];

		/**
		 * 图标组件（命中 primitives 就用官方，否则自绘）。
		 * @param {object} props - 组件 props。
		 * @returns {object} React 元素。
		 */
		function TrashIconComponent(props) {
			const Icon = pickIcon("IconTrashOutlineRegular", "IconDeleteOutlineRegular", "IconTrashRegular");
			return Icon ? h(Icon, props) : h(SvgIcon, { ...props, paths: TRASH_PATHS });
		}

		/**
		 * 面板入口图标。
		 * @param {object} props - 组件 props。
		 * @returns {object} React 元素。
		 */
		function OpenIconComponent(props) {
			const Icon = pickIcon("IconInboxOutlineRegular", "IconArchiveOutlineRegular", "IconFolderOutlineRegular");
			return Icon ? h(Icon, props) : h(SvgIcon, { ...props, paths: OPEN_PATHS });
		}

		// ── 内联字典（locale/*.json 的 meta.* 只服务宿主插件列表）──
		const DICT = {
			zh: {
				"menu.trash": "移入回收站（到期自动删除）",
				"menu.adopt": "转入回收站（到期自动删除）",
				"menu.inTrash": "已在回收站",
				"menu.openPanel": "打开回收站",
				"panel.title": "回收站",
				"panel.subtitle": "这里的会话会按保留期永久删除；原生「已归档」视图不会删除它们。",
				"panel.refresh": "刷新",
				"panel.close": "关闭",
				"panel.empty": "回收站是空的",
				"panel.emptyTrash": "清空回收站",
				"panel.confirmEmpty": "确定清空？此操作会永久删除到期条目。",
				"panel.native": "仅在原生归档中的会话（不会自动删除）",
				"panel.adopt": "转入回收站",
				"panel.retention": "保留期（天）",
				"panel.permanent": "永久保留",
				"panel.applyExisting": "同时应用到已有条目",
				"panel.save": "保存",
				"panel.hint": "修改保留期默认只影响新入站的会话；已有条目仍按各自的到期时间。",
				"panel.handoffDelay": "交接后自动入站延迟（分钟）",
				"panel.handoffDelayHint": "交接完成后旧会话先等这段时间再进回收站；期间你随时可以回去继续聊，它不会被打断。",
				"panel.handoffDelaySaved": "延迟已更新",
				"row.restore": "还原",
				"row.purge": "立即删除",
				"row.cancel": "取消排队",
				"row.discard": "移除记录",
				"row.adopt": "重新入站",
				"row.days": "还剩 {n} 天",
				"row.hours": "还剩 {n} 小时",
				"row.waiting": "已排队 {n} 分钟",
				"row.delay": "延迟入站中，还有 {n} 分钟",
				"row.permanent": "永久保留",
				"row.expiring": "即将永久删除，可还原",
				"row.source": "来源：{s}",
				"state.pending": "等待会话空闲",
				"state.trashed": "在回收站",
				"state.expiring": "反悔窗口",
				"state.orphaned": "已被移出归档，需确认",
				"source.manual": "手动",
				"source.handoff": "交接",
				"source.adopt": "归档转入",
				"confirm.title": "确认永久删除",
				"confirm.hint": "以下会话将被永久删除，无法恢复。请核对清单：",
				"confirm.busy": "（仍在运行）",
				"confirm.derived": "由它 fork 出的独立对话（默认不自动删）",
				"confirm.ok": "确认删除",
				"confirm.cancel": "取消",
				"toast.ok": "操作成功",
				"toast.failed": "操作失败",
				"toast.restored": "已还原",
				"toast.discarded": "已移除记录",
				"toast.adopted": "已转入回收站",
				"toast.trashed": "已移入回收站",
				"toast.queued": "已排队，空闲后自动移入回收站",
				"panel.loading": "正在刷新…",
			},
			en: {
				"menu.trash": "Move to trash (auto-delete when expired)",
				"menu.adopt": "Move archived session to trash",
				"menu.inTrash": "Already in trash",
				"menu.openPanel": "Open trash",
				"panel.title": "Trash",
				"panel.subtitle": "Sessions here are permanently deleted after the retention period. The native Archived view never deletes them.",
				"panel.refresh": "Refresh",
				"panel.close": "Close",
				"panel.empty": "Trash is empty",
				"panel.emptyTrash": "Empty trash",
				"panel.confirmEmpty": "Empty the trash? Expired entries will be permanently deleted.",
				"panel.native": "Only in native archive (never auto-deleted)",
				"panel.adopt": "Move to trash",
				"panel.retention": "Retention (days)",
				"panel.permanent": "Keep forever",
				"panel.applyExisting": "Apply to existing entries too",
				"panel.save": "Save",
				"panel.hint": "Changing retention affects new entries only; existing entries keep their own expiry.",
				"panel.handoffDelay": "Handoff auto-trash delay (min)",
				"panel.handoffDelayHint": "After a handoff, the old session waits this long before entering the trash. You can go back and keep using it meanwhile — it is never interrupted.",
				"panel.handoffDelaySaved": "Delay updated",
				"row.restore": "Restore",
				"row.purge": "Delete now",
				"row.cancel": "Cancel queue",
				"row.discard": "Remove record",
				"row.adopt": "Re-add",
				"row.days": "{n} days left",
				"row.hours": "{n} hours left",
				"row.waiting": "Queued for {n} min",
				"row.delay": "Delayed — enters trash in {n} min",
				"row.permanent": "Kept forever",
				"row.expiring": "About to be deleted — restore to cancel",
				"row.source": "Source: {s}",
				"state.pending": "Waiting for idle",
				"state.trashed": "In trash",
				"state.expiring": "Grace period",
				"state.orphaned": "Removed from archive, needs confirmation",
				"source.manual": "Manual",
				"source.handoff": "Handoff",
				"source.adopt": "From archive",
				"confirm.title": "Confirm permanent deletion",
				"confirm.hint": "These sessions will be permanently deleted. Review the list:",
				"confirm.busy": "(still running)",
				"confirm.derived": "Independent conversations forked from it (never auto-deleted)",
				"confirm.ok": "Delete",
				"confirm.cancel": "Cancel",
				"toast.ok": "Done",
				"toast.failed": "Action failed",
				"toast.restored": "Restored",
				"toast.discarded": "Record removed",
				"toast.adopted": "Moved to trash",
				"toast.trashed": "Moved to trash",
				"toast.queued": "Queued — it will move to trash when idle",
				"panel.loading": "Refreshing…",
			},
		};

		// ── 极简 store（不依赖 @deepseek-ai/dsh-client-store）──
		/**
		 * 造一个可订阅的极小 store。
		 * @param {unknown} initial - 初始值。
		 * @returns {{get: () => unknown, set: (v: unknown) => void, subscribe: (fn: Function) => () => void}} store。
		 */
		function createMiniStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				get: () => value,
				set(next) {
					value = next;
					for (const fn of listeners) {
						try { fn(value); } catch { /* 单个订阅者出错不影响其余 */ }
					}
				},
				subscribe(fn) {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
			};
		}

		const panelStore = createMiniStore({ open: false, confirm: null, confirmEmpty: false });
		const listStore = createMiniStore({ entries: [], nativeArchived: [], config: {}, loading: false });
		const toastStore = createMiniStore(null);

		/**
		 * 订阅 store 的 hook。
		 * @param {object} store - mini store。
		 * @returns {unknown} 当前值。
		 */
		function useMiniStore(store) {
			const [value, setValue] = React.useState(() => store.get());
			React.useEffect(() => store.subscribe(setValue), [store]);
			return value;
		}

		// ── API（统一 POST；同源 POST 必带 Origin，过 v2 门禁）──
		/**
		 * 调插件路由。
		 * @param {string} suffix - 路由后缀。
		 * @param {object} [body] - 请求体（POST）。
		 * @returns {Promise<object>} 响应数据。
		 */
		async function api(suffix, body = {}) {
			const response = await fetch(`${PREFIX}${suffix}`, {
				method: "POST",
				credentials: "same-origin",
				cache: "no-store",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			let data;
			try { data = await response.json(); } catch { data = { ok: false, error: "bad-json" }; }
			if (!response.ok || data.ok === false) {
				const error = new Error(data.error || data.message || `HTTP ${response.status}`);
				error.status = response.status;
				error.data = data;
				throw error;
			}
			return data;
		}

		/**
		 * 显示一条瞬时提示。
		 * @param {string} text - 文案。
		 * @param {"success"|"error"} [tone] - 语气。
		 * @returns {void}
		 */
		function showToast(text, tone = "success") {
			toastStore.set({ text, tone, seq: Date.now() });
		}

		/**
		 * 刷新列表。
		 * @returns {Promise<void>} 完成。
		 */
		async function refresh() {
			listStore.set({ ...listStore.get(), loading: true });
			try {
				const data = await api("/list", {});
				listStore.set({
					entries: data.entries ?? [],
					nativeArchived: data.nativeArchived ?? [],
					config: data.config ?? {},
					loading: false,
				});
			} catch (error) {
				listStore.set({ ...listStore.get(), loading: false });
				showToast(`${error.message}`, "error");
			}
		}

		/**
		 * 打开面板。
		 * @returns {void}
		 */
		function openPanel() {
			panelStore.set({ ...panelStore.get(), open: true, confirm: null, confirmEmpty: false });
			void refresh();
		}

		/**
		 * 执行一个动作并在成功后刷新 + 提示。
		 * @param {string} suffix - 路由。
		 * @param {object} body - 请求体。
		 * @param {string|((data: object) => string)} [successText] - 成功文案（可以是函数，按返回值挑）。
		 * @returns {Promise<object|null>} 结果。
		 */
		async function act(suffix, body, successText) {
			try {
				const data = await api(suffix, body);
				const text = typeof successText === "function" ? successText(data) : successText;
				// ⚠️ 服务端的 message 是中文，英文界面不能直接用 —— 只用本插件的 locale 文案。
				showToast(text || t("toast.ok"), "success");
				await refresh();
				return data;
			} catch (error) {
				showToast(`${t("toast.failed")}: ${error.message}`, "error");
				return null;
			}
		}

		// ── 样式（只在 apply 时注入一次，HMR 靠 id 去重）──
		const STYLE_ID = "dsh-session-mytrash-styles";
		const CSS = [
			".dst-mask{position:fixed;inset:0;z-index:1200;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center;padding:24px}",
			".dst-panel{width:min(760px,100%);max-height:82vh;display:flex;flex-direction:column;overflow:hidden;border-radius:12px;background:var(--dsw-alias-bg-l1,#fff);color:var(--dsw-alias-label-primary,#1a202c);box-shadow:0 18px 48px rgba(0,0,0,.22);font-size:14px}",
			".dst-head{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l3,#e2e8f0)}",
			".dst-title{font-size:17px;font-weight:600;margin:0}",
			".dst-sub{margin:6px 0 0;color:var(--dsw-alias-label-secondary,#64748b);font-size:12px;line-height:1.5}",
			".dst-body{overflow:auto;padding:14px 20px;flex:1}",
			".dst-section{margin:0 0 10px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#94a3b8)}",
			".dst-config{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px;border-radius:8px;background:var(--dsw-alias-bg-l2,#f7fafc);margin-bottom:16px}",
			".dst-config input[type=number]{width:84px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l3,#cbd5e0);border-radius:6px;background:var(--dsw-alias-bg-l1,#fff);color:inherit}",
			".dst-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#94a3b8);flex-basis:100%;line-height:1.5}",
			".dst-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l4,#edf2f7)}",
			".dst-row-main{min-width:0;flex:1}",
			".dst-row-title{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dst-row-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#64748b);margin-top:3px;display:flex;flex-wrap:wrap;gap:8px}",
			".dst-badge{display:inline-block;padding:1px 6px;border-radius:4px;background:var(--dsw-alias-bg-l3,#edf2f7);font-size:11px}",
			".dst-badge.warn{background:var(--dsw-alias-state-warning-bg,#fef3c7);color:var(--dsw-alias-state-warning-primary,#92400e)}",
			".dst-danger{color:var(--dsw-alias-state-error-primary,#c53030)}",
			".dst-foot{display:flex;align-items:center;gap:8px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l3,#e2e8f0)}",
			".dst-btn{padding:6px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,#cbd5e0);background:var(--dsw-alias-bg-l1,#fff);color:inherit;cursor:pointer;font-size:13px}",
			".dst-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#edf2f7)}",
			".dst-btn.primary{background:var(--dsw-alias-state-business-primary,#2c5282);border-color:transparent;color:#fff}",
			".dst-btn.small{padding:3px 8px;font-size:12px}",
			".dst-empty{padding:28px;text-align:center;color:var(--dsw-alias-label-tertiary,#94a3b8)}",
			".dst-entry{width:100%;display:flex;align-items:center;gap:8px;padding:8px 10px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font:inherit;text-align:left}",
			".dst-entry:hover{background:var(--dsw-alias-interactive-bg-hover,#edf2f7)}",
			".dst-toast{position:fixed;right:20px;bottom:20px;z-index:1400;max-width:380px;padding:10px 14px;border-radius:8px;background:var(--dsw-alias-bg-l1,#fff);color:var(--dsw-alias-label-primary,#1a202c);box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:13px;border-left:3px solid var(--dsw-alias-state-business-primary,#2c5282)}",
			".dst-toast.error{border-left-color:var(--dsw-alias-state-error-primary,#c53030)}",
			".dst-list-clean{list-style:none;margin:0;padding:0}",
			".dst-list-clean li{padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l4,#edf2f7);font-size:13px}",
		].join("\n");

		/**
		 * 注入样式。
		 * @returns {void}
		 */
		function injectStyles() {
			if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
			const element = document.createElement("style");
			element.id = STYLE_ID;
			element.textContent = CSS;
			document.head.appendChild(element);
		}

		/**
		 * 格式化剩余时间。
		 * @param {object} entry - 条目。
		 * @param {Function} t - 翻译函数。
		 * @returns {string} 文案。
		 */
		function remainingText(entry, t) {
			if (entry.state === "pending") {
				// 交接来源有延迟窗口 ⇒ 先显示倒计时，别让用户以为「卡住了」。
				const delayMs = Number(entry.delayRemainingMs) || 0;
				if (delayMs > 0) {
					const minutes = Math.max(1, Math.ceil(delayMs / 60_000));
					return t("row.delay").replace("{n}", String(minutes));
				}
				const minutes = Math.max(0, Math.floor((Number(entry.waitingMs) || 0) / 60_000));
				return t("row.waiting").replace("{n}", String(minutes));
			}
			if (entry.state === "expiring") return t("row.expiring");
			if (entry.permanent || entry.expireAt === null) return t("row.permanent");
			const ms = Number(entry.remainingMs) || 0;
			if (ms <= 0) return t("row.expiring");
			const hours = Math.ceil(ms / 3600_000);
			if (hours < 48) return t("row.hours").replace("{n}", String(hours));
			return t("row.days").replace("{n}", String(Math.ceil(hours / 24)));
		}

		// ── Toast（自渲染，D-01）──
		/**
		 * 瞬时提示层。
		 * @returns {object|null} React 元素。
		 */
		function ToastLayer() {
			const toast = useMiniStore(toastStore);
			React.useEffect(() => {
				if (toast === null) return undefined;
				const seq = toast.seq;
				const timer = setTimeout(() => {
					const current = toastStore.get();
					if (current?.seq === seq) toastStore.set(null);
				}, 3500);
				return () => clearTimeout(timer);
			}, [toast]);
			if (toast === null) return null;
			return h("div", { className: `dst-toast${toast.tone === "error" ? " error" : ""}`, role: "status" }, toast.text);
		}

		// ── 删除确认（两阶段协议，B-4）──
		/**
		 * 删除确认弹层。
		 * @param {object} props - { confirm, t, onClose }。
		 * @returns {object|null} React 元素。
		 */
		function PurgeConfirm(props) {
			const { confirm, t, onClose } = props;
			const [busy, setBusy] = React.useState(false);
			if (!confirm) return null;
			const info = confirm.info;
			/**
			 * 确认删除。
			 * @returns {Promise<void>} 完成。
			 */
			async function confirmDelete() {
				setBusy(true);
				const result = await act("/purge", {
					sessionId: confirm.id,
					scope: "all",
					confirm: (info.targets ?? []).map((row) => row.id),
				});
				setBusy(false);
				onClose();
				if (result === null) return;
			}
			return h(
				"div",
				{ className: "dst-mask", onMouseDown: onClose },
				h(
					"div",
					{ className: "dst-panel", style: { maxWidth: 520 }, onMouseDown: (event) => event.stopPropagation() },
					h("div", { className: "dst-head" }, h("h3", { className: "dst-title" }, t("confirm.title"))),
					h(
						"div",
						{ className: "dst-body" },
						h("p", { className: "dst-hint", style: { marginBottom: 10 } }, t("confirm.hint")),
						h(
							"ul",
							{ className: "dst-list-clean" },
							(info.targets ?? []).map((row) =>
								h("li", { key: row.id },
									row.title || row.id,
									row.kind && row.kind !== "self" ? ` · ${row.kind}` : "",
									row.busy ? ` ${t("confirm.busy")}` : "",
									" · ",
									h("code", null, row.id),
								),
							),
						),
						(info.derived ?? []).length > 0
							? h("p", { className: "dst-hint", style: { marginTop: 10 } },
								`${t("confirm.derived")}：${info.derived.join(", ")}`)
							: null,
						(info.warnings ?? []).length > 0
							? h("p", { className: "dst-hint dst-danger" }, info.warnings.join("；"))
							: null,
					),
					h(
						"div",
						{ className: "dst-foot" },
						h("button", { className: "dst-btn", onClick: onClose }, t("confirm.cancel")),
						h("button", {
							className: "dst-btn primary dst-danger", disabled: busy, onClick: () => void confirmDelete(),
						}, t("confirm.ok")),
					),
				),
			);
		}

		// ── 主面板 ──
		/**
		 * 回收站面板。
		 * @param {object} props - { t }。
		 * @returns {object|null} React 元素。
		 */
		function TrashPanel(props) {
			const t = props.t;
			const panel = useMiniStore(panelStore);
			const data = useMiniStore(listStore);
			const [retention, setRetention] = React.useState(null);
			const [applyExisting, setApplyExisting] = React.useState(false);
			const [handoffDelay, setHandoffDelay] = React.useState(null);

			React.useEffect(() => {
				if (!panel.open) return undefined;
				void refresh();
				const timer = setInterval(() => { void refresh(); }, 8000);
				return () => clearInterval(timer);
			}, [panel.open]);

			React.useEffect(() => {
				const value = data.config?.retentionDays;
				setRetention(value === null || value === undefined ? "" : String(value));
			}, [data.config?.retentionDays]);

			React.useEffect(() => {
				const value = data.config?.handoffDelayMinutes;
				setHandoffDelay(value === null || value === undefined ? "" : String(value));
			}, [data.config?.handoffDelayMinutes]);

			if (!panel.open) return null;

			/**
			 * 关闭面板。
			 * @returns {void}
			 */
			function close() {
				panelStore.set({ open: false, confirm: null, confirmEmpty: false });
			}

			/**
			 * 保存保留期。
			 * @returns {Promise<void>} 完成。
			 */
			async function saveRetention() {
				const value = retention === "" || retention === null ? null : Number(retention);
				const result = await act("/retention", { retentionDays: value, applyToExisting });
				if (result !== null) setApplyExisting(false);
			}

			/**
			 * 保存「交接后延迟入站」的分钟数。
			 * @returns {Promise<void>} 完成。
			 */
			async function saveHandoffDelay() {
				const value = handoffDelay === "" || handoffDelay === null ? 0 : Number(handoffDelay);
				if (!Number.isFinite(value) || value < 0) return;
				await act("/config", { handoffDelayMinutes: Math.floor(value) }, t("panel.handoffDelaySaved"));
			}

			/**
			 * 打开删除清单。
			 * @param {string} id - 会话 id。
			 * @returns {Promise<void>} 完成。
			 */
			async function askPurge(id) {
				try {
					const info = await api("/inspect", { sessionId: id });
					panelStore.set({ ...panelStore.get(), confirm: { id, info } });
				} catch (error) {
					showToast(`${t("toast.failed")}: ${error.message}`, "error");
				}
			}

			/**
			 * 渲染一行的操作按钮。
			 * @param {object} entry - 条目。
			 * @returns {object} React 元素。
			 */
			function rowActions(entry) {
				const buttons = [];
				if (entry.state === "pending") {
					buttons.push(h("button", {
						key: "cancel", className: "dst-btn small",
						onClick: () => void act("/cancel", { sessionId: entry.sessionId }, "已取消排队"),
					}, t("row.cancel")));
				} else if (entry.state === "orphaned") {
					buttons.push(h("button", {
						key: "adopt", className: "dst-btn small",
						onClick: () => void act("/adopt", { sessionId: entry.sessionId }, "已重新入站"),
					}, t("row.adopt")));
					buttons.push(h("button", {
						key: "discard", className: "dst-btn small",
						onClick: () => void act("/discard", { sessionId: entry.sessionId }, t("toast.discarded")),
					}, t("row.discard")));
				} else {
					buttons.push(h("button", {
						key: "restore", className: "dst-btn small",
						onClick: () => void act("/restore", { sessionId: entry.sessionId }, t("toast.restored")),
					}, t("row.restore")));
					buttons.push(h("button", {
						key: "purge", className: "dst-btn small dst-danger",
						onClick: () => void askPurge(entry.sessionId),
					}, t("row.purge")));
				}
				return h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } }, ...buttons);
			}

			const rows = (data.entries ?? []).map((entry) =>
				h(
					"div",
					{ className: "dst-row", key: entry.sessionId },
					h(
						"div",
						{ className: "dst-row-main" },
						h("div", { className: "dst-row-title" }, entry.title || entry.sessionId),
						h(
							"div",
							{ className: "dst-row-meta" },
							h("span", { className: `dst-badge${entry.state === "orphaned" || entry.state === "expiring" ? " warn" : ""}` },
								t(`state.${entry.state}`) || entry.state),
							h("span", null, remainingText(entry, t)),
							h("span", null, t("row.source").replace("{s}", t(`source.${entry.reason}`) || entry.reason)),
							entry.cwd ? h("span", null, entry.cwd) : null,
							entry.note ? h("span", null, entry.note) : null,
						),
					),
					rowActions(entry),
				),
			);

			const nativeRows = (data.nativeArchived ?? []).map((row) =>
				h(
					"div",
					{ className: "dst-row", key: `native-${row.sessionId}` },
					h("div", { className: "dst-row-main" }, h("div", { className: "dst-row-title" }, row.title || row.sessionId)),
					h("button", {
						className: "dst-btn small",
						onClick: () => void act("/adopt", { sessionId: row.sessionId }, t("toast.adopted")),
					}, t("panel.adopt")),
				),
			);

			return h(
				"div",
				{ className: "dst-mask", onMouseDown: close },
				h(
					"div",
					{ className: "dst-panel", onMouseDown: (event) => event.stopPropagation() },
					h(
						"div",
						{ className: "dst-head" },
						h(
							"div",
							{ style: { flex: 1 } },
							h("h3", { className: "dst-title" }, t("panel.title")),
							h("p", { className: "dst-sub" }, t("panel.subtitle")),
						),
						h("button", { className: "dst-btn small", onClick: () => void refresh() }, t("panel.refresh")),
						h("button", { className: "dst-btn small", onClick: close }, t("panel.close")),
					),
					h(
						"div",
						{ className: "dst-body" },
						h(
							"div",
							{ className: "dst-config" },
							h("span", { className: "dst-section", style: { margin: 0 } }, t("panel.retention")),
							h("input", {
								type: "number", min: 1, step: 1, value: retention ?? "",
								placeholder: t("panel.permanent"),
								onChange: (event) => setRetention(event.target.value),
							}),
							...[1, 7, 14, 30, 90].map((days) =>
								h("button", {
									key: days, className: "dst-btn small",
									onClick: () => setRetention(String(days)),
								}, String(days))),
							h("button", { className: "dst-btn small", onClick: () => setRetention("") }, t("panel.permanent")),
							h("label", { style: { display: "flex", alignItems: "center", gap: 4, fontSize: 12 } },
								h("input", {
									type: "checkbox", checked: applyExisting,
									onChange: (event) => setApplyExisting(event.target.checked),
								}),
								t("panel.applyExisting"),
							),
							h("button", { className: "dst-btn primary small", onClick: () => void saveRetention() }, t("panel.save")),
							h("span", { className: "dst-hint" }, t("panel.hint")),
							// ── 交接后自动入站延迟（与保留期同一页） ──
							h("span", { className: "dst-section", style: { margin: "10px 0 0" } }, t("panel.handoffDelay")),
							h("input", {
								type: "number", min: 0, step: 5, value: handoffDelay ?? "",
								onChange: (event) => setHandoffDelay(event.target.value),
							}),
							...[0, 15, 30, 60, 120].map((minutes) =>
								h("button", {
									key: minutes, className: "dst-btn small",
									onClick: () => setHandoffDelay(String(minutes)),
								}, String(minutes))),
							h("button", { className: "dst-btn primary small", onClick: () => void saveHandoffDelay() }, t("panel.save")),
							h("span", { className: "dst-hint" }, t("panel.handoffDelayHint")),
						),
						h("div", { className: "dst-section" }, `${t("panel.title")} (${rows.length})`),
						data.loading === true ? h("div", { className: "dst-hint" }, t("panel.loading")) : null,
						rows.length > 0 ? rows : h("div", { className: "dst-empty" }, t("panel.empty")),
						nativeRows.length > 0
							? h("div", null,
								h("div", { className: "dst-section", style: { marginTop: 18 } }, t("panel.native")),
								nativeRows)
							: null,
					),
					h(
						"div",
						{ className: "dst-foot" },
						panel.confirmEmpty
							? h("div", { style: { display: "flex", alignItems: "center", gap: 8, flex: 1 } },
								h("span", { className: "dst-danger", style: { fontSize: 12 } }, t("panel.confirmEmpty")),
								h("button", {
									className: "dst-btn small dst-danger",
									onClick: () => void act("/empty", {}, "已清空").then(() =>
										panelStore.set({ ...panelStore.get(), confirmEmpty: false })),
								}, t("confirm.ok")),
								h("button", {
									className: "dst-btn small",
									onClick: () => panelStore.set({ ...panelStore.get(), confirmEmpty: false }),
								}, t("confirm.cancel")))
							: h("button", {
								className: "dst-btn small dst-danger",
								onClick: () => panelStore.set({ ...panelStore.get(), confirmEmpty: true }),
							}, t("panel.emptyTrash")),
					),
				),
			);
		}

		// ── 侧栏入口（官方 footer.action，直接渲染可见按钮，D-05）──
		/**
		 * 侧栏底部按钮。
		 * @param {object} props - { wide }。
		 * @returns {object} React 元素。
		 */
		function FooterButton(props) {
			const wide = props?.wide === true;
			const t = typeof props?.t === "function" ? props.t : (key) => DICT.zh[key] ?? key;
			return h(
				"button",
				{
					type: "button",
					className: "dst-entry",
					title: t("panel.title"),
					onClick: openPanel,
					style: { width: wide ? "100%" : 36, justifyContent: wide ? "flex-start" : "center" },
				},
				h(TrashIconComponent, { size: wide ? 16 : 18 }),
				wide ? h("span", null, t("panel.title")) : null,
			);
		}

		// ── 插件 apply ──
		return {
			inject: ["slots", "locale", "contextMenus"],
			apply(ctx) {
				injectStyles();
				ctx.effect(() => ctx.locale.register(NS, DICT), "session-mytrash: locale");
				const t = ctx.locale.bind(NS);

				// workspaces 服务降级为可选（D-03 / README §10-3）。
				// ⚠️ 真机实测（2026-11-12）：apply 阶段还拿不到这个服务（官方 ui-workspace 插件
				//    此时尚未 apply），所以**不能**在 apply 时抓一次存起来 —— 必须每次用的时候再取。
				const resolveWorkspaces = () => {
					try {
						return typeof ctx.get === "function"
							? (ctx.get("workspaces", false) ?? ctx.workspaces ?? null)
							: (ctx.workspaces ?? null);
					} catch {
						return ctx.workspaces ?? null;
					}
				};

				// 会话 ⋯ 菜单：走官方菜单服务。
				// ⚠️ 真机实测（2026-11-12）：官方「归档」项带 `afterContent: true`（在菜单的 footer 段），
				// 只靠 order 650 并不能排在它后面 —— 实测「移入回收站」落在「归档」**之前**（G11 不过）。
				// 所以本插件的两项也带 afterContent ⇒ 与官方归档同在 footer 段，按 order 600 < 650 排在其后 ✓。
				ctx.effect(() => ctx.contextMenus.register({
					id: "dsh-session-mytrash.trash",
					target: "session",
					order: 650,
					separatorBefore: true,
					// observe 返回订阅源数组；元素必须有 .subscribe（README §10-2）。
					// ⚠️ 同上：服务要在 observe（菜单打开）时才取，不能用 apply 时抓到的那份。
					observe: () => {
						const store = resolveWorkspaces()?.list;
						return store && typeof store.subscribe === "function" ? [store] : [];
					},
					resolve: (target) => {
						const sessionId = target?.sessionId;
						if (typeof sessionId !== "string" || sessionId === "") return [];
						// ⚠️ 真机实测（2026-11-12）：apply 阶段取不到「workspaces」服务
						//    （官方 ui-workspace 插件此时还没 apply），apply 时抓一次会永远是 null
						//    ⇒ 归档会话被误判成「未归档」，菜单显示「移入回收站」而不是「转入回收站」。
						//    必须在 resolve（菜单打开）时再取一次官方 store。
						let archivedIds = null;
						try {
							const ids = resolveWorkspaces()?.list?.getSnapshot?.().archivedSessionIds;
							if (Array.isArray(ids)) archivedIds = ids;
						} catch { /* 服务不可用时退回插件自己的台账快照 */ }
						const inLedger = (listStore.get().entries ?? []).some((row) => row.sessionId === sessionId);
						const archived = archivedIds
							? archivedIds.includes(sessionId)
							: (listStore.get().nativeArchived ?? []).some((row) => row.sessionId === sessionId);
						const label = inLedger ? t("menu.inTrash") : (archived ? t("menu.adopt") : t("menu.trash"));
						return [
							{
								id: "trash",
								label,
								icon: { key: ICON_KEY },
								disabled: inLedger,
								afterContent: true,
								failureLabel: t("toast.failed"),
								run: async () => {
									if (archived && !inLedger) {
										await act("/adopt", { sessionId }, t("toast.adopted"));
									} else {
										await act("/trash", { sessionId, reason: "manual" }, (data) => (data?.state === "pending" ? t("toast.queued") : t("toast.trashed")));
									}
								},
							},
							{
								id: "open",
								label: t("menu.openPanel"),
								icon: { key: ICON_OPEN_KEY },
								afterContent: true,
								run: () => openPanel(),
							},
						];
					},
				}), "session-mytrash: session menu actions");

				// 菜单图标（keyed slot，key 必须与 action.icon.key 完全一致）。
				ctx.slots.inject("contextMenu.icon", function* () {
					yield ctx.slots.register({ name: "contextMenu.icon", key: ICON_KEY }, TrashIconComponent);
					yield ctx.slots.register({ name: "contextMenu.icon", key: ICON_OPEN_KEY }, OpenIconComponent);
				});

				// 侧栏入口：官方 list slot，order 39 与 deletetool 占位 (40) 错开。
				ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
					name: "sidebar.footer.action",
					id: "dsh-session-mytrash-entry",
					order: 39,
					locale: NS,
				}, (props) => h(FooterButton, { ...props, t })));

				// 弹层：面板 + 自渲染 Toast + 删除确认，全部由 mini store 驱动。
				ctx.slots.inject("shell.overlay", function* () {
					yield ctx.slots.register({
						name: "shell.overlay",
						id: "dsh-session-mytrash-panel",
						order: 62,
						locale: NS,
					}, () => h(TrashPanel, { t }));
					yield ctx.slots.register({
						name: "shell.overlay",
						id: "dsh-session-mytrash-toast",
						order: 63,
						locale: NS,
					}, ToastLayer);
					yield ctx.slots.register({
						name: "shell.overlay",
						id: "dsh-session-mytrash-confirm",
						order: 64,
						locale: NS,
					}, () => {
						const panel = useMiniStore(panelStore);
						return h(PurgeConfirm, {
							confirm: panel.confirm,
							t,
							onClose: () => panelStore.set({ ...panelStore.get(), confirm: null }),
						});
					});
				});

				// 面板首次数据（不开面板也拉一次，让菜单能判断「已在回收站」）。
				void refresh();

				return function dispose() {
					// ctx.effect / slots.inject 注册项随插件 fiber 自动回收；
					// 这里只清理自己持有的瞬时状态，避免 HMR 后残留。
					panelStore.set({ open: false, confirm: null, confirmEmpty: false });
					toastStore.set(null);
				};
			},
		};
	},
});
