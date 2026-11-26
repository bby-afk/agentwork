# `session/known-event-types.ts` — 事件词汇表

## 内容

- `KNOWN_SESSION_EVENT_TYPES`：当前构建认识的 13 种事件类型。
- `SURFACE_EVENT_TYPES`：会进入模型消息面的 5 种类型
  （system / developer / user / assistant / tool-result）。

## 为什么需要

读取持久化日志时，遇到不在集合里的事件类型，除非该事件带 `ignorable: true`，
否则必须拒绝重建。一个不认识的必需事件可能改变整段日志的解释方式，静默跳过会
得到一个错误的会话。

## 扩展

`SessionEventMap` 支持声明合并，插件可以新增事件类型；新增后要把类型名加入
`KNOWN_SESSION_EVENT_TYPES`，并根据是否需要模型可见把它们加入
`SURFACE_EVENT_TYPES`。外部插件事件如果不影响重建，应携带 `ignorable: true`。

流式中断保文本与压缩保留服务端签名都**没有新增事件类型**（仍是 13 / 5 种）：
前者在 `assistant/message` 上加可选 `partial` 标记，后者把回显挂在
`request/header` 的可选 `serverToolEcho` 字段。两者都只扩展既有 payload。
