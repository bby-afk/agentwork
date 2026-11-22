# `session/json.ts` — 无损 JSON 与冻结

## `snapshotJsonValue(value)`

通过一次 `JSON.stringify` → `JSON.parse` 往返：

- 得到与调用方引用无关的深拷贝；
- 不可序列化的值（BigInt、循环引用、函数等）返回 `undefined`；
- `append()` 用返回值判断负载是否可写入日志，失败时抛 `notJsonError()`。

注意 JSON 语义：`undefined` 对象字段会被丢弃，数组中的 `undefined` 会变成 `null`，
`NaN` / `Infinity` 会变成 `null`。事件负载应只用普通 JSON 值。

## `deepFreeze(value)`

递归 `Object.freeze`，保证调用方拿到的日志引用无法改写已提交事件。已经冻结的值
直接返回，避免重复遍历。

## `notJsonError(what)`

统一的 `TypeError` 文本：`"<what> 必须是可无损序列化为 JSON 的值"`。

## 边界

没有实现上游的 `isJsonValue` 深度校验、品牌化序号或大整数处理；JSON 往返足以覆盖
当前 13 种事件的负载。
