/**
 * 历史工具声明投影。
 *
 * 工具集合可以在会话运行期间变化：`request/header` 记录某一刻的完整声明，
 * `developer/message` 记录新增或删除。这个投影把两类事件折叠成一条
 * 可回放的声明序列，供请求构造和 UI 使用。
 */

import type { MessageId, ToolSchema } from '../llm/index.ts'
import { deepFreeze } from './json.ts'
import type { SessionEvent, SessionSeq } from './types.ts'

/** 一次工具新增及其来源消息。 */
export interface ToolHistoryUpdate {
  readonly messageId: MessageId
  /** 本次新增的工具定义（从历史请求头中解析）。 */
  readonly additions: readonly ToolSchema[]
}

/** 某一时刻的历史工具声明快照。 */
export interface ToolHistory {
  /** 当前声明序列的基线工具。 */
  readonly tools: readonly ToolSchema[]
  /** 按顺序记录的新增。 */
  readonly updates: readonly ToolHistoryUpdate[]
}

/** 折叠提交过的请求头与工具变更消息。 */
export class ToolHistoryProjection {
  /** 按序号索引的历史请求头中的工具定义。 */
  private readonly headers = new Map<SessionSeq, readonly ToolSchema[]>()
  /** 当前声明序列里出现过的全部定义，包括后来被删除的工具。 */
  private declared = new Map<string, ToolSchema>()
  /** 最近一条请求头里的活动工具。 */
  private active: readonly ToolSchema[] = []
  /** 基线加已记录更新后，当前仍然可用的工具名。 */
  private available = new Set<string>()
  /** 当前声明序列的起始请求头。 */
  private baselineSeq: SessionSeq | undefined
  /** 对外返回的不可变快照。 */
  private history: ToolHistory = deepFreeze({ tools: [], updates: [] })

  /**
   * 按日志顺序消费下一条事件。
   * @param event - 会话事件，恢复时也包括继承来的事件。
   */
  apply(event: SessionEvent): void {
    if (event.type === 'request/header') {
      const tools = event.data.header.tools ?? []
      this.headers.set(event.seq, tools)

      // 同名工具换了定义，就不能再复用前缀，必须开启新的声明序列。
      const redeclared = tools.some(tool => {
        const before = this.declared.get(tool.name)
        return before !== undefined && JSON.stringify(before) !== JSON.stringify(tool)
      })
      if (this.baselineSeq === undefined || event.data.reason === 'series' || event.data.startsSeries === true || redeclared) {
        this.baselineSeq = event.seq
        this.declared = new Map(tools.map(tool => [tool.name, tool]))
        this.history = deepFreeze({ tools, updates: [] })
        this.available = new Set(tools.map(tool => tool.name))
      }
      this.active = tools
      return
    }

    if (event.type !== 'developer/message') return

    const { message, headerSeq } = event.data
    const definitions = headerSeq === undefined ? [] : this.headers.get(headerSeq)
    const additions: ToolSchema[] = []
    for (const block of message.content) {
      if (block.type !== 'tool-addition') continue
      const tool = definitions?.find(candidate => candidate.name === block.toolName)
      if (tool === undefined) {
        throw new Error(`工具历史：请求头 ${headerSeq ?? '(missing)'} 中找不到 ${block.toolName} 的定义`)
      }
      additions.push(tool)
    }
    for (const tool of additions) this.declared.set(tool.name, tool)
    for (const block of message.content) {
      if (block.type === 'tool-addition') this.available.add(block.toolName)
      else if (block.type === 'tool-removal') this.available.delete(block.toolName)
    }
    this.history = deepFreeze({
      tools: this.history.tools,
      updates: [...this.history.updates, { messageId: message.id, additions }],
    })
  }

  /**
   * 读取当前快照；后续事件不会修改已返回的对象。
   * @returns 当前声明序列的基线与已解析的新增。
   */
  snapshot(): ToolHistory {
    // 早于工具变更机制写下的会话只有请求头，没有对应的更新记录。
    if (this.active.length !== this.available.size || this.active.some(tool => !this.available.has(tool.name))) {
      return deepFreeze({ tools: this.active, updates: [] })
    }
    return this.history
  }
}
