# `session/index.ts` — 会话日志与注册表

## 职责

- `Session`：创建、追加、校验、派生、快照、恢复、收尾。
- `SessionStore`：内存注册表的创建/准备/发布/查找/恢复/fork。

## 写入路径

`append()` 只做三件事：构造带 `seq` / `time` 的事件、调用私有 `commit()`、返回事件。
`commit()` 按顺序执行：

1. 校验 `seq` 等于当前日志长度；
2. 校验消息面定位信息（`surfaceOp` / `sourceEventSeqs`）；
3. 校验 `developer/message` 的工具新增引用；
4. 校验 `tool/result` 的失败身份只出现在失败结果上；
5. 递归冻结、入日志、更新消息面。

任何一步抛错都不会改变日志或派生状态。`append` 与恢复收尾共用这条路径。

## 恢复与收尾

| 入口 | 行为 |
|---|---|
| `Session.restore(snapshot)` | 严格重建，不追加事件；适合只读检查 |
| `Session.closeOpenTurn()` | 为开放尾部补工具错误结果、`step/end`、`interrupted` 的 `turn/end`；平衡日志返回 `[]` |
| `SessionStore.resume(snapshot)` | `restore` + `closeOpenTurn` + 发布；恢复后继续运行应使用它 |

`Agent` 的 `runTurn` 在开始前也会调用 `closeOpenTurn()` 兜底。正常运行的循环在
`finally` 中补 `step/end`，在末尾写 `turn/end`，所以平衡会话不会被重复收尾。

## 结束与 fork

- `end(reason)` 写 `session/end`，之后 `append` 一律拒绝。
- `SessionStore.fork(source, boundary)` 复制闭区间前缀，交给 `buildForkSeed` 追加
  继承标记与 `forked` 收尾，再把子会话发布到注册表。

## 注意

- 消息面事件（system/developer/user/assistant/tool-result）必须带 `surfaceOp`；
  非消息面事件禁止携带。
- `SessionStore` 不负责磁盘持久化；持久化是 `snapshot()` 与 `resume()` 之间的调用方职责。
