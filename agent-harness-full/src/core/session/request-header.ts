/**
 * 请求头的规范化、比较与折叠。
 *
 * 循环每次在真正发请求前写入一条完整的 `request/header` 快照；任何一个
 * 历史请求都可以由日志中最近一条快照重建。这个文件同时给循环提供
 * “这次请求头是否变化”的判断，避免写入重复快照。
 */

import type { ToolSchema } from '../llm/index.ts'
import type { EpochHeader, ServerToolEcho, SessionEvent } from './types.ts'

/**
 * 把请求头规范化为唯一表示：空工具列表变成缺省字段。
 * 写入、折叠和比较都使用这一种表示。
 * @param header - 待规范化的请求头（不会修改入参）。
 * @returns 规范化后的请求头。
 */
export function canonicalHeader(header: EpochHeader): EpochHeader {
  if (header.tools === undefined || header.tools.length === 0) {
    return { config: header.config }
  }
  return { config: header.config, tools: header.tools }
}

/** 按规范 JSON 比较两个工具声明。 */
function sameSchema(a: ToolSchema, b: ToolSchema): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * 比较两个规范化请求头。
 * @param a - 一个请求头。
 * @param b - 另一个请求头。
 * @returns 调用配置与工具声明（按顺序）完全一致时为 true。
 */
export function headerEquals(a: EpochHeader, b: EpochHeader): boolean {
  if (JSON.stringify(a.config) !== JSON.stringify(b.config)) return false
  const at = a.tools ?? []
  const bt = b.tools ?? []
  return at.length === bt.length && at.every((tool, index) => sameSchema(tool, bt[index] as ToolSchema))
}

/**
 * 把日志中的请求头快照折叠成当前生效的请求头。
 * @param events - 按日志顺序排列的事件，可以是任意前缀。
 * @param from - 之前已经折叠出的状态，用于增量续折。
 * @returns 最近一条快照的规范化结果；日志中没有请求头时为 undefined。
 */
export function foldRequestHeader(
  events: readonly SessionEvent[],
  from?: EpochHeader,
): EpochHeader | undefined {
  let state = from
  for (const event of events) {
    if (event.type === 'request/header') state = canonicalHeader(event.data.header)
  }
  return state
}

/**
 * 折叠所有压缩时抢救出的服务端工具回显。
 * 按 messageId 去重（后写的胜），按原消息序号排序，保证多次压缩累积且不重复。
 * @param events - 按日志顺序排列的事件。
 * @returns 去重排序后的回显列表。
 */
export function foldServerToolEcho(events: readonly SessionEvent[]): readonly ServerToolEcho[] {
  const byId = new Map<string, ServerToolEcho>()
  for (const event of events) {
    if (event.type !== 'request/header' || event.data.serverToolEcho === undefined) continue
    for (const echo of event.data.serverToolEcho) byId.set(echo.messageId, echo)
  }
  return [...byId.values()].sort((a, b) => a.sourceSeq - b.sourceSeq)
}
