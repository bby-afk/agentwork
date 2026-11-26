# `session/types.ts` — 事件协议

## 结构

`SessionEventMap` 是事件类型到负载的唯一映射；`SessionEvent<T>` 用 `type` 做判别
联合，`switch (event.type)` 可以直接收窄 `event.data`。

| 家族 | 事件 |
|---|---|
| 轮次/步骤 | `turn/start`、`turn/end`、`step/start`、`step/end` |
| 消息面 | `system/message`、`developer/message`、`user/message`、`assistant/message`、`tool/result` |
| 工具 | `tool/call` |
| 请求 | `request/header` |
| 生命周期 | `session/end`、`session/end-seed` |

## 关键类型

- `TurnEndReasonMap`：`completed` / `aborted` / `blocked` / `error` / `max-rounds` /
  `interrupted` / `forked`；通过声明合并可以扩展。
- `SessionEvent`：不可变事件；消息面事件额外带 `surfaceOp`，可选
  `sourceEventSeqs`；非消息面事件禁止带这两个字段。
- `assistant/message` 的负载带可选 `usage?: TokenUsage`（本次响应的输入/输出 token）
  与 `partial?: true`（流式中断后落下的部分回答）。两者都是既有事件的可选字段，
  不新增事件类型，保存/恢复后仍保留。
- `ServerToolEcho`：压缩时被遮蔽的服务端工具回显，含完整原 `AssistantMessage`、
  原序号与遮蔽事件序号；挂在 `request/header` 的可选 `serverToolEcho` 字段，
  不进入消息面，请求前由 `rehydrateServerToolEcho` 插回。
- `SurfaceOp`：`'append'` 或 `{ op: 'replace', startSeq, endSeq }`。
- `SessionSnapshot`：版本、元数据、`inheritedEventCount` 与全部事件。

## 约束

- `seq` 从 0 连续递增，等于事件在日志中的下标。
- `time` 是 Unix 毫秒。
- `ignorable?: true` 表示读取方可以安全跳过；不认识的必需事件必须拒绝重建。
- 快照的 `version` 与 `SESSION_FORMAT_VERSION` 不一致时拒绝恢复。
