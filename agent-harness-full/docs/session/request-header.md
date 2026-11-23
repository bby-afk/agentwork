# `session/request-header.ts` — 请求头

## 记录什么

`request/header` 存一次模型请求的完整信封：`config`（provider、model、采样参数）
和 `tools`（工具声明）。系统提示词不在这里，它是消息面的 `system/message`。

## 三个函数

| 名字 | 说明 |
|---|---|
| `canonicalHeader(header)` | 空工具列表归一为缺省字段，写入、比较、折叠共用这一种表示 |
| `headerEquals(a, b)` | 按顺序比较 config 与每个工具声明的规范 JSON |
| `foldRequestHeader(events, from?)` | 从任意事件前缀折叠出最近一次请求头；支持增量续折 |

## 循环怎么用

`runTurn` 每轮根据当前 `agent.config` 和 `agent.registry.schemas()` 重新计算 header：

- 第一次请求写 `reason: 'initial'`；
- header 发生变化写 `reason: 'change'`；
- 未变化则不重复写入，本次请求直接复用上一份 header。

因此中途注册/注销工具会被下一轮请求看到，并留下一条 `change` 快照。

## 当前边界

`RequestHeaderReason` 定义了 `resume` 和 `series`，但最小循环不会产生它们；也还没有
`request/context`（contextWindow、systemPromptUpdate 等路由元数据）。
