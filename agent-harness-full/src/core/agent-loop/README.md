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
| `RunTurnOptions` | 可覆盖 `maxRounds`、传入 `AbortSignal`、流式回调 `onDelta`、思考回调 `onReasoning` 与压缩策略 `compaction`（`false` 可关闭） |
| `RunTurnStatus` | `completed` / `max-rounds` / `aborted` / `error` |

## 失败与恢复语义

- **可恢复的工具问题**（未注册、权限拒绝、参数不是 JSON 对象、工具抛错）都会变成
  `isError: true` 的 `tool/result` 回灌给模型，不终止轮次。
- **模型请求失败或取消**才会终止整轮。
- 步骤无论正常结束、取消还是抛错，`finally` 都会补齐未回答的工具调用并追加
  `step/end`；`turn/end` 记录最终原因。
- 开始前会调用 `session.closeOpenTurn()`，恢复日志中崩溃遗留的开放轮次会先被闭合。
- 每次请求前检查上下文预算，超限时用 `compactIfNeeded` 追加一条 `surfaceOp: replace` 的
  摘要消息遮蔽旧节点；原始事件不删，`/events` 仍可查。响应里的 `usage.inputTokens`
  既参与预算判断，也会作为可选 `usage` 字段写进 `assistant/message` 事件，
  供界面显示输入/输出 token；这是既有事件 payload 的可选扩展，不新增事件类型。

## 与生产实现的差别

- 工具默认串行；`parallelTools: true` 时同一条消息里的调用并行执行，`tool/call` 与
  `tool/result` 仍按模型顺序写入。单次工具有 `toolTimeoutMs`（默认 30 秒，0 关闭）
  硬超时，超时回灌 `TOOL_TIMEOUT` 错误结果；它不能终止工具内部的 I/O。
  上游还有批量执行器与审批流程，这里没有。
- 流式文本增量经 `onDelta` 透传，正常完成时只写一条完整 `assistant/message`；
  若流式中途断网/超时/取消，`finally` 会把已吐出的增量落成一条带 `partial: true` 的
  `assistant/message`，避免整段回答丢失。仍没有 `assistant/attempt`、逐分片事件、
  重试或 `request/context`。
- 压缩时若被遮蔽的 assistant 消息带 DeepSeek 服务端工具回显（`serverToolCalls` /
  `annotations`），会采集到 `request/header.serverToolEcho`；每次请求前
  `rehydrateServerToolEcho` 把它们插回消息数组，让签名/引用原样回传。
- 持久化仍靠显式 `/save` 快照；`kill -9` 会丢掉上次保存以来的全部内容。
- 没有常驻循环、inbox、`followup`/`steer`/`inject` 或跨轮次唤醒。
