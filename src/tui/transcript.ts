/**
 * 事件日志 → TUI 条目投影。
 *
 * TUI 不自己记账：会话事件日志是唯一事实源，屏幕只是它的一次投影。
 * `tool/call` 在工具执行前就落库，所以先渲染成运行中的 `●`，等
 * `tool/result` 到达再翻成带耗时的 `▶`——耗时直接取两条事件的 time 差。
 */

import { messageText } from '../app/core/llm/index.ts'
import type { SessionEvent } from '../app/core/session/index.ts'

/** 屏幕上的一个条目。 */
export type TuiEntry =
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'answer'; readonly text: string }
  | {
      readonly kind: 'tool'
      readonly callId: string
      readonly name: string
      readonly args: string
      readonly startedAt: number
      /** null 表示仍在执行。 */
      readonly endedAt: number | null
      readonly isError: boolean
      readonly summary: string
    }
  | { readonly kind: 'notice'; readonly text: string }

/** 结果摘要保留的字符数。 */
const SUMMARY_LIMIT = 160

/** 把结果文本压成一行摘要。 */
function summarize(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= SUMMARY_LIMIT ? flat : `${flat.slice(0, SUMMARY_LIMIT)}…`
}

/** 增量消费事件、维护屏幕条目序列的投影器。 */
export class TranscriptProjector {
  private readonly items: TuiEntry[] = []
  /** callId → 该工具条目在 items 里的下标，用于把 `●` 就地翻成 `▶`。 */
  private readonly openTools = new Map<string, number>()

  /**
   * 消费一批按序号排列的新事件。
   * @param events - 自上次调用以来新增的事件。
   */
  apply(events: readonly SessionEvent[]): void {
    for (const event of events) {
      switch (event.type) {
        case 'user/message': {
          this.items.push({ kind: 'user', text: messageText(event.data) })
          break
        }
        case 'assistant/message': {
          const texts: string[] = []
          for (const block of event.data.message.content) {
            if (block.type === 'text') texts.push(block.text)
          }
          const joined = texts.join('\n').trim()
          if (joined.length > 0) this.items.push({ kind: 'answer', text: joined })
          break
        }
        case 'tool/call': {
          this.openTools.set(event.data.callId, this.items.length)
          this.items.push({
            kind: 'tool',
            callId: event.data.callId,
            name: event.data.name,
            args: event.data.arguments,
            startedAt: event.time,
            endedAt: null,
            isError: false,
            summary: '',
          })
          break
        }
        case 'tool/result': {
          const callId = event.data.message.toolCallId
          const index = this.openTools.get(callId)
          const summary = summarize(messageText(event.data.message))
          if (index === undefined) {
            // 恢复历史日志时可能只看到结果，补一条已完成的条目保证可解释。
            this.items.push({
              kind: 'tool',
              callId,
              name: 'tool',
              args: '',
              startedAt: event.time,
              endedAt: event.time,
              isError: event.data.message.isError,
              summary,
            })
            break
          }
          const before = this.items[index]
          if (before === undefined || before.kind !== 'tool') break
          this.items[index] = {
            ...before,
            endedAt: event.time,
            isError: event.data.message.isError,
            summary,
          }
          this.openTools.delete(callId)
          break
        }
        default:
          break
      }
    }
  }

  /** 由命令或交互产生的本地提示，不属于会话事件。 */
  pushNotice(text: string): void {
    this.items.push({ kind: 'notice', text })
  }

  /** 当前屏幕条目。 */
  entries(): readonly TuiEntry[] {
    return this.items
  }

  /** 仍在执行的工具条目数。 */
  runningTools(): number {
    return this.openTools.size
  }

  /** 丢弃全部投影（`/reset` 换了会话时使用）。 */
  clear(): void {
    this.items.length = 0
    this.openTools.clear()
  }
}

/** 一条工具条目的显示耗时；运行中用当前时间算瞬时值。 */
export function toolElapsed(entry: Extract<TuiEntry, { kind: 'tool' }>, now: number): number {
  return entry.endedAt === null ? Math.max(0, now - entry.startedAt) : entry.endedAt - entry.startedAt
}
