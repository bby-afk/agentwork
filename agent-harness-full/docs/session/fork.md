# `session/fork.ts` — fork 种子

## `buildForkSeed(events, boundary)`

复制源日志 `[0, boundary]` 的闭区间前缀，然后：

1. 在 `boundary + 1` 追加 `session/end-seed`，标记继承前缀的结束；
2. 调用 `openTurnClosers(prefix, { kind: 'forked' })` 关闭前缀中可能未闭合的轮次。

返回的数组可以直接作为 `Session.create({ seed, inheritedEventCount })` 的事件输入；
`inheritedEventCount` 是继承前缀的长度（`boundary + 1`），不含合成收尾事件。

## 语义

- fork 只复制前缀，父会话在 `boundary` 之后发生的事件不会进入子会话。
- 已闭合的轮次和步骤保持原样，只补开放尾部。
- 如果前缀中的 assistant 消息请求了工具但没有结果，子会话会得到
  `TOOL_NOT_STARTED` 或 `TOOL_OUTCOME_UNKNOWN` 的错误结果；措辞提示父会话可能在
  fork 点之后完成了调用。
- `boundary` 必须是源日志中已存在的事件序号；空会话不能 fork。

## 当前边界

`SessionStore.fork()` 只支持内存中的源会话，并在复制后直接发布子会话。没有实现
持久化分支、分支元数据或跨进程 fork。
