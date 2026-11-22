# `core/session`

一个会话就是一条追加式、不可变的 `SessionEvent` 日志。消息历史、请求头、工具声明
都从日志派生，日志是唯一事实源。

## 生命周期

```text
Session.create(seed?) → append(...) → deriveMessages()
        │                    │
        │                    └→ snapshot() → SessionStore.resume() / Session.restore()
        │
        └→ SessionStore.fork(source, boundary) → buildForkSeed(...)
```

- `append(type, data, intent?)`：负载先做无损 JSON 往返，校验消息面定位信息，
  冻结后提交；失败不会改变日志或派生状态。
- `deriveMessages()`：按消息面顺序返回历史；每次返回新数组，消息本身不可变。
- `snapshot()`：导出可持久化的元数据与全部事件。
- `restore(snapshot)`：严格重建，不修改事件；适合只读回放。
- `closeOpenTurn()`：关闭崩溃遗留的开放轮次，补工具错误结果、`step/end` 和
  `interrupted` 的 `turn/end`；平衡日志返回空数组。
- `SessionStore.resume(snapshot)`：`restore` + `closeOpenTurn` + 发布，给恢复后继续
  运行的调用方使用。
- `SessionStore.fork(source, boundary)`：复制闭区间前缀，写 `session/end-seed`，
  用 `forked` 原因补齐开放尾部。

## 文件

| 文件 | 职责 |
|---|---|
| [`index.ts`](index.ts) | `Session`、`SessionStore`、事件提交与生命周期 |
| [`types.ts`](types.ts) | 事件映射、消息面类型、快照类型 |
| [`surface.ts`](surface.ts) | 消息面投影：append / replace、校验与派生 |
| [`repair.ts`](repair.ts) | `ToolCallRecovery`、开放轮次收尾 |
| [`fork.ts`](fork.ts) | fork 种子构造 |
| [`preparation.ts`](preparation.ts) | 未发布会话的准备/释放包装 |
| [`request-header.ts`](request-header.ts) | 请求头规范化、比较与折叠 |
| [`tool-history.ts`](tool-history.ts) | 工具声明变更投影 |
| [`known-event-types.ts`](known-event-types.ts) | 当前构建认识的事件词汇表 |
| [`json.ts`](json.ts) | 无损 JSON 校验与递归冻结 |

逐文件说明在 [`docs/session`](../../../docs/session/)。

## 与生产实现的差别

当前词汇表保留 13 种事件；上游的投影注册表、持久化、seq 区间、插件记录、
`request/context`、`assistant/attempt`、压缩与 subagent 事件都没有实现。
`SessionStore` 只是内存注册表；持久化由调用方通过快照完成。
