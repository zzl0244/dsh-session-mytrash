# v1 测试归档（2026-11-12）

这 6 个文件是 **v1 时期**的测试，断言的是 v1 的 API 与行为。v2 落地后它们有 16 处断言必然失败，
原因全部是 **v2 有意改掉的行为**，不是回归：

| 失败断言 | v2 为什么不同 |
|---|---|
| 同源门禁：无 Origin 头 ⇒ 放行 | v1 的**缺陷本身**（外部评审 B-2）。v2 改为：无 cookie 一律 401 |
| 注册 7 条路由 / 7 条路由都注册了 | v2 是 12 条路径 |
| 家族：catalog 里的孩子 ⇒ `subagent` | v2 按 `header.origin` 定性 ⇒ `derived`（G8：自动清理不删派生会话） |
| `listTrash()` 返回数组 | v2 返回 `{ok, entries, nativeArchived, config, now}`（面板要 config 与原生归档对照） |
| pending 轮询 / 入站幂等 / 还原 / 真删 / activity 抛错 | v2 改了状态机与语义：未知会话丢弃、排队超时标注、父先删保护、orphan 重新入站、探针异常按「忙」处理 |

**保留它们是为了留痕**，不是要跑。v2 的门是同目录上一层的 `v2-regression.test.mjs` +
`v2-contract.test.mjs` + `v21-regression.test.mjs`（共 27 项，`node --test "tests/*.test.mjs"`）。
