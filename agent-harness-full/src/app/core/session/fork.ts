/**
 * fork 种子构造。
 *
 * fork 复制源会话的一个闭区间前缀，写入继承标记，并把源会话中未闭合的
 * 尾部轮次补齐。已经闭合的步骤和轮次保持原样。
 */

import { openTurnClosers } from './repair.ts'
import type { SessionEvent, SessionSeq } from './types.ts'

/**
 * 复制一个闭区间事件前缀，标记继承位置，并用 fork 专用结果补齐开放尾部。
 *
 * @param events - 源日志，序号从 0 连续递增。
 * @param boundary - 子会话继承到的源事件序号（含）。
 * @returns 复制的前缀事件，后接继承标记与合成关闭事件。
 */
export function buildForkSeed(events: readonly SessionEvent[], boundary: SessionSeq): SessionEvent[] {
  const prefix = events.slice(0, boundary + 1)
  const boundaryEvent = prefix[boundary]
  if (boundaryEvent === undefined) {
    throw new Error(`fork 边界 ${boundary} 不是源日志中已存在的事件`)
  }
  prefix.push({
    type: 'session/end-seed',
    seq: boundary + 1,
    time: boundaryEvent.time,
    data: { inherited: true },
  })
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }))
}
