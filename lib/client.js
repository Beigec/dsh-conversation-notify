window.__ModuleLoader__.load({
	id: "dsh-conversation-notify",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		/**
		 * dsh-conversation-notify — client half (v0.3.0)。
		 *
		 * 两类时机都会弹系统通知（Web Notification API），且**不管页面是否在前台**：
		 *
		 *  1) 对话完成：主会话（origin !== 'subagent'）的 running 从 true → false；
		 *  2) 需要你回答：ctx.uiSession.pendingInteractions 里出现新的待处理交互，
		 *     即 kind = question（提问）/ approval（工具授权）/ plan-review（计划确认）。
		 *
		 * 开关位置（v0.3.0 起）：**设置 → 通用 → 对话提醒**。页面上不再有任何悬浮
		 * 控件（旧版的左下角 🔔 药丸/圆点连拖动一起删掉了），彻底不挡页面内容。
		 * 设置行用平台 seed 模块的原生 React 与原生样式变量实现，和相邻的
		 * 「对话显示」那一行视觉一致。
		 *
		 * 约定：
		 *  - 完成类通知普通弹出（20s 自动消失）；
		 *  - 需要你回答类通知 requireInteraction（驻留，不会自己消失），避免错过；
		 *  - 子代理单独完成不弹（“需要你回答”则不区分，子代理卡住也提醒你）；
		 *  - 点击通知：聚焦页面并打开对应会话。
		 *
		 * 依赖（在 inject 中声明，保证 apply 时服务已就绪）：
		 *  sessions   —— 会话列表快照；
		 *  uiSession  —— 待处理交互（提问/授权/计划确认）快照；
		 *  slots      —— 设置行注册（由 @deepseek-ai/dsh-client-ui-renderer 提供）。
		 */

		// 平台 seed 模块（见 web 外壳的 staticModules）；拿不到就退化为“无设置行，
		// 只保留通知逻辑”，不允许把整个插件拖挂。
		let React = null;
		try { React = require("react"); } catch { React = null; }

		const LS_ENABLED = "dsh-conversation-notify.enabled";
		const TAG = "dsh-conversation-notify";
		const TTL_MS = 20e3;
		const SETTINGS_SLOT = "settings.general.item";
		const ROW_ID = "conversation-notify";
		const STYLE_TAG_ID = "dsh-conversation-notify/SettingsRow.module.css";

		// ── 基础工具 ─────────────────────────────────────────────
		function isEnabled() {
			try { return localStorage.getItem(LS_ENABLED) !== "0"; } catch { return true; }
		}
		function setEnabled(on) {
			try { localStorage.setItem(LS_ENABLED, on ? "1" : "0"); } catch { /* ignore */ }
		}
		function supported() { return typeof Notification !== "undefined"; }
		function permission() { return supported() ? Notification.permission : "unsupported"; }
		function granted() { return supported() && Notification.permission === "granted"; }
		/**
		 * 非安全上下文（HTTP 的局域网地址等）里浏览器**根本不暴露** Notification
		 * API，权限也无从申请。这跟"用户把通知关掉了"是两回事，要分开提示，
		 * 否则会让人一直去站点设置里找一个不存在的开关。
		 */
		function insecureContext() {
			try { return typeof window !== "undefined" && window.isSecureContext === false; } catch { return false; }
		}

		function requestPermissionNow() {
			if (!supported() || Notification.permission !== "default") return Promise.resolve(permission());
			try {
				const p = Notification.requestPermission();
				return p && typeof p.then === "function" ? p : Promise.resolve(Notification.permission);
			} catch {
				return Promise.resolve(permission());
			}
		}

		// ── 设置行用的可订阅快照 ─────────────────────────────────
		/**
		 * 最小快照源：只暴露 getSnapshot/subscribe，正是 slot 的 hooks 通道
		 * （renderer 内部就是 useSyncExternalStoreWithSelector(subscribe, getSnapshot)）
		 * 需要的两个方法。快照对象只在内容真的变化时替换，保证 Object.is 稳定，
		 * 否则 React 会判定“每次都变了”而无限重渲染。
		 */
		function createStore(initial) {
			let snapshot = initial;
			const listeners = new Set();
			return {
				getSnapshot() { return snapshot; },
				subscribe(fn) {
					listeners.add(fn);
					return () => { listeners.delete(fn); };
				},
				set(next) {
					const prev = snapshot;
					const pk = Object.keys(prev);
					const nk = Object.keys(next);
					if (pk.length === nk.length && nk.every((k) => Object.is(prev[k], next[k]))) return;
					snapshot = next;
					for (const fn of Array.from(listeners)) {
						try { fn(); } catch { /* ignore */ }
					}
				}
			};
		}

		const uiState = createStore({
			supported: supported(),
			insecure: insecureContext(),
			permission: permission(),
			enabled: isEnabled()
		});

		/** 把当前真实状态同步进设置行快照。 */
		function syncUiState() {
			uiState.set({
				supported: supported(),
				insecure: insecureContext(),
				permission: permission(),
				enabled: isEnabled()
			});
		}

		/**
		 * 用户手势时同步状态：权限还是 default 就顺手申请（浏览器通常要求手势后
		 * 才发放），否则只刷新设置行显示。这样即便用户中途在浏览器里改了通知权限，
		 * 点一下页面设置行就会跟着更新，不必刷新。
		 */
		function armGestureSync() {
			if (typeof document === "undefined") return () => undefined;
			const handler = () => {
				if (permission() === "default") requestPermissionNow().then(syncUiState, syncUiState);
				else syncUiState();
			};
			document.addEventListener("click", handler, true);
			document.addEventListener("keydown", handler, true);
			return () => {
				document.removeEventListener("click", handler, true);
				document.removeEventListener("keydown", handler, true);
			};
		}

		// 点击通知后要打开哪个会话（apply 里注入）
		let openSession = null;

		/**
		 * 弹一条系统通知。
		 * @param title 标题
		 * @param body 内容
		 * @param opts.sessionId 点击后要打开的会话
		 * @param opts.sticky 驻留（不自动消失），用于“等你回答”
		 * @param opts.tag 相同 tag 的通知会互相替换
		 */
		function fire(title, body, opts) {
			const o = opts || {};
			if (!granted()) return false;
			try {
				const n = new Notification(title, {
					body: body || "",
					tag: o.tag || `${TAG}-${Date.now()}`,
					requireInteraction: o.sticky === true
				});
				n.onclick = () => {
					try {
						window.focus();
						if (o.sessionId && openSession) openSession(o.sessionId);
					} catch { /* ignore */ }
					try { n.close(); } catch { /* ignore */ }
				};
				if (o.sticky !== true) setTimeout(() => { try { n.close(); } catch { /* ignore */ } }, TTL_MS);
				return true;
			} catch {
				return false;
			}
		}

		// ── 应用内提示（权限被拒/不支持时提示一次） ──────────────
		// 它只是提示，必须 pointer-events:none；并且淡出后要从 DOM **移除**。
		// 否则 opacity:0 的元素仍参与命中测试，会变成一块看不见的挡板，把
		// 左下角的按钮全部吃掉（这是 v0.3.1 及以前的真实 bug）。
		let toastEl = null;
		const TOAST_FADE_MS = 300;
		function showAppToast(text, ms) {
			if (typeof document === "undefined") return;
			try {
				if (!toastEl) {
					toastEl = document.createElement("div");
					toastEl.style.cssText = [
						"position:fixed", "left:14px", "bottom:14px", "z-index:2147483001",
						"max-width:330px", "padding:9px 12px", "border-radius:10px",
						"background:rgba(22,22,30,.94)", "color:#e6e6ef",
						"border:1px solid rgba(255,255,255,.12)", "box-shadow:0 8px 28px rgba(0,0,0,.45)",
						"font:12px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif",
						"pointer-events:none",
						"opacity:0", "transition:opacity .25s ease"
					].join(";");
					document.documentElement.appendChild(toastEl);
				}
				const el = toastEl;
				el.textContent = text;
				el.style.opacity = "1";
				if (el.__timer) clearTimeout(el.__timer);
				if (el.__removeTimer) clearTimeout(el.__removeTimer);
				el.__timer = setTimeout(() => {
					el.style.opacity = "0";
					el.__removeTimer = setTimeout(() => {
						try { el.remove(); } catch { /* ignore */ }
						if (toastEl === el) toastEl = null;
					}, TOAST_FADE_MS);
				}, ms || 6000);
			} catch { /* ignore */ }
		}

		// ── 开关动作（设置行按钮点它） ───────────────────────────
		/**
		 * 点一下设置行的按钮：
		 *  - 不支持 → 应用内提示；
		 *  - 未授权 → 先请求权限（这次点击就是用户手势），成功则开启并发一条测试通知；
		 *  - 已阻止 → 告诉用户去站点设置里改；
		 *  - 其余   → 直接开关，从关到开时发一条测试通知。
		 */
		async function toggleNotify() {
			if (!supported()) {
				showAppToast("当前浏览器不支持系统通知。");
				return;
			}
			if (Notification.permission === "default") {
				await requestPermissionNow();
				syncUiState();
				if (granted()) {
					setEnabled(true);
					syncUiState();
					fire("DSH 提醒已开启", "对话完成或需要你回答时会弹系统通知。", {});
				} else {
					showAppToast("未能获得通知权限。");
				}
				return;
			}
			if (Notification.permission === "denied") {
				syncUiState();
				showAppToast("通知已被浏览器阻止：请在地址栏左侧站点设置里把“通知”改为允许，然后刷新页面。");
				return;
			}
			const next = !isEnabled();
			setEnabled(next);
			syncUiState();
			if (next) fire("DSH 提醒已开启", "对话完成或需要你回答时会弹系统通知。", {});
		}

		// ── 设置行（设置 → 通用 → 对话提醒） ─────────────────────
		// 样式照抄相邻「对话显示」那一行的原生规则（同一批 CSS 变量），只换前缀，
		// 这样插进去视觉完全一致。
		const ROW_CSS = [
			".dcn_row{border-bottom:.5px solid var(--dsw-alias-border-l2);align-items:center;gap:8px;padding:16px 0;display:flex}",
			".dcn_rowText{flex-direction:column;flex:1;gap:4px;min-width:0;padding-right:48px;display:flex}",
			".dcn_title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}",
			".dcn_desc{color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:18px}",
			".dcn_selector{background:var(--dsw-alias-bg-module-platform);height:36px;font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;border:none;border-radius:18px;align-items:center;gap:12px;padding:0 14px;font-size:14px;line-height:22px;display:inline-flex;white-space:nowrap}",
			".dcn_selector:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dcn_selector:disabled{opacity:.5;cursor:default}"
		].join("");
		const CLS = {
			row: "dcn_row",
			rowText: "dcn_rowText",
			title: "dcn_title",
			desc: "dcn_desc",
			selector: "dcn_selector"
		};

		function injectStyles() {
			if (typeof document === "undefined") return;
			try {
				const selector = "style[data-plugin-css=" + JSON.stringify(STYLE_TAG_ID) + "]";
				if (typeof document.querySelector === "function" && document.querySelector(selector) !== null) return;
				const tag = document.createElement("style");
				tag.dataset.plugin = TAG;
				tag.dataset.pluginCss = STYLE_TAG_ID;
				tag.textContent = ROW_CSS;
				(document.head || document.documentElement).appendChild(tag);
			} catch { /* ignore */ }
		}

		/** 一行文案与按钮标签，随状态变化。 */
		function rowCopy(state) {
			if (state.insecure) {
				return {
					desc: "当前页面不是安全上下文（HTTP 局域网地址），浏览器会禁用系统通知，权限也无从申请。改用 http://127.0.0.1:3080 或 HTTPS 访问即可。",
					label: "不可用",
					disabled: true
				};
			}
			if (!state.supported) return { desc: "当前浏览器不支持系统通知。", label: "不可用", disabled: true };
			if (state.permission === "denied") {
				return {
					desc: "浏览器已阻止本站通知。请在地址栏左侧的站点设置里把“通知”改为允许，然后刷新页面。",
					label: "已被阻止",
					disabled: false
				};
			}
			if (state.permission === "default") {
				return { desc: "还需要浏览器通知权限：点右侧按钮授权并开启。", label: "授权并开启", disabled: false };
			}
			if (state.enabled) {
				return { desc: "对话完成、或 DSH 需要你回答时弹系统通知（页面切到后台也会弹）。", label: "已开启", disabled: false };
			}
			return { desc: "已关闭：对话完成或需要你回答时不会弹通知。", label: "已关闭", disabled: false };
		}

		/** 设置行组件：props 由 slot 的 inject() 结果 + hooks 组成。 */
		function NotifyRow(props) {
			const state = props.useNotify((s) => s);
			const copy = rowCopy(state);
			return React.createElement(
				"div",
				{ className: CLS.row },
				React.createElement(
					"div",
					{ className: CLS.rowText },
					React.createElement("div", { className: CLS.title }, "对话提醒"),
					React.createElement("div", { className: CLS.desc }, copy.desc)
				),
				React.createElement(
					"button",
					{
						type: "button",
						className: CLS.selector,
						disabled: copy.disabled,
						"aria-pressed": state.enabled === true,
						onClick: () => { void props.toggleNotify(); }
					},
					copy.label
				)
			);
		}

		/**
		 * 注册设置行。slots.inject 会等槽位被声明后再执行回调（槽位由
		 * settings-general 声明），所以不依赖模块加载顺序。
		 */
		function registerSettingsRow(ctx) {
			if (React === null) return;
			if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") return;
			ctx.slots.inject(SETTINGS_SLOT, () => {
				injectStyles();
				try {
					console.log("[dsh-conversation-notify] settings row registered into " + SETTINGS_SLOT);
				} catch { /* ignore */ }
				return ctx.slots.register({
					name: SETTINGS_SLOT,
					id: ROW_ID,
					order: 13,
					inject: () => ({
						hooks: { notify: uiState },
						toggleNotify: () => { void toggleNotify(); }
					})
				}, NotifyRow);
			});
		}

		// ── “需要你回答”的文案 ──────────────────────────────────
		function pendingCopy(kind, title, interaction) {
			if (kind === "question") return ["DSH 有问题等你回答", title];
			if (kind === "plan-review") return ["DSH 计划待你确认", title];
			if (kind === "approval") {
				const tool = interaction && interaction.toolName ? `工具 ${interaction.toolName}` : "工具调用";
				return ["DSH 请求授权", `${title} · ${tool}`];
			}
			return ["DSH 需要你处理", title];
		}

		// ── 主流程 ───────────────────────────────────────────────
		function apply(ctx) {
			syncUiState();
			try {
				registerSettingsRow(ctx);
			} catch (error) {
				try { console.warn("[dsh-conversation-notify] 设置行注册失败：", error); } catch { /* ignore */ }
			}

			// 两段订阅各自独立的 ctx.effect，且内部都自带 try/catch：
			// 任何一段出错都只记 console.warn + state.lastError，绝不让整个插件 fiber 失败或互相牵连。
			const state = { lastError: null, statusSource: null, isStatusSource: false };
			const warn = (msg, error) => {
				try { state.lastError = `${msg}: ${String(error && error.message || error)}`; } catch { /* ignore */ }
				try { console.warn(`[dsh-conversation-notify] ${state.lastError}`); } catch { /* ignore */ }
			};

			// 基础诊断与权限提示：独立 effect，不依赖任何可选服务。
			ctx.effect(() => {
				const gestureDispose = armGestureSync();
				try {
					console.log(
						"[dsh-conversation-notify] loaded · permission=" + permission() +
						" · enabled=" + isEnabled() + " · settingsRow=" + (React !== null)
					);
				} catch { /* ignore */ }

				try {
					window.__DSH_NOTIFY__ = {
						version: "0.4.1",
						diagnose() {
							const report = {
								version: "0.4.1",
								fiberState: ctx.fiber && ctx.fiber.state,
								permission: permission(),
								enabled: isEnabled(),
								secure: !insecureContext(),
								supported: supported(),
								sessionsReadable: false,
								sessionCount: 0,
								runningCount: 0,
								statusSource: state.statusSource ? (state.isStatusSource ? "sessionStatus" : "pendingInteractions") : "none",
								lastError: state.lastError
							};
							try {
								const snap = ctx.sessions.list.getSnapshot();
								report.sessionsReadable = !!snap;
								report.sessionCount = (snap && snap.ids || []).length;
								report.runningCount = (snap && snap.ids || []).filter((id) => snap.byId[id] && snap.byId[id].running).length;
							} catch (error) {
								report.sessionsError = String(error);
							}
							return report;
						},
						test() {
							return fire("DSH 通知测试", "看到这条说明浏览器通知通道正常。", { tag: `${TAG}-test` });
						}
					};
				} catch { /* ignore */ }

				if (insecureContext()) {
					showAppToast(
						"当前页面不是安全上下文（HTTP 局域网地址），浏览器已禁用系统通知。" +
						"改用 http://127.0.0.1:3080 或 HTTPS 访问，才能收到“对话完成/需要你回答”提醒。",
						12000
					);
				} else if (!supported()) {
					showAppToast("当前浏览器不支持系统通知，无法在对话完成/提问时弹提示。");
				} else if (Notification.permission === "denied") {
					showAppToast("浏览器已阻止通知：请在站点设置里允许通知，才能收到“对话完成/需要你回答”提示。");
				}

				return gestureDispose;
			}, "dsh-conversation-notify: diagnostics and gesture sync");

			// 1) 对话完成：主会话 running true → false
			ctx.effect(() => {
				try {
					const sessions = ctx.sessions;
					openSession = (id) => {
						try {
							const workspace = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null;
							if (workspace && typeof workspace.openSession === "function") {
								workspace.openSession(id);
								return;
							}
						} catch { /* ignore */ }
						try { sessions && sessions.open && sessions.open(id); } catch { /* ignore */ }
					};
					if (!sessions || !sessions.list || typeof sessions.list.subscribe !== "function") return;
					const prev = new Map();
					let seeded = false;
					const unsub = sessions.list.subscribe(() => {
						try {
							if (!isEnabled() || !granted()) return;
							let snap;
							try { snap = sessions.list.getSnapshot(); } catch { return; }
							const byId = (snap && snap.byId) || {};
							const ids = (snap && snap.ids) || [];
							if (!seeded) {
								seeded = true;
								for (const id of ids) prev.set(id, byId[id] && byId[id].running === true);
								return;
							}
							const done = [];
							for (const id of ids) {
								const s = byId[id];
								if (!s) continue;
								if (s.origin === "subagent") continue; // 子代理单独完成不弹
								const was = prev.get(id) === true;
								prev.set(id, s.running === true);
								if (was && s.running === false) done.push(s);
							}
							if (done.length === 0) return;
							if (done.length === 1) {
								fire("DSH 对话完成", done[0].displayTitle || "会话", { sessionId: done[0].id, tag: `${TAG}-done-${done[0].id}` });
							} else {
								const shown = done.slice(0, 3).map((s) => s.displayTitle || "会话").join("、");
								const more = done.length > 3 ? ` 等 ${done.length} 个` : "";
								fire(`DSH · ${done.length} 个对话完成`, shown + more, { sessionId: done[0].id, tag: `${TAG}-done-multi` });
							}
						} catch (error) { warn("完成通知回调出错", error); }
					});
					return () => {
						openSession = null;
						try { unsub && unsub(); } catch { /* ignore */ }
					};
				} catch (error) {
					warn("完成通知订阅失败", error);
					return;
				}
			}, "dsh-conversation-notify: notify on completion");

			// 2) 需要你回答：新的待处理交互（提问 / 授权 / 计划确认）
			// 注意：uiSession.sessionStatus 是子服务（0.3.x 提供），直接访问 ui.sessionStatus
			// 会触发 Cordis 的 inject 检查并抛 "without inject"。必须用 ctx.get(...) 读取，
			// 并保留 uiSession.pendingInteractions 兜底。
			ctx.effect(() => {
				try {
					const sessionTitle = (id) => {
						try {
							const s = ctx.sessions.list.getSnapshot().byId[id];
							return (s && s.displayTitle) || "会话";
						} catch { return "会话"; }
					};
					const ui = ctx.uiSession;
					let ss = null;
					try { ss = typeof ctx.get === "function" ? ctx.get("uiSession.sessionStatus") : null; } catch { ss = null; }
					if (!ss || typeof ss.subscribe !== "function") {
						ss = null;
						try { if (ui && ui.sessionStatus && typeof ui.sessionStatus.subscribe === "function") ss = ui.sessionStatus; } catch { ss = null; }
					}
					const isSS = !!(ss && typeof ss.subscribe === "function");
					state.statusSource = isSS ? ss : (ui && ui.pendingInteractions && typeof ui.pendingInteractions.subscribe === "function" ? ui.pendingInteractions : null);
					state.isStatusSource = isSS;
					const source = state.statusSource;
					if (!source) return;

					const seen = new Set();
					let seeded = false;
					const unsub = source.subscribe(() => {
						try {
							if (!isEnabled() || !granted()) return;
							let snap;
							try { snap = source.getSnapshot(); } catch { return; }
							const items = [];
							if (state.isStatusSource) {
								if (!snap || typeof snap.forEach !== "function") return;
								snap.forEach((status, sessionId) => {
									const it = status && status.pendingInteraction;
									if (it && it.key) items.push({ ...it, sessionId: it.sessionId || sessionId });
								});
							} else {
								const raw = snap && typeof snap.values === "function" ? [...snap.values()] : [];
								for (const it of raw) if (it && it.key) items.push(it);
							}
							if (!seeded) {
								seeded = true;
								for (const it of items) seen.add(it.key);
								return;
							}
							const fresh = [];
							for (const it of items) {
								if (!it || !it.key || seen.has(it.key)) continue;
								seen.add(it.key);
								fresh.push(it);
							}
							if (fresh.length === 0) return;
							const it = fresh[0];
							const copy = pendingCopy(it.kind, sessionTitle(it.sessionId), it);
							const extra = fresh.length > 1 ? `（另有 ${fresh.length - 1} 项待处理）` : "";
							fire(copy[0], copy[1] + extra, { sessionId: it.sessionId, sticky: true, tag: `${TAG}-pending-${it.key}` });
						} catch (error) { warn("待回答通知回调出错", error); }
					});
					return () => { try { unsub && unsub(); } catch { /* ignore */ } };
				} catch (error) {
					warn("待回答通知订阅失败", error);
					return;
				}
			}, "dsh-conversation-notify: notify on pending user input");
		}

		exports.apply = apply;
		// 声明依赖服务：确保 apply 时 sessions / uiSession / slots 已就绪。
		// uiWorkspace 不是必需依赖（点通知跳转用），所以不放进 inject，
		// 否则它在某些布局下不存在会让整个插件挂起。
		exports.inject = ["sessions", "uiSession", "slots"];
		return module.exports;
	}
});
