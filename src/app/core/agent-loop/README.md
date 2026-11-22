# `core/agent-loop`

一次 `runTurn` 就是一轮完整的 ReAct 处理：

1. 追加 `turn/start`，写入系统提示词（首次）和用户消息；
2. 把从日志派生的历史与工具声明发给模型；
3. 追加 `assistant/message`；
4. 模型没有请求工具 → `step/end`、`turn/end(completed)`；
5. 否则逐个追加 `tool/call`、执行工具、追加 `tool/result`，进入下一轮；
6. 达到 `maxRounds`、被取消或模型请求失败时结束，并在 `finally` 中闭合步骤。

## 公开 API

| 名字 | 说明 |
|---|---|
| `runTurn(agent, input, llm, options?)` | 执行一轮；返回 `RunTurnResult` |
| `RunTurnOptions` | 可覆盖 `maxRounds`，传入 `AbortSignal` |
| `RunTurnStatus` | `completed` / `max-rounds` / `aborted` / `error` |

## 失败与恢复语义

- **可恢复的工具问题**（未注册、权限拒绝、参数不是 JSON 对象、工具抛错）都会变成
  `isError: true` 的 `tool/result` 回灌给模型，不终止轮次。
- **模型请求失败或取消**才会终止整轮。
- 步骤无论正常结束、取消还是抛错，`finally` 都会补齐未回答的工具调用并追加
  `step/end`；`turn/end` 记录最终原因。
- 开始前会调用 `session.closeOpenTurn()`，恢复日志中崩溃遗留的开放轮次会先被闭合。

## 与生产实现的差别

- 工具按模型顺序串行执行；上游是批量执行器，默认最多 10 路并发并保持结果顺序。
- 非流式响应；没有 `assistant/attempt`、流分片、重试或 `request/context`。
- 没有常驻循环、inbox、`followup`/`steer`/`inject` 或跨轮次唤醒。
