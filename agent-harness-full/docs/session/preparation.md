# `session/preparation.ts` — 未发布会话的准备包装

## 目的

提供方可能持有缓存或资源，需要在“会话尚未发布”时释放；发布后这些状态可能已经被
消费，此时释放回调可以什么也不做。

## API

| 名字 | 说明 |
|---|---|
| `SessionPreparation.create(session, options?)` | 包装一个尚未发布的会话 |
| `preparation.session` | 被包装的会话 |
| `[Symbol.dispose]()` | 同步、幂等地调用 `options.release` |

`SessionStore.prepare(options)` 接受可选的 `release`，创建准备对象；
`SessionStore.publish(preparation)` 把会话放进注册表。未发布就离开作用域时，
`using` 会触发释放。

## 当前状态

`SessionStore.create()` 走 `prepare` + `publish`，但没有调用方提供 `release` 回调，
因此释放路径目前是空操作。保留这个包装是为了保持“准备 → 发布”的生命周期边界；
如果确认不需要，可以连同 `SessionPreparation` 和 `prepare()` 一起删除，改为直接
`Session.create()` 后入表。
