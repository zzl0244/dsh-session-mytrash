# dsh-session-mytrash —— DSH 会话回收站

把会话移进一个**独立于原生归档**的回收站：可自定义保留期（默认 **14 天**），
到期自动清理；**交接完成后旧会话自动入站**；**原生归档视图里取消归档的会话不会被自动真删**。

> 插件自带完整的真删链，**运行时不依赖任何其它删除插件**；测试用
> `node --test test/*.test.mjs` 覆盖全部用例。宿主侧改动需重启 DSH 后生效，
> 客户端改动走 HMR、免重启。

## 三层模型

| 层 | 是什么 | 谁负责 |
|---|---|---|
| 状态层 | DSH 原生归档集合（`workspaceRegistry.archivedSessionIds`） | **唯一真相** |
| 台账层 | 插件自有 `$DSH_HOME/session-mytrash.json` | 索引（可重建） |
| 数据层 | 会话日志目录 | 原地不动，只在真删时才动 |

不变量：**正常 → 归档 → 回收站 → 永久删除**。归档永久可恢复、不受保留期约束。

## 会话在回收站里的四个状态

| 状态 | 含义 | 会自动真删吗 |
|---|---|---|
| `pending` | 会话**正在运行**，已排队等空闲（不打断正在进行的工作） | 否；空闲后自动转 `trashed` |
| `trashed` | 在回收站里，等到期 | 到期后转 `expiring` |
| `expiring` | 已到期，正在 **反悔窗口**（默认 24 小时）里 | 窗口结束才真删；期间「还原」可撤回 |
| `orphaned` | 用户在**原生归档视图**取消了归档 ⇒ 会话已回到侧栏但台账还在 | **绝不自动真删**，只能人工 `discard` |

## 交接后自动入站（含延迟窗口）

交接（handoff）完成后，旧会话会被**排队**入站：

1. 交接工具投递成功 ⇒ 发单向事件 `session-handoff-lite/handoff-completed`；
2. 回收站插件收到后写一条 `pending` 台账（`reason: "handoff"`），**永不 force**、
   不打断旧会话正在跑的这一回合；
3. **延迟窗口**：条目带 `notBefore = 交接时刻 + handoffDelayMinutes`（默认 **60 分钟**），
   窗口内即使会话空闲也**不归档** ⇒ 交接完你随时可以回去继续聊；
4. 窗口过后且会话空闲 ⇒ 真正归档（`trashed`）⇒ 之后按保留期到期、反悔窗口、再真删。

`handoffDelayMinutes` 在回收站面板里可改（0/15/30/60/120 或自定义）；
改值会**重算已排队的交接条目**的窗口（手动入站的条目不受影响）。
窗口期内会话一直忙 ⇒ 条目继续排队（窗口结束后再给 `pendingTimeoutMinutes` 的宽限），
超时则在条目上写明「已排队 N 分钟」，仍**不会真删**。

## 为什么要自己存台账

官方 `defineDomain` 需要 zod / schemastery 的 schema，而**本地插件无法裸导入
`@deepseek-ai/*`**（profile 用 pnpm `link:` 软链，Node 按 realpath 解析，向上
找不到 `node_modules`）。⇒ 本插件自带一份 JSON 台账，原子写 + 手写字段校验。

台账从 `version: 1` 读进来时会**自动迁移**到 `version: 2`（配置无损）。

## 安装

**正规路径是 `plugin_manager install_bundle`**（Harness 官方纪律：不要手写 profile 的
`package.json`、不要在 profile 目录跑 pnpm、不要改 profile 的 `cordis.patch.yml`
—— 那些由 `install_bundle` 代劳）。

### 方式一：从 GitHub 仓库安装（推荐）

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/zzl0244/dsh-session-mytrash.git",
})
```

或者直接用 CLI（转发给 pnpm）：

```bash
dsh plugin --profile web add git+https://github.com/zzl0244/dsh-session-mytrash.git
```

### 方式二：本地目录安装（开发用）

```js
plugin_manager({ action: "install_bundle", target: "/absolute/path/to/dsh-session-mytrash" })
```

`install_bundle` 会做三件事：把包装进当前 profile、把 bundle 选上、按需跑安装脚本。
本地目录安装会**链接 checkout**（`files` 不过滤），所以改完源码不用重装。

插件**只改自己 `cordis.patch.yml` 的一行 insert**（id `session-mytrash`、
name `dsh-session-mytrash`），**不改** profile 的 `cordis.patch.yml`。

⚠️ **宿主改动需重启 DSH 才生效**；客户端改动走 HMR，免重启。


### 局域网直连（NAS 包仓库，不需要外网）

同一局域网内可以直接从 NAS 上的只读包仓库拉预编译包（**不碰 GitHub、不碰 npm**）：

```bash
dsh plugin --profile web add http://192.168.2.108:8901/dsh-session-mytrash-0.2.0.tgz
```

## 界面（客户端半边）

- **侧栏 footer 按钮**（`sidebar.footer.action` 槽位）：宽态是「回收站」+ 官方垃圾桶图标，
  窄图标栏只留图标；官方折叠态会隐藏整个 footer ⇒ 有**兜底路径**（见下）。
- **会话 ⋯ 菜单**（`contextMenus.register`，`target: "session"`）：两项排在官方「归档」**之后**
  —— 「移入回收站（到期自动删除）」/「已在回收站」/「转入回收站（到期自动删除）」，以及「打开回收站」。
  已归档的会话显示「转入回收站」，已在台账里的显示「已在回收站」（禁用）。
- **回收站面板**：保留期设置（1/7/14/30/90 天或永久）、**交接后自动入站延迟**（0/15/30/60/120 分钟或自定义）、
  条目列表（状态 / 剩余时间 / 来源 / 备注）、
  还原 / 立即删除 / 移除记录、以及「只在原生归档里（永不自动删）」分区。

## 路由（12 条）

| 路由 | 方法 | 用途 |
|---|---|---|
| `/dsh-session-mytrash/list` | GET/POST | 回收站条目 + 原生归档里但不在台账的会话 |
| `/dsh-session-mytrash/config` | GET/POST | 保留期 / 清扫间隔 / 排队超时 / 交接自动入站开关 / **交接后延迟分钟数** |
| `/dsh-session-mytrash/retention` | POST | 只改保留期 |
| `/dsh-session-mytrash/inspect` | GET/POST | 两阶段删除前的清单（会话 + 后代 + 告警） |
| `/dsh-session-mytrash/trash` | POST | `{ sessionId, reason?, retentionDays? }` 入站（忙 ⇒ `pending` 排队） |
| `/dsh-session-mytrash/adopt` | POST | 把**原生已归档**的会话收进回收站 |
| `/dsh-session-mytrash/restore` | POST | `{ sessionId }` 还原（并按快照恢复 pin） |
| `/dsh-session-mytrash/discard` | POST | 只删台账记录，不碰归档集合与文件（orphaned 的出口） |
| `/dsh-session-mytrash/cancel` | POST | 取消排队（`pending` → 取消） |
| `/dsh-session-mytrash/purge` | POST | 立即真删（两阶段：先 `inspect` 再 `purge`） |
| `/dsh-session-mytrash/empty` | POST | 清空回收站 |
| `/dsh-session-mytrash/refresh` | POST | 强制重扫 |

## 门禁：为什么不能只看 Origin

插件用 `webServer.register` 直接挂路由，**绕过了**宿主 `/api/*` 的 Connection 信任模型。
而 **Origin 头可以伪造** ⇒ 「同源才放行」不足以当门禁。

⇒ v2 的判定顺序：

1. **脚本/运维通道**：带 `X-DSH-Session-Mytrash-Token`（值见 `$DSH_HOME/session-mytrash.token`）⇒ 放行；
2. **宿主鉴权**：借宿主的 `connection` 服务判定（`requestRejection` / `admit`）——
   浏览器会话带 cookie 就放行，没带就 **401**；
3. 宿主**没有**连接服务时（嵌入式场景）才退回 Origin 同源判据。

浏览器侧 `fetch` 统一带 `credentials: "same-origin"` ⇒ cookie 会到 ✓。

## 两条容易踩的坑

1. **`workspace/session-activity` waterfall 返回的是数组**，空数组是 truthy
   ⇒ `if (activity)` 会恒真。正确写法：`Array.isArray(v) ? v : []` 再判 `length > 0`。
2. **归档会清掉 pin**（pinning 与 archival 互斥），`unarchiveSession` **不恢复**
   pin ⇒ 入站前存快照，还原时按快照 `pinSession` 回去。

## 一致性闸

「是否在回收站」有两处状态：台账与原生归档集合。用户完全可能在原生归档视图里点
**取消归档** ⇒ 会话回到侧栏，但台账仍是 `trashed` ⇒ 到期照常真删（不可逆误删）。

⇒ **purge 前必过闸**：归档集合里没有 ⇒ 台账标 `orphaned`，**绝不自动真删**，
交人工确认（面板里的「移除记录」）。

## DSH 0.3.0 兼容（2026-12-14 修复）

DSH 0.2.2-rc.2 起 `webServer.register` 的路由**默认 `auth: "required"`**（升级指南
v0.2.2-rc.2/connection-page-peer），0.3.0 延续。对本插件的两处打击：

1. **脚本通道全灭**：无 cookie 的 token 请求在宿主准入层就被 401（纯文本
   `unauthorized`），根本到不了插件 guard。⇒ 路由显式声明 `auth: "anonymous"`，
   宿主只保留 Host/Origin 栅栏，凭据判定交回插件 guard（token / 宿主 admit /
   Origin 兜底三级，见 `http-guard.js`）。
2. **浏览器通道全灭**：guard 里 `connection.admit(request)` 抛
   `cannot get property "connection.authentication" without inject` —— cordis 新版
   的 traceable 代理会把 `admit` 内部的 `this.authentication` 重定向成**调用方
   fiber** 的服务查找，而本插件 fiber 没有 inject 它。⇒ `rawOf()` 用
   `Symbol.for("cordis.original")` 解包回原始服务实例再调方法（`this` 即服务
   本身，走构造时捕获的字段）。connection 服务取不到时（headless / fiber 解析
   不到）照旧退回 Origin 同源判据。

台账数据（`$DSH_HOME/session-mytrash.json`）全程未受影响；升级后「面板空白、
移入失败」全是门禁 403，不是数据丢失。

## 独立删除能力（本插件自带真删链）

回收站插件自带完整的真删链，**运行时不需要安装或启动任何外部删除插件**：
`package.json` 没有任何 `@deepseek-ai/*` 或第三方删除插件依赖，代码里只在文件头的
MIT 出处说明中提及出处，所有删除动作都通过 DSH 官方服务完成：

- 删会话目录（`sessionPersistence.locate` 定位）；
- 从所有 `workspaceRegistry` 工作区记账摘除、清 pin；
- 删 `session_projcache` 投影缓存记录；
- 关闭该会话拥有的终端；
- 发出 `api-session/removed` 让侧栏立即掉行。

关键修正：

1. `family.js` 按 DSH 0.3.0 的 `observeSession` 形状读
   `projections.values.subagentCatalog`（兼容旧 `projection` 形状），并在 finally
   里通过 `Symbol.dispose` 释放观察 lease —— 子智能体目录发现才能和血统遍历合并。
2. `remove-session.js` 检测会话是否仍 live（`ctx.sessions` / `ctx.agents`）。live
   会话删文件后**保留归档标记**，不再 `unarchiveSession`，避免它掉进「未分组」变成
   删不掉的幽灵（保留到 Host 重启后自然消失）；非 live 会话照常取消归档。
3. 删除时同时 `unpinSession` + 关闭该会话拥有的终端。

因此面板的「立即删除」与到期清理都能独立工作，无需任何外部删除插件。

## DSH 0.4.0 兼容（2026-12-27）

- **去掉私有 API 依赖**：`remove-session.js` 不再调用 JSONL 后端的私有 `sessionPersistence.locate()`，改用公开的 `stat(id).location.path`（`SessionPersistenceSnapshot.location`，0.3.0 起即存在）；定位失败仍 fail-fast，不动任何状态。
- **残留目录清理**：会话记录已先消失时，改用台账新字段 `artifactDirectory`（入站时由公开 location 取得）定位残留目录；仅当目录名等于会话 id 时才删，防止陈旧/异常台账误删别的目录。旧台账没有该字段 ⇒ 按 `not-found` 幂等处理。
- 台账 `sanitizeEntry()` 保留 `artifactDirectory`（缺省空串），版本仍为 2，向后兼容。
- `engines.dsh`：`>=0.3.0-rc.1 <0.5.0-0`；版本 `0.2.2 → 0.2.3`。
- 验证：`node --test test/*.test.mjs` **38/38**（fixtures 改用 `stat().location`，新增 G10d/G10e/G10f）。

## 许可

MIT。本插件的 `remove-session.js` / `family.js` / `http-guard.js` 改编自
**better-dsh-session-deletetool**（MIT，Copyright (c) 2026 陆知辰 Lzcdebear），
各文件头部附完整 MIT 文本与版权行。
