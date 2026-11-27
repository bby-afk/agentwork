/**
 * 事件日志 → TUI 条目投影。
 *
 * TUI 不自己记账：会话事件日志是唯一事实源，屏幕只是它的一次投影。
 * 工具过程默认不投影（对话里看不到抓取/搜索），事件日志仍完整保留，
 * `/events` 可查。显式开启 `showTools` 时，`tool/call` 会先渲染成运行中的
 * `●`，`tool/result` 到达再翻成带耗时的 `▶`——耗时直接取两条事件的 time 差。
 *
 * 分层布局下已写入回滚的条目不可再修改，所以 `showToolActivity` 走另一条路：
 * 工具执行中只通过 `currentTool()` 在底部行显示，等到 `tool/result` 到达才
 * 追加一条已完成的摘要条目，绝不就地改写历史行。
 */

import { messageText, type TokenUsage } from '../core/llm/index.ts'
import type { SessionEvent } from '../core/session/index.ts'
import { fetchPageUrl, urlsIn } from '../utils/sources.ts'

/** 屏幕上的一个条目。 */
export type TuiEntry =
  | { readonly kind: 'user'; readonly text: string }
  | {
      readonly kind: 'answer'
      readonly text: string
      /** 从提问到本条回答的耗时，取自事件 time。 */
      readonly elapsedMs?: number
      /** 本次响应消耗的 token，取自事件 payload。 */
      readonly usage?: TokenUsage
      /** 本轮用到的联网来源 URL（去重保序），供回答末尾脚注展示。 */
      readonly sources?: readonly string[]
    }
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

/** 投影器行为开关。 */
export interface TranscriptOptions {
  /**
   * 是否把工具调用过程投影成可就地翻转的条目。
   * 默认关闭。调试轨迹时显式打开，会渲染 `●` → `▶`——仅适合整屏重绘模式，
   * 追加式回滚布局下请改用 `showToolActivity`。
   */
  readonly showTools?: boolean
  /**
   * 追加式工具活动：执行中只在 `currentTool()` 里报告名称，
   * `tool/result` 到达后追加一条已完成摘要行（不含参数）。默认关闭。
   */
  readonly showToolActivity?: boolean
}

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
  /** callId → 工具名称，用于追加式摘要与底部实时状态。 */
  private readonly callNames = new Map<string, string>()
  /** callId → 调用起始时间。 */
  private readonly callStart = new Map<string, number>()
  /** turn → 起始时间，用于回答耗时。 */
  private readonly turnStart = new Map<number, number>()
  /** turn → 该轮用到的来源 URL（去重保序），回答定稿时随条目一起带出。 */
  private readonly turnSources = new Map<number, string[]>()
  private liveToolCallId: string | null = null
  private readonly showTools: boolean
  private readonly showToolActivity: boolean

  constructor(options: TranscriptOptions = {}) {
    this.showTools = options.showTools ?? false
    this.showToolActivity = options.showToolActivity ?? false
  }

  /** 当前正在执行的工具名；没有时为 null。 */
  currentTool(): string | null {
    return this.liveToolCallId === null ? null : (this.callNames.get(this.liveToolCallId) ?? null)
  }

  /** 把一条来源 URL 记到当前轮次（去重保序）。 */
  private addSource(turn: number, url: string): void {
    const list = this.turnSources.get(turn) ?? []
    if (!list.includes(url)) list.push(url)
    this.turnSources.set(turn, list)
  }

  /**
   * 消费一批按序号排列的新事件。
   * @param events - 自上次调用以来新增的事件。
   */
  apply(events: readonly SessionEvent[]): void {
    for (const event of events) {
      switch (event.type) {
        case 'turn/start': {
          this.turnStart.set(event.data.turn, event.time)
          this.turnSources.set(event.data.turn, [])
          break
        }
        case 'turn/end': {
          this.turnStart.delete(event.data.turn)
          this.turnSources.delete(event.data.turn)
          this.liveToolCallId = null
          break
        }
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
          if (joined.length > 0) {
            const started = this.turnStart.get(event.data.turn)
            const usage = event.data.usage
            const sources = this.turnSources.get(event.data.turn)
            this.items.push({
              kind: 'answer',
              text: joined,
              ...(started === undefined ? {} : { elapsedMs: Math.max(0, event.time - started) }),
              ...(usage === undefined ? {} : { usage }),
              ...(sources === undefined || sources.length === 0 ? {} : { sources }),
            })
          }
          break
        }
        case 'tool/call': {
          this.callNames.set(event.data.callId, event.data.name)
          this.callStart.set(event.data.callId, event.time)
          this.liveToolCallId = event.data.callId
          if (event.data.name === 'fetch_page') {
            const url = fetchPageUrl(event.data.arguments)
            if (url !== undefined) this.addSource(event.data.turn, url)
          }
          if (!this.showTools) break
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
          if (this.liveToolCallId === callId) this.liveToolCallId = null
          const name = this.callNames.get(callId) ?? 'tool'
          if (name === 'web-search') {
            for (const url of urlsIn(messageText(event.data.message))) this.addSource(event.data.turn, url)
          }
          const started = this.callStart.get(callId) ?? event.time
          this.callNames.delete(callId)
          this.callStart.delete(callId)
          if (this.showTools) {
            const index = this.openTools.get(callId)
            const summary = summarize(messageText(event.data.message))
            if (index === undefined) {
              // 恢复历史日志时可能只看到结果，补一条已完成的条目保证可解释。
              this.items.push({
                kind: 'tool',
                callId,
                name,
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
          if (this.showToolActivity) {
            // 一条已完成的摘要行，不写参数、不写结果正文，追加后永不再改。
            this.items.push({
              kind: 'tool',
              callId,
              name,
              args: '',
              startedAt: started,
              endedAt: event.time,
              isError: event.data.message.isError,
              summary: '',
            })
          }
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
    this.callNames.clear()
    this.callStart.clear()
    this.turnStart.clear()
    this.turnSources.clear()
    this.liveToolCallId = null
  }
}

/** 一条工具条目的显示耗时；运行中用当前时间算瞬时值。 */
export function toolElapsed(entry: Extract<TuiEntry, { kind: 'tool' }>, now: number): number {
  return entry.endedAt === null ? Math.max(0, now - entry.startedAt) : entry.endedAt - entry.startedAt
}
