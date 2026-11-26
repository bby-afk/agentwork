/**
 * 未完成工具调用的恢复。
 *
 * 三类场景共用这套逻辑：
 * - 运行中的一步失败或被取消，模型请求了工具但结果没有写进日志；
 * - 进程崩溃后重新加载日志，尾部还有一个未闭合的轮次；
 * - fork 在源会话未闭合的轮次中切分，子会话需要补齐结尾。
 *
 * 恢复只补写“缺失的工具结果 + 生命周期结束标记”，已经闭合的步骤保持原样。
 * 错误结果会明确告诉模型：调用可能已经开始，是否重试由工具语义决定。
 */

import type { ToolCallId, ToolResultMessage } from '../llm/index.ts'
import { textBlock } from '../llm/index.ts'
import { deepFreeze } from './json.ts'
import type { SessionEvent, SessionSeq } from './types.ts'

/** 助手请求了工具，但日志中没有任何开始记录。 */
export const TOOL_NOT_STARTED = 'TOOL_NOT_STARTED'

/** 有开始记录，但没有持久化的完成结果。 */
export const TOOL_OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN'

/**
 * 未闭合轮次的关闭原因。
 * `interrupted` 是崩溃/取消恢复，`forked` 是 fork 切分；两者选择不同的
 * 模型可见措辞和 `turn/end` 原因。
 */
export type OpenTurnCloseCause = { readonly kind: 'interrupted' } | { readonly kind: 'forked' }

/** 模型可见的错误结果文本，按原因区分。 */
const CLOSER_TEXT = {
  interrupted: {
    started: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
  },
  forked: {
    started: 'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted: 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
  },
} as const

/** 构造一条不可变的错误工具结果。 */
function errorResult(
  cause: OpenTurnCloseCause,
  callId: ToolCallId,
  turn: number,
  step: number,
  started: boolean,
  seq: SessionSeq,
  time: number,
  callSeq: SessionSeq | undefined,
): SessionEvent<'tool/result'> {
  const text = CLOSER_TEXT[cause.kind]
  const message: ToolResultMessage = deepFreeze({
    id: `${cause.kind}-tool-result-${callId}-${seq}`,
    role: 'tool',
    toolCallId: callId,
    isError: true,
    source: { kind: 'tool', callId },
    content: [textBlock(started ? text.started : text.notStarted)],
  })
  return {
    type: 'tool/result',
    seq,
    time,
    data: {
      turn,
      step,
      message,
      error: started
        ? { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
        : { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
    },
    surfaceOp: 'append',
    ...(started && callSeq !== undefined ? { sourceEventSeqs: [callSeq] } : {}),
  }
}

/**
 * 跟踪尚未得到结果的助手工具请求。
 *
 * 从所属步骤的起点开始观察事件，在步骤闭合前调用 {@link results}。
 * 这个对象只保留待配对的身份，不保存事件历史。
 */
export class ToolCallRecovery {
  private readonly pendingCalls = new Map<
    ToolCallId,
    { turn: number; step: number; callSeq?: SessionSeq }
  >()
  private last: Pick<SessionEvent, 'seq' | 'time'> | undefined
  private readonly cause: OpenTurnCloseCause

  /**
   * @param cause - 默认按运行中/崩溃恢复处理；fork 构造会传入自己的原因。
   */
  constructor(cause: OpenTurnCloseCause = { kind: 'interrupted' }) {
    this.cause = cause
  }

  /**
   * 消费下一条已提交事件；轮次/步骤边界会清空待配对请求。
   * @param event - 同一会话中按序号递增的事件。
   */
  observe(event: SessionEvent): void {
    this.last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start':
      case 'turn/end':
      case 'step/end':
        this.pendingCalls.clear()
        break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') {
            this.pendingCalls.set(block.id, { turn: event.data.turn, step: event.data.step })
          }
        }
        break
      case 'tool/call': {
        const entry = this.pendingCalls.get(event.data.callId)
        if (entry !== undefined) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data.message.toolCallId
        const entry = this.pendingCalls.get(callId)
        if (event.surfaceOp === 'append' && entry !== undefined
          && entry.turn === event.data.turn && entry.step === event.data.step) {
          this.pendingCalls.delete(callId)
        }
        break
      }
      default:
        // 其他事件不改变待配对请求。
        break
    }
  }

  /**
   * 按 assistant 消息中的顺序构造保守的错误结果，不改变跟踪状态。
   * 序号接在最后一条已观察事件之后，时间复用最后一条事件的时间。
   * @returns 待补写的工具结果；没有未完成的调用时为空数组。
   */
  results(): SessionEvent<'tool/result'>[] {
    if (this.last === undefined) return []
    let seq = this.last.seq + 1
    const time = this.last.time
    const results: SessionEvent<'tool/result'>[] = []
    for (const [callId, { turn, step, callSeq }] of this.pendingCalls) {
      results.push(errorResult(this.cause, callId, turn, step, callSeq !== undefined, seq, time, callSeq))
      seq += 1
    }
    return results
  }
}

/**
 * 为未闭合的尾部轮次构造合成关闭事件。
 *
 * 先补未回答调用的错误结果，再补 `step/end` 和对应原因的 `turn/end`。
 * 如果日志已经平衡（没有未闭合的轮次），返回空数组。
 *
 * @param events - 已加载的持久化日志前缀，可能停在崩溃处。
 * @param cause - 关闭原因，决定结果措辞与 `turn/end` 原因。
 * @returns 应追加在 `events` 之后的合成事件。
 */
export function openTurnClosers(
  events: readonly SessionEvent[],
  cause: OpenTurnCloseCause,
): SessionEvent[] {
  let openTurn: number | null = null
  let openStep: number | null = null
  const recovery = new ToolCallRecovery(cause)
  for (const event of events) {
    recovery.observe(event)
    switch (event.type) {
      case 'turn/start':
        openTurn = event.data.turn
        openStep = null
        break
      case 'turn/end':
        openTurn = null
        openStep = null
        break
      case 'step/start':
        openStep = event.data.step
        break
      case 'step/end':
        openStep = null
        break
      default:
        break
    }
  }

  const last = events.at(-1)
  if (openTurn === null || last === undefined) return []

  const closers: SessionEvent[] = recovery.results()
  let seq = last.seq + closers.length + 1
  const time = last.time

  if (openStep !== null) {
    closers.push({ type: 'step/end', seq, time, data: { turn: openTurn, step: openStep } })
    seq += 1
  }
  closers.push({ type: 'turn/end', seq, time, data: { turn: openTurn, reason: { kind: cause.kind } } })
  return closers
}

/**
 * 崩溃恢复入口：为一个尾部未闭合的持久化日志补齐 `interrupted` 关闭事件。
 * @param events - 可能停在开放轮次中的日志。
 * @returns 应追加的合成事件；日志已平衡时为空数组。
 */
export function interruptedTurnClosers(events: readonly SessionEvent[]): SessionEvent[] {
  return openTurnClosers(events, { kind: 'interrupted' })
}
