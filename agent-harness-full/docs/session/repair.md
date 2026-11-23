# `session/repair.ts` — 未完成调用的恢复

## 场景

1. 运行中的一步失败或被取消，模型请求了工具但没有结果写入日志；
2. 进程崩溃后重新加载日志，尾部还有未闭合的轮次；
3. fork 在源会话未闭合的轮次中切分，子会话需要补齐结尾。

## `ToolCallRecovery`

从步骤起点开始按顺序 `observe()` 事件，维护“已请求但未回答”的调用集合：

- `assistant/message` 中的每个 `tool-call` 进入待配对集合；
- `tool/call` 记录调用事件序号；
- 同轮次、同步骤的 append `tool/result` 删除配对；
- `turn/start`、`turn/end`、`step/end` 清空集合。

`results()` 按 assistant 消息中的顺序构造错误结果，不改变跟踪状态。结果序号接在
最后一条已观察事件之后，时间复用最后一条事件的时间。

## 错误码

| 情况 | code | 含义 |
|---|---|---|
| 只有 assistant 请求，没有 `tool/call` | `TOOL_NOT_STARTED` | 调用未开始，可以安全重试 |
| 有 `tool/call`，没有结果 | `TOOL_OUTCOME_UNKNOWN` | 可能已产生副作用，重试前先核对 |

两种措辞都明确告诉模型：只读或幂等操作才直接重试，有副作用的先验证外部状态。

## `openTurnClosers(events, cause)`

扫描整个日志，找到未闭合的轮次和步骤，返回应追加的事件：

1. 未回答调用的 `tool/result`；
2. 如果步骤未闭合，补 `step/end`；
3. 补 `turn/end`，原因为 `interrupted` 或 `forked`。

日志已经平衡时返回空数组。`interruptedTurnClosers()` 是 `interrupted` 原因的快捷方式，
被 `Session.closeOpenTurn()` 和 `SessionStore.resume()` 使用；`fork.ts` 使用 `forked`
原因，措辞会提示“父会话可能在 fork 点之后完成了该调用”。
