# `session/surface.ts` — 消息面投影

## 模型

日志是事实来源；消息面是日志中“会产生模型消息”的事件的有序视图。

- `nodes`：当前可见事件的 `seq` 列表，按模型可见顺序排列。
- `messages`：与 `nodes` 一一对应的消息对象。
- `replaceGeneration` / `contentGeneration`：替换次数与内容变化次数，供 UI 做增量刷新。

## 两种操作

| 操作 | 语义 |
|---|---|
| `'append'` | 把当前事件追加到消息面末尾；空内容不产生节点 |
| `{ op: 'replace', startSeq, endSeq }` | 用当前事件遮蔽消息面上的闭区间；被遮蔽事件仍留在日志里 |

## 校验

`validate()` 在提交前运行，失败不会改变消息面：

- 只有 `SURFACE_EVENT_TYPES` 能带 `surfaceOp` / `sourceEventSeqs`；
- 消息面事件必须带 `surfaceOp`；
- 替换区间必须指向更早的事件，且 `startSeq` / `endSeq` 都还在当前消息面中；
- `sourceEventSeqs` 必须非空、无重复、全部早于当前事件，并覆盖全部被遮蔽节点；
- `assistant/message` 不允许携带 `sourceEventSeqs`。

## 派生

`deriveEventMessage()` 决定每条事件产生什么消息：

- `system/message` / `developer/message` 为空时返回 `undefined`（空系统节点用来清除提示词）；
- `user/message`、`assistant/message`、`tool/result` 原样投影；
- 其他事件不进入消息面。

`foldSurface(events)` 用同一套 `validate` + `apply` 离线重建消息面。
