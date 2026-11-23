/**
 * 会话日志之上的消息面投影。
 *
 * 日志是唯一事实来源；消息面是日志中“会产生模型消息”的那部分事件的
 * 有序视图。`append` 把节点加到末尾，`replace` 用新节点遮蔽一个闭区间，
 * 但被遮蔽的原始事件仍留在日志里。
 *
 * 这个模块不依赖 Node API，便于以后在浏览器或 Worker 中复用。
 */

import type { Message } from '../llm/index.ts'
import { SURFACE_EVENT_TYPES } from './known-event-types.ts'
import type {
  SessionEvent,
  SessionSeq,
  SurfaceEvent,
  SurfaceOp,
} from './types.ts'
import { messageText } from '../llm/index.ts'

/** 消息面的一次只读快照。 */
export interface SessionSurface {
  /** 当前消息面的节点，按模型可见顺序排列。 */
  readonly nodes: readonly SessionSeq[]
  /** 与 `nodes` 一一对应的消息。 */
  readonly messages: readonly Message[]
  /** 发生替换的次数。 */
  readonly replaceGeneration: number
  /** 内容变化的次数（追加或替换都会增加）。 */
  readonly contentGeneration: number
}

/**
 * 事件类型是否可以进入消息面。
 * @param type - 事件类型。
 * @returns 是 system/developer/user/assistant/tool-result 之一时为 true。
 */
export function isSurfaceEligibleType(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/**
 * 把事件收窄为带 `surfaceOp` 的消息面事件。
 * @param event - 待判断的事件。
 * @returns 同时满足类型与标记要求时为 true。
 */
export function isSurfaceEvent(event: SessionEvent): event is SurfaceEvent {
  if (!isSurfaceEligibleType(event.type)) return false
  return event.surfaceOp !== undefined
}

/**
 * 从一条消息面事件派生模型消息。
 * @param event - 任意日志事件。
 * @returns 该事件产生的消息；纯日志事件或空内容节点返回 undefined。
 */
export function deriveEventMessage(event: SessionEvent): Message | undefined {
  switch (event.type) {
    case 'system/message':
      // 空的系统节点不产生消息，清除提示词要用已记录的空替换事件。
      return messageText(event.data.message).length === 0 ? undefined : event.data.message
    case 'developer/message':
      return event.data.message.content.length === 0 ? undefined : event.data.message
    case 'user/message':
      return event.data
    case 'assistant/message':
      return event.data.message
    case 'tool/result':
      return event.data.message
    default:
      // SessionEventMap 可通过声明合并扩展；其余事件不进入消息面。
      return undefined
  }
}

/** 判断运行时值是否为非负安全整数序号。 */
function isEventSeq(value: unknown): value is SessionSeq {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && !Object.is(value, -0)
}

/** 判断是否为精确的替换操作对象。 */
function isReplaceOp(value: object): value is Extract<SurfaceOp, { op: 'replace' }> {
  const op = value as Record<string, unknown>
  return Object.keys(op).length === 3
    && Object.hasOwn(op, 'op')
    && Object.hasOwn(op, 'startSeq')
    && Object.hasOwn(op, 'endSeq')
    && op['op'] === 'replace'
    && isEventSeq(op['startSeq'])
    && isEventSeq(op['endSeq'])
}

/**
 * 消息面的增量管理器。
 *
 * Session 在提交事件前调用 {@link validate}，提交后调用 {@link apply}；
 * 离线重建可以直接对事件序列依次 apply。
 */
export class SurfaceManager {
  private readonly nodes: SessionSeq[] = []
  private readonly messages = new Map<SessionSeq, Message>()
  private replaceGeneration = 0
  private contentGeneration = 0

  /**
   * 校验一个待提交事件的定位信息，不改变当前状态。
   * @param event - 待提交的完整事件（已分配 seq）。
   * @throws 事件类型与标记不匹配、替换区间不存在或来源引用不完整时抛错。
   */
  validate(event: SessionEvent): void {
    const raw: { surfaceOp?: unknown; sourceEventSeqs?: unknown } = event
    if (!isSurfaceEligibleType(event.type)) {
      if (raw.surfaceOp !== undefined) {
        throw new Error(`事件 "${event.type}" 不能进入消息面，因此不能携带 surfaceOp`)
      }
      if (raw.sourceEventSeqs !== undefined) {
        throw new Error(`事件 "${event.type}" 不能进入消息面，因此不能携带 sourceEventSeqs`)
      }
      return
    }

    const op = raw.surfaceOp
    if (op === undefined) {
      throw new Error(`消息面事件 "${event.type}" 必须携带 surfaceOp`)
    }
    if (op !== 'append' && (op === null || typeof op !== 'object' || Array.isArray(op) || !isReplaceOp(op))) {
      throw new Error(`消息面事件 "${event.type}" 的 surfaceOp 不合法`)
    }
    if (op !== 'append' && (op.startSeq >= event.seq || op.endSeq >= event.seq)) {
      throw new Error(`消息面替换必须引用更早的事件：startSeq=${op.startSeq}, endSeq=${op.endSeq}, seq=${event.seq}`)
    }

    this.assertSourceEventReferences(event)
    if (op === 'append') return

    const startIdx = this.nodes.indexOf(op.startSeq)
    if (startIdx === -1) throw new Error(`消息面替换：startSeq ${op.startSeq} 不在当前消息面中`)
    const endIdx = this.nodes.indexOf(op.endSeq)
    if (endIdx === -1) throw new Error(`消息面替换：endSeq ${op.endSeq} 不在当前消息面中`)
    if (startIdx > endIdx) throw new Error('消息面替换：startSeq 必须不晚于 endSeq')

    const shadowed = this.nodes.slice(startIdx, endIdx + 1)
    const sources = new Set(raw.sourceEventSeqs as readonly SessionSeq[] | undefined ?? [])
    const missing = shadowed.filter(seq => !sources.has(seq))
    if (missing.length > 0) {
      throw new Error(`消息面替换：sourceEventSeqs 必须覆盖全部被遮蔽节点，缺少 ${missing.join(', ')}`)
    }
  }

  /**
   * 应用一条已经校验过的事件。
   * @param event - 已提交到日志的消息面事件。
   */
  apply(event: SessionEvent): void {
    if (!isSurfaceEvent(event)) return
    const message = deriveEventMessage(event)

    if (event.surfaceOp === 'append') {
      if (message === undefined) return
      this.nodes.push(event.seq)
      this.messages.set(event.seq, message)
      this.contentGeneration += 1
      return
    }

    const startIdx = this.nodes.indexOf(event.surfaceOp.startSeq)
    const endIdx = this.nodes.indexOf(event.surfaceOp.endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      throw new Error('消息面替换指向了不存在的区间')
    }

    for (const seq of this.nodes.slice(startIdx, endIdx + 1)) this.messages.delete(seq)
    this.nodes.splice(startIdx, endIdx - startIdx + 1, ...(message === undefined ? [] : [event.seq]))
    if (message !== undefined) this.messages.set(event.seq, message)
    this.replaceGeneration += 1
    this.contentGeneration += 1
  }

  /** 当前消息面的只读快照。 */
  snapshot(): SessionSurface {
    return {
      nodes: [...this.nodes],
      messages: this.deriveMessages(),
      replaceGeneration: this.replaceGeneration,
      contentGeneration: this.contentGeneration,
    }
  }

  /**
   * 按消息面顺序派生模型历史。
   * @returns 每次调用都返回新的数组；消息本身是不可变引用。
   */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const seq of this.nodes) {
      const message = this.messages.get(seq)
      if (message !== undefined) messages.push(message)
    }
    return messages
  }

  /** 校验来源事件引用：非空、无重复、必须指向更早的事件。 */
  private assertSourceEventReferences(event: SessionEvent): void {
    const raw: unknown = event.sourceEventSeqs
    if (event.type === 'assistant/message' && raw !== undefined) {
      throw new Error('assistant/message 内嵌模型流，不能携带 sourceEventSeqs')
    }
    if (raw === undefined) return
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('sourceEventSeqs 必须是非空数组')
    }
    const seen = new Set<SessionSeq>()
    for (const source of raw) {
      if (!isEventSeq(source)) throw new Error('sourceEventSeqs 必须是非负安全整数')
      if (source >= event.seq) {
        throw new Error(`sourceEventSeqs 必须引用更早的事件：${source} >= ${event.seq}`)
      }
      if (seen.has(source)) throw new Error(`sourceEventSeqs 不能包含重复项：${source}`)
      seen.add(source)
    }
  }
}

/**
 * 离线重建消息面。
 * @param events - 按日志顺序排列的事件。
 * @returns 重建后的消息面快照。
 */
export function foldSurface(events: readonly SessionEvent[]): SessionSurface {
  const manager = new SurfaceManager()
  for (const event of events) {
    manager.validate(event)
    manager.apply(event)
  }
  return manager.snapshot()
}
