/**
 * 日志写入前的 JSON 校验与冻结。
 *
 * 事件必须是可无损写入 JSON 的值：不可序列化的值在追加时就拒绝，
 * 而不是等到持久化或回放时才暴露。写入后再递归冻结，调用方拿到的
 * 引用无法改动日志。
 */

/** JSON 值。 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

/**
 * 通过一次 JSON 往返校验值并得到独立副本。
 * @param value - 待写入日志的值。
 * @returns 深拷贝；值不可序列化（BigInt、循环引用、函数等）时返回 undefined。
 */
export function snapshotJsonValue<T>(value: T): T | undefined {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    return undefined
  }
  if (text === undefined) return undefined
  return JSON.parse(text) as T
}

/**
 * 递归冻结对象，避免日志被外部引用改写。
 * @param value - 待冻结的值。
 * @returns 同一个值，类型不变。
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

/**
 * 无法序列化时的统一报错文本。
 * @param what - 正在写入的内容。
 * @returns 可直接抛出的错误。
 */
export function notJsonError(what: string): Error {
  return new TypeError(`${what} 必须是可无损序列化为 JSON 的值`)
}
