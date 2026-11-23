# `session/tool-history.ts` — 工具声明变更投影

## 目的

工具集合可以在会话运行期间变化：`request/header` 记录某一刻的完整声明，
`developer/message` 记录新增（`tool-addition`）或删除（`tool-removal`）。这个投影把
两类事件折叠成一条可回放的声明序列，供请求构造和 UI 使用。

## 规则

- 遇到 `request/header` 时缓存该 `seq` 的工具定义，并把它设为当前活动集合。
- 以下情况开启新的声明序列，重置基线与更新列表：
  - 第一次遇到 header；
  - `reason === 'series'` 或 `startsSeries === true`；
  - 同名工具换了定义（不能再复用前缀）。
- `developer/message` 中的 `tool-addition` 必须能通过 `headerSeq` 找到定义；
  找不到时 `apply()` 抛错。
- `snapshot()` 返回基线与按顺序记录的新增；如果活动集合与可用集合不一致（老日志
  只有 header、没有变更消息），回退为“当前 header 的工具，无更新”。

## 当前状态

`runTurn` 目前不发送 `developer/message`，因此这条投影只有测试和未来 UI 使用。
如果确定不需要运行期工具变更通知，可以删除 `tool-history.ts`、`developer/message`
事件以及 `Session` 中的 `headerSeq` 校验，进一步缩小实现。
