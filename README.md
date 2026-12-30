# dsh-conversation-notify

DSH web 客户端插件：**对话完成、或 DSH 需要你回答时，弹出 Windows 系统通知（toast）**。
v0.2.0 起**不再区分页面是否在前台**——一律弹。
v0.3.1 起开关搬到**设置 → 通用 → 「对话提醒」**，页面上不再有常驻悬浮控件。
v0.3.2 起修掉一个“隐形挡板”bug：应用内提示淡出后**从 DOM 移除**且 `pointer-events:none`。
v0.4.0 起适配 DSH 0.1.7+ 的 `uiSession.sessionStatus`（旧的 `pendingInteractions` 已被移除）。
v0.4.1 修复在 DSH 0.3.x 下读取 `uiSession.sessionStatus` 未声明 inject 导致的 `cannot get property "uiSession.sessionStatus" without inject`
异常（该异常发生在 `ctx.effect` 内，会让整个插件 fiber 启动失败、所有通知失效）；改用 `ctx.get()` 读取，且完成通知与待回答通知
拆成两个互相隔离、各自捕获异常的 `ctx.effect`。

## 行为

两类时机都会弹系统通知：

| 时机 | 判定信号 | 通知标题 | 驻留 |
|---|---|---|---|
| 对话完成 | 主会话（`origin !== 'subagent'`）`running` 从 `true → false` | `DSH 对话完成` | 否（20s 自动消失） |
| 提问 | `ctx.uiSession.sessionStatus` 里出现 `pendingInteraction.kind === 'question'` | `DSH 有问题等你回答` | **是**（`requireInteraction`） |
| 工具授权 | 同上，`kind === 'approval'` | `DSH 请求授权`（含工具名） | **是** |
| 计划确认 | 同上，`kind === 'plan-review'` | `DSH 计划待你确认` | **是** |

> **API 变更提示**：DSH **0.1.7 起** `uiSession.pendingInteractions` 被移除，换成
> `uiSession.sessionStatus`（`Map<sessionId, { running, pendingInteraction, completionUnread }>`）。
> 插件对两者都兼容，自动选可用的那个。

## 浏览器把通知降级成“静默通知”了怎么办

这是**最容易误判成“Windows 坏了”**的情况。Chrome/Edge 有反骚扰机制：同一个站点
被**关闭或忽略通知累计超过 3 次**后，会自动把它标记为「更安静的消息传递」——
此后通知**照常发送、不报错**，但**不弹到屏幕上**，只静默进通知中心。

怎么确认（Chrome 的 `%LOCALAPPDATA%\Google\Chrome\User Data\Default\Preferences` 里）：

```json
"permission_autoblocking_data": {
  "http://127.0.0.1:3080,*": {
    "setting": { "Notifications": { "dismiss_count": 4, "ignore_count": 2,
                                    "ignore_count_quiet_ui": 2 } }
  }
}
```

出现 `ignore_count_quiet_ui` 就说明已被静默化。解除办法：

1. 地址栏左侧 **站点设置 → 通知 → 允许**（改成允许会重置该站点的自动静默状态）；
2. 或到 `chrome://settings/content/notifications` 里把 `http://127.0.0.1:3080` 删掉再加回；
3. 顺手检查 Windows **专注助手/勿扰**（`设置 → 系统 → 通知`）没把 Chrome 的通知静音。

插件侧的运行时自检（浏览器控制台）：

```js
__DSH_NOTIFY__.diagnose()   // 权限、是否安全上下文、会话快照是否可读
__DSH_NOTIFY__.test()       // 立刻发一条测试通知，返回 true 表示浏览器侧已接受
```

## 为什么之前不弹

四个原因，按命中概率排：

1. **浏览器把站点静默化了**（见上一节）。表现：权限显示“已允许”、控制台无报错、
   `new Notification()` 也不抛异常，但屏幕上什么都不出现。
2. **页面不在安全上下文**（最容易踩）：系统通知只在 **HTTPS / `localhost` / `127.0.0.1`**
   下可用。用 `http://10.144.144.2:3080` 这种**局域网 HTTP 地址**访问时，浏览器**根本不暴露
   `Notification` API**，权限也无从申请——表现就是“设置里怎么点都没反应、一条也不弹”。
   → 换成 `http://127.0.0.1:3080`（或配 HTTPS）。设置行会直接写明这一点。
3. **没有重启 GUI**。客户端插件清单是“按 loader 条目增量扫描 + 包元数据缓存到重启”，
   新增插件包必须重启 `dsh web` 才会出现在前端 manifest 里。
   可用 `dsh --profile web --dump-config` 离线确认插件是否已挂进 loader 树。
   另外 bundle 是**按内容哈希**缓存的，改了 `lib/client.js` 也必须重启才会重新计算。
4. **浏览器通知权限未授予**（`Notification.permission !== 'granted'`）。
   到 设置 → 通用 →「对话提醒」点一下「授权并开启」即可。

插件加载时会在浏览器控制台打印：
`[dsh-conversation-notify] loaded · permission=granted · enabled=true · settingsRow=true`，
以及注册成功时的 `settings row registered into settings.general.item`。

## 关于“左下角有个透明的东西挡住点不了”

这是 **v0.3.1 及以前的 bug**（已修）。它**不是**开关按钮（那个早删了），而是**应用内提示**：
加载时若通知不可用会弹一条提示，6 秒后 `opacity:0`，但**元素仍留在 DOM 里** ——
而 `opacity` 不阻止命中测试，于是变成一块看不见的挡板
（`position:fixed; left:14px; bottom:14px; max-width:330px`），把左下角那一行点击全部吃掉。

v0.3.2 的修法（`smoke-test.mjs` 里有对应回归断言）：

- 提示元素加 `pointer-events:none`，即使显示中也绝不吃点击；
- 淡出后 `remove()` 掉并清空引用，下次提示重新创建。

遇到“页面某处点不动”的排查姿势（浏览器控制台粘贴）：

```js
[...document.querySelectorAll('body *')]
  .filter(e => { const s = getComputedStyle(e), r = e.getBoundingClientRect();
    return s.position === 'fixed' && s.display !== 'none' && r.width > 0 && r.height > 0; })
  .map(e => ({ id: e.id, cls: String(e.className).slice(0,40),
    size: Math.round(e.getBoundingClientRect().width)+'x'+Math.round(e.getBoundingClientRect().height),
    pe: getComputedStyle(e).pointerEvents, text: (e.textContent||'').slice(0,30) }));
```

## 依赖服务

- 运行时 `exports.inject = ["sessions", "uiSession", "slots"]`（Cordis **服务名**）；
  `slots` 由 `@deepseek-ai/dsh-client-ui-renderer` 提供，设置行通过
  `ctx.slots.inject("settings.general.item", …)` 注册到设置页；
- `package.json` 的 `dsh.client.inject`（客户端插件**包名**，决定模块图加载顺序）
  = `["@deepseek-ai/dsh-api-session-controller", "@deepseek-ai/dsh-client-ui-session",
  "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-settings-general"]`。

设置行是 React 组件，通过**平台 seed 模块**取 React（`require("react")`，见 web 外壳的
`staticModules`）；拿不到就只保留通知逻辑，不影响插件加载。

## 目录结构

```
dsh-conversation-notify/
├── package.json          # dsh.bundle.patch + dsh.client(platform: web, inject)
├── cordis.patch.yml      # bundle patch：把插件插入 loader 树
├── smoke-test.mjs        # 浏览器半冒烟测试（设置行 + 通知行为）
└── lib/
    ├── index.js          # node 半（满足插件契约，无逻辑）
    └── client.js         # 浏览器半（设置行 + 通知逻辑）
```

## 本地验证

```sh
node --check lib/client.js
node smoke-test.mjs        # 期望 ALL CLIENT-HALF CHECKS PASSED
```

## 安装 / 更新

### 方式 A：直接从 GitHub 安装（推荐）

仓库已包含构建好的 `lib/` 与 `cordis.patch.yml`，且**没有** `prepare` / `postinstall` 安装脚本，
所以用 `dsh plugin` 从 GitHub 安装时**不需要** `allowBuilds` 构建授权：

```sh
dsh plugin --profile web add github:Beigec/dsh-conversation-notify
```

也可以在 DSH 网页左侧 **插件 → 添加插件** 中填入 `github:Beigec/dsh-conversation-notify` 安装。

安装完成后重启 `dsh web`，用 `http://127.0.0.1:3080`（或 `localhost` / HTTPS，不要用局域网 HTTP IP）打开页面，
到 **设置 → 通用 → 对话提醒** 确认已开启、权限显示已授权。

### 方式 B：本地打包 tgz 安装

1. 打包（npm pack 会写 npm 缓存；受限环境可用标准 tar 手工打 `package/` 根目录的 tgz）：
   ```sh
   cd dsh-conversation-notify
   npm pack
   ```
2. 安装到指定 profile 并重启 GUI：
   ```sh
   dsh plugin --profile web add ./dsh-conversation-notify-0.4.1.tgz
   # 重启 dsh web（bundle/新增包不热更新）
   ```

## 卸载

从 profile 的 `package.json` 移除依赖与 bundles 条目，`pnpm install` 后重启即可。
