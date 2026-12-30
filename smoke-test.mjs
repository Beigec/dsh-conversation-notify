// dsh-conversation-notify client-half smoke test（独立运行，无需 dsh 启动）
//
// 模拟浏览器 window/document/Notification、平台 seed 模块（react）以及
// cordis ctx（sessions / uiSession / slots），直接求值 lib/client.js，验证 v0.3.0：
//   · 设置行注册进 settings.general.item（页面上不再有任何悬浮控件）
//   · 完成必弹、提问/授权/计划确认必弹（均驻留的判定正确）
//   · 子代理单独完成不弹、开关关闭不弹、卸载后不弹
//   · 权限被浏览器改掉后，设置行会自愈
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ── 模拟浏览器环境 ───────────────────────────────────────────────────
const lsStore = new Map();
globalThis.localStorage = {
	getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
	setItem: (k, v) => lsStore.set(k, String(v)),
	removeItem: (k) => lsStore.delete(k)
};

const created = [];
let loadedDef = null;
globalThis.window = {
	__ModuleLoader__: { load: (def) => { loadedDef = def; } },
	innerWidth: 1920,
	innerHeight: 1080,
	focused: false,
	focus() { this.focused = true; }
};

class FakeNotification {
	static instances = [];
	static permission = "granted";
	static requestPermission() { FakeNotification.requested += 1; return Promise.resolve(FakeNotification.permission); }
	constructor(title, opts) {
		this.title = title;
		this.opts = opts;
		this.onclick = null;
		this.closed = false;
		FakeNotification.instances.push(this);
	}
	close() { this.closed = true; }
}
FakeNotification.requested = 0;
globalThis.Notification = FakeNotification;

// 可控定时器：应用内提示的"淡出 → 移除"需要跑完才断言得了
const pendingTimers = [];
globalThis.setTimeout = (fn, ms) => { pendingTimers.push(fn); return pendingTimers.length; };
globalThis.clearTimeout = (id) => { if (typeof id === "number" && id > 0) pendingTimers[id - 1] = null; };
const runTimers = () => { const list = pendingTimers.splice(0); for (const fn of list) if (fn) fn(); };

const documentListeners = {};
const elem = () => {
	const e = {
		style: {},
		dataset: {},
		textContent: "",
		children: [],
		__handlers: {},
		addEventListener(type, fn) { e.__handlers[type] = fn; },
		removeEventListener(type) { delete e.__handlers[type]; },
		appendChild(child) { e.children.push(child); return child; },
		remove() { e.removed = true; }
	};
	created.push(e);
	return e;
};
const headElem = elem();
let styleQueryHits = 0;
globalThis.document = {
	hidden: false,
	focused: false,
	hasFocus: () => document.focused,
	getElementById: () => null,
	querySelector: () => { styleQueryHits += 1; return null; },
	addEventListener: (t, fn) => { (documentListeners[t] ??= new Set()).add(fn); },
	removeEventListener: (t, fn) => { documentListeners[t]?.delete(fn); },
	createElement: () => elem(),
	head: headElem,
	documentElement: { appendChild() {}, removeChild() {} }
};
const fireDocument = (type) => { for (const fn of [...(documentListeners[type] ?? [])]) fn({ type }); };

// ── 平台 seed 模块：react ────────────────────────────────────────────
const fakeReact = {
	createElement: (type, props, ...children) => ({ type, props: props || {}, children })
};
const requiredSpecs = [];
const fakeRequire = (spec) => {
	requiredSpecs.push(spec);
	if (spec === "react") return fakeReact;
	throw new Error(`unexpected require("${spec}")`);
};

// ── 加载 client 半 ────────────────────────────────────────────────────
const src = readFileSync(path.join(here, "lib", "client.js"), "utf8");
eval(src); // 顶层调用 window.__ModuleLoader__.load({...})
if (!loadedDef) throw new Error("client.js did not call window.__ModuleLoader__.load");
if (loadedDef.id !== "dsh-conversation-notify") throw new Error("client.js 的 id 不对");
const exported = loadedDef.factory(fakeRequire);
const { apply, inject } = exported;
if (typeof apply !== "function") throw new Error("apply missing");
console.log("client module loaded · inject =", JSON.stringify(inject));
if (JSON.stringify(inject) !== JSON.stringify(["sessions", "uiSession", "slots"])) {
	throw new Error("inject 声明不符（v0.3.0 需要 slots）");
}
if (!requiredSpecs.includes("react")) throw new Error("没有通过 require 取平台 seed 的 react");

// ── 模拟 cordis ctx：sessions + uiSession + slots ─────────────────────
let snapshot = null;
const listListeners = new Set();
const effectFns = [];
const opened = [];

let pendingMap = new Map();
const pendingListeners = new Set();
const sessionStatusStore = {
	subscribe(cb) { pendingListeners.add(cb); return () => pendingListeners.delete(cb); },
	getSnapshot() {
		const out = new Map();
		for (const [sessionId, interaction] of pendingMap) {
			out.set(sessionId, { running: false, pendingInteraction: interaction, completionUnread: false });
		}
		return out;
	}
};
// 模拟 Cordis 真实行为：未在 inject 中声明 "uiSession.sessionStatus" 时，
// 直接读 ui.sessionStatus 会抛 "cannot get property ... without inject"；
// 但 ctx.get("uiSession.sessionStatus") 不经过 inject 检查。
const uiSessionProxy = {
	pendingInteractions: sessionStatusStore,
	get sessionStatus() {
		throw new Error('cannot get property "uiSession.sessionStatus" without inject');
	}
};

const slotRegistrations = [];
const ctx = {
	effect(fn) { effectFns.push(fn); },
	get(name) {
		if (name === "uiSession.sessionStatus") return sessionStatusStore;
		return undefined;
	},
	slots: {
		inject(key, cb) { ctx.__slotKey = key; cb(); return () => {}; },
		register(options, component) { slotRegistrations.push({ options, component }); return () => {}; }
	},
	sessions: {
		list: {
			subscribe(cb) { listListeners.add(cb); return () => listListeners.delete(cb); },
			getSnapshot() { return snapshot; }
		},
		open(id) { opened.push(id); }
	},
	uiSession: uiSessionProxy
};

const fireList = () => { for (const cb of [...listListeners]) cb(); };
const firePending = () => { for (const cb of [...pendingListeners]) cb(); };
const byId = (entries) => { const o = {}; for (const e of entries) o[e.id] = e; return o; };

apply(ctx);
if (effectFns.length === 0) throw new Error("ctx.effect not captured");
const effectDisposers = effectFns.map((fn) => fn()).filter((d) => typeof d === "function");
const disposer = () => { for (const d of effectDisposers) d(); };

// ── 设置行：注册位置与原生观感 ───────────────────────────────────────
if (ctx.__slotKey !== "settings.general.item") {
	throw new Error(`设置行应注册到 settings.general.item，实际 ${ctx.__slotKey}`);
}
if (slotRegistrations.length !== 1) throw new Error(`应恰好注册 1 个设置行，实际 ${slotRegistrations.length}`);
const reg = slotRegistrations[0];
if (reg.options.name !== "settings.general.item") throw new Error("register 的 name 不对");
if (reg.options.id !== "conversation-notify") throw new Error("register 的 id 不对");
if (typeof reg.options.order !== "number") throw new Error("register 缺少 order");
console.log("  [设置行] 注册到", reg.options.name, "· id =", reg.options.id, "· order =", reg.options.order);

// 样式标签注入 + hooks 通道
const styleTag = headElem.children.find((e) => e.dataset && e.dataset.pluginCss);
if (!styleTag) throw new Error("没有注入设置行样式");
if (!String(styleTag.textContent).includes(".dcn_row")) throw new Error("样式内容不像是设置行 CSS");
console.log("  [设置行] 已注入原生风格样式 ·", String(styleTag.textContent).length, "字节");

const injected = reg.options.inject();
if (!injected.hooks || !injected.hooks.notify) throw new Error("inject() 未提供 hooks.notify 快照源");
if (typeof injected.hooks.notify.getSnapshot !== "function" || typeof injected.hooks.notify.subscribe !== "function") {
	throw new Error("hooks.notify 不是合法的快照源（需要 getSnapshot/subscribe）");
}
if (typeof injected.toggleNotify !== "function") throw new Error("inject() 未提供 toggleNotify");

const store = injected.hooks.notify;
const useNotify = (sel) => sel(store.getSnapshot());
const render = () => reg.component({ ...injected, useNotify });
const rowTitle = (t) => t.children[0].children[0].children[0];
const rowDesc = (t) => t.children[0].children[1].children[0];
const rowButton = (t) => t.children[1];
const rowLabel = (t) => rowButton(t).children[0];

let tree = render();
if (tree.props.className !== "dcn_row") throw new Error("设置行根节点类名不对");
if (rowTitle(tree) !== "对话提醒") throw new Error(`设置行标题不对：${rowTitle(tree)}`);
if (rowLabel(tree) !== "已开启") throw new Error(`默认应为已开启，实际 ${rowLabel(tree)}`);
if (!String(rowDesc(tree)).includes("对话完成")) throw new Error("已开启时的说明文案不对");
console.log("  [设置行] 已开启 →", rowLabel(tree), "|", rowDesc(tree));

// 点击 → 关闭；store 必须通知订阅者，且快照换新（uSES 依赖对象标识变化）
let notified = 0;
const before = store.getSnapshot();
const unsubStore = store.subscribe(() => { notified += 1; });
rowButton(tree).props.onClick();
tree = render();
if (rowLabel(tree) !== "已关闭") throw new Error(`点击后应显示已关闭，实际 ${rowLabel(tree)}`);
if (notified !== 1) throw new Error(`store 未通知订阅者（${notified}）`);
if (store.getSnapshot() === before) throw new Error("快照对象未更新，React 不会重渲染");
console.log("  [设置行] 点击 → ", rowLabel(tree), "| 订阅者收到", notified, "次通知");

// 再次点击 → 开启，并且会发一条测试通知
const countBefore = FakeNotification.instances.length;
rowButton(render()).props.onClick();
if (rowLabel(render()) !== "已开启") throw new Error("再次点击应回到已开启");
if (FakeNotification.instances.length !== countBefore + 1) throw new Error("从关到开应立刻发一条测试通知");
console.log("  [设置行] 点击 →", rowLabel(render()), "| 并发出测试通知:", FakeNotification.instances.at(-1).title);

// 浏览器侧权限被改 → 用户点一下页面即可自愈（无需刷新）
FakeNotification.permission = "denied";
fireDocument("click");
tree = render();
if (rowLabel(tree) !== "已被阻止") throw new Error(`权限被拒后应显示已被阻止，实际 ${rowLabel(tree)}`);
if (!String(rowDesc(tree)).includes("站点设置")) throw new Error("权限被拒时的指引文案不对");
console.log("  [设置行] 权限被拒 →", rowLabel(tree), "（自愈成功）");

// 应用内提示：必须不吃点击，且淡出后要从 DOM 移除（否则是看不见的挡板）
const isFixedEl = (e) => String(e.style && e.style.cssText).includes("position:fixed");
rowButton(render()).props.onClick(); // 权限被拒状态下点按钮 → 弹应用内提示
const toast = created.filter(isFixedEl).at(-1);
if (!toast) throw new Error("权限被拒时点按钮应弹应用内提示");
if (!String(toast.style.cssText).includes("pointer-events:none")) {
	throw new Error("应用内提示必须 pointer-events:none，否则会挡住底下的按钮");
}
console.log("  [应用内提示] 已创建，pointer-events:none · opacity", toast.style.opacity);
runTimers(); // 执行"淡出"
if (toast.style.opacity !== "0") throw new Error("应用内提示未淡出");
runTimers(); // 执行"淡出后移除"
if (toast.removed !== true) throw new Error("应用内提示淡出后没有从 DOM 移除（会变成看不见的挡板）");
console.log("  [应用内提示] 淡出后被移出 DOM");
rowButton(render()).props.onClick();
const toast2 = created.filter(isFixedEl).at(-1);
if (toast2 === toast) throw new Error("移除后再次提示应新建元素");
console.log("  [应用内提示] 再次提示重新创建元素（未复用已移除节点）");

// 浏览器不支持通知 → 按钮禁用
FakeNotification.permission = "granted";
const savedNotification = globalThis.Notification;
delete globalThis.Notification;
fireDocument("click");
tree = render();
if (rowLabel(tree) !== "不可用") throw new Error(`不支持时应显示不可用，实际 ${rowLabel(tree)}`);
if (rowButton(tree).props.disabled !== true) throw new Error("不支持时按钮应禁用");
console.log("  [设置行] 不支持 →", rowLabel(tree), "（按钮禁用）");
globalThis.Notification = savedNotification;
fireDocument("click");
if (rowLabel(render()) !== "已开启") throw new Error("恢复后应回到已开启");

// 非安全上下文（HTTP 局域网地址）→ 必须说清"权限无从申请"，而不是含糊的"不支持"
window.isSecureContext = false;
fireDocument("click");
tree = render();
if (rowLabel(tree) !== "不可用") throw new Error(`非安全上下文应显示不可用，实际 ${rowLabel(tree)}`);
if (!String(rowDesc(tree)).includes("安全上下文")) throw new Error("非安全上下文时应说明原因");
if (!String(rowDesc(tree)).includes("127.0.0.1")) throw new Error("非安全上下文时应给出可用的访问地址");
console.log("  [设置行] 非安全上下文(HTTP 局域网) →", rowLabel(tree), "|", String(rowDesc(tree)).slice(0, 34) + "…");
window.isSecureContext = true;
fireDocument("click");
if (rowLabel(render()) !== "已开启") throw new Error("恢复安全上下文后应回到已开启");
unsubStore();

// 页面上不应再有常驻悬浮件
const strayToggle = created.find((e) => e.id === "dsh-conversation-notify-toggle");
if (strayToggle) throw new Error("v0.3.x 不应再有左下角悬浮开关");
const strayPersistent = created.filter(
	(e) => isFixedEl(e) && !String(e.style.cssText).includes("pointer-events:none")
);
if (strayPersistent.length > 0) throw new Error(`存在会挡点击的常驻悬浮元素：${strayPersistent.length} 个`);
console.log("  [设置行] 页面上无常驻悬浮控件（唯一的 fixed 元素是 pointer-events:none 的临时提示）");

// ── 通知逻辑 ─────────────────────────────────────────────────────────
// 1) 基线：已有一个 running 会话（加载前就在跑），不应误报
snapshot = { ids: ["s1"], byId: byId([{ id: "s1", running: true, displayTitle: "会话A" }]), current: "s1" };
fireList();
if (FakeNotification.instances.length !== countBefore + 1) throw new Error("基线快照不应触发通知");

// 2) 完成 → 必弹（即使页面**聚焦**中也弹）
document.focused = true;
snapshot = { ids: ["s1"], byId: byId([{ id: "s1", running: false, displayTitle: "会话A" }]), current: "s1" };
fireList();
if (FakeNotification.instances.length !== countBefore + 2) throw new Error("聚焦时完成未弹通知");
const n1 = FakeNotification.instances.at(-1);
console.log("  [完成]", n1.title, "|", n1.opts.body, "| sticky:", n1.opts.requireInteraction === true);
if (n1.title !== "DSH 对话完成" || n1.opts.body !== "会话A") throw new Error("完成通知内容不符");
if (n1.opts.requireInteraction === true) throw new Error("完成类不应驻留");

// 3) 点击通知 → 聚焦窗口并打开对应会话
n1.onclick();
if (!window.focused) throw new Error("点击通知未聚焦窗口");
if (opened[0] !== "s1") throw new Error("点击通知未打开会话");

// 4) 基线：已有待处理交互（加载前就存在）→ 不应误报
pendingMap = new Map([["s1", { key: "question:1", sessionId: "s1", kind: "question" }]]);
firePending();
if (FakeNotification.instances.length !== countBefore + 2) throw new Error("基线待处理交互不应触发通知");

// 5) 新提问 → 弹“有问题等你回答”，且驻留
pendingMap = new Map([
	["s1", { key: "question:1", sessionId: "s1", kind: "question" }],
	["s2", { key: "question:2", sessionId: "s2", kind: "question" }]
]);
firePending();
if (FakeNotification.instances.length !== countBefore + 3) throw new Error("新提问未触发通知");
const n2 = FakeNotification.instances.at(-1);
console.log("  [提问]", n2.title, "|", n2.opts.body, "| sticky:", n2.opts.requireInteraction === true);
if (n2.title !== "DSH 有问题等你回答") throw new Error("提问通知标题不符");
if (n2.opts.requireInteraction !== true) throw new Error("提问类应驻留（requireInteraction）");

// 6) 新授权请求 → 带工具名
pendingMap = new Map([
	["s1", { key: "question:1", sessionId: "s1", kind: "question" }],
	["s2", { key: "question:2", sessionId: "s2", kind: "question" }],
	["s3", { key: "approval:3", sessionId: "s3", kind: "approval", toolName: "pwsh" }]
]);
firePending();
const n3 = FakeNotification.instances.at(-1);
console.log("  [授权]", n3.title, "|", n3.opts.body, "| sticky:", n3.opts.requireInteraction === true);
if (n3.title !== "DSH 请求授权") throw new Error("授权通知标题不符");
if (!String(n3.opts.body).includes("pwsh")) throw new Error("授权通知未带工具名");

// 7) 计划确认
pendingMap = new Map([...pendingMap, ["s4", { key: "question:4", sessionId: "s4", kind: "plan-review" }]]);
firePending();
console.log("  [计划]", FakeNotification.instances.at(-1).title, "|", FakeNotification.instances.at(-1).opts.body);
if (FakeNotification.instances.at(-1).title !== "DSH 计划待你确认") throw new Error("计划确认标题不符");

// 8) 子代理单独完成 → 不弹
const nBeforeSub = FakeNotification.instances.length;
snapshot = { ids: ["s1", "s9"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s9", running: true, displayTitle: "子任务", origin: "subagent" }
]), current: "s1" };
fireList();
snapshot = { ids: ["s1", "s9"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s9", running: false, displayTitle: "子任务", origin: "subagent" }
]), current: "s1" };
fireList();
if (FakeNotification.instances.length !== nBeforeSub) throw new Error("子代理完成不应弹通知");
console.log("  子代理完成 → 未弹（正确）");

// 9) 设置行关掉开关 → 完成与新提问都不弹
rowButton(render()).props.onClick(); // 已开启 → 已关闭
if (rowLabel(render()) !== "已关闭") throw new Error("设置行未能关闭提醒");
const nBeforeOff = FakeNotification.instances.length;
snapshot = { ids: ["s1", "s10"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s10", running: true, displayTitle: "会话B" }
]), current: "s10" };
fireList();
snapshot = { ids: ["s1", "s10"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s10", running: false, displayTitle: "会话B" }
]), current: "s10" };
fireList();
pendingMap = new Map([...pendingMap, ["s5", { key: "question:5", sessionId: "s5", kind: "question" }]]);
firePending();
if (FakeNotification.instances.length !== nBeforeOff) throw new Error("开关关闭后不应弹通知");
console.log("  用设置行关闭 → 未弹（正确）");

// 10) 卸载 disposer 后不再监听
rowButton(render()).props.onClick(); // 重新开启
disposer();
snapshot = { ids: ["s1", "s11"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s11", running: true, displayTitle: "会话C" }
]), current: "s11" };
fireList();
snapshot = { ids: ["s1", "s11"], byId: byId([
	{ id: "s1", running: false, displayTitle: "会话A" },
	{ id: "s11", running: false, displayTitle: "会话C" }
]), current: "s11" };
fireList();
if (FakeNotification.instances.length !== nBeforeOff + 1) throw new Error("卸载后不应再弹");
console.log("  disposer 后 → 未弹（正确）");

console.log("\nALL CLIENT-HALF CHECKS PASSED (v0.4.1)");
process.exit(0);
