/**
 * 上下文窗口管理：用消息面替换把较早的对话折叠成一条摘要。
 *
 * 不修改事件日志，只追加一条带 `surfaceOp: replace` 的 user/message，
 * 由 SurfaceManager 在投影时遮蔽旧节点。原始事件仍在日志里，/events 可查；
 * 模型在下一次请求里只看到摘要与最近若干条消息。
 */

import { messageText, newMessageId, textBlock } from '../llm/index.ts'
import type { AssistantMessage, Message } from '../llm/index.ts'
import { deriveEventMessage } from './index.ts'
import type { Session } from './index.ts'
import { foldRequestHeader, foldServerToolEcho } from './request-header.ts'
import type { ServerToolEcho } from './types.ts'

/** 上下文压缩策略。 */
export interface CompactionOptions {
  /** 消息条数阈值，默认 60。 */
  readonly maxMessages?: number
  /** 估算 token 阈值，默认 20000。 */
  readonly maxEstimatedTokens?: number
  /** 压缩后保留最近几条消息，默认 8。 */
  readonly keepRecent?: number
  /** 上一次响应报告的实际输入 token；比本地估算更可靠。 */
  readonly lastInputTokens?: number
  /** 摘要最多保留多少字符，默认 2000。 */
  readonly summaryLimit?: number
}

/** 一次压缩检查的结果。 */
export interface CompactionResult {
  readonly compacted: boolean
  /** 被摘要遮蔽的消息面节点数。 */
  readonly removed: number
  readonly estimatedTokens: number
}

/** 从一条消息里取出参与 token 估算的文本（文本块与工具调用参数）。 */
function contentText(message: Message): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
    else if ('arguments' in block && 'name' in block) {
      parts.push(`${String(block.name)} ${String(block.arguments)}`)
    }
  }
  return parts.join('')
}

/** 粗略估算 token：中日韩字符按 1，其余按每 4 字符 1 个 token。 */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  let score = 0
  for (const message of messages) {
    for (const char of contentText(message)) {
      score += /[\u3400-\u9fff]/.test(char) ? 1 : 0.25
    }
  }
  return Math.ceil(score)
}

/** 把较早的消息压成几行文本摘要。 */
function summarize(messages: readonly Message[], limit: number): string {
  const lines: string[] = []
  let used = 0
  for (const message of messages) {
    const text = messageText(message).replace(/\s+/g, ' ').trim()
    if (text.length === 0) continue
    const line = `${message.role}：${text.slice(0, 120)}`
    if (used + line.length > limit) break
    lines.push(line)
    used += line.length
  }
  return lines.join('\n') || '（没有可摘要的文本）'
}

/**
 * 一条工具结果在给定保留区间里是否有对应的 assistant 消息。
 * 压缩会把区间之前的所有消息替换成摘要；如果工具结果留在区间里、
 * 而它的 assistant 被遮蔽，发给模型的历史就会出现非法消息序列。
 */
function attachedWithinKept(
  pairs: readonly { readonly message: Message }[],
  from: number,
  index: number,
): boolean {
  const message = pairs[index]?.message
  if (message?.role !== 'tool') return true
  for (let cursor = index - 1; cursor >= from; cursor -= 1) {
    const previous = pairs[cursor]?.message
    if (previous?.role !== 'assistant') continue
    return previous.content.some(block =>
      block.type === 'tool-call' && block.id === message.toolCallId,
    )
  }
  return false
}

/**
 * 超过预算时压缩会话；没超过就不写任何事件。
 */
export function compactIfNeeded(session: Session, options: CompactionOptions = {}): CompactionResult {
  const maxMessages = options.maxMessages ?? 60
  const maxTokens = options.maxEstimatedTokens ?? 20_000
  const keepRecent = options.keepRecent ?? 8
  const summaryLimit = options.summaryLimit ?? 2_000

  const surface = session.surface
  const events = session.events()
  const pairs: { readonly seq: number; readonly message: Message }[] = []
  for (const seq of surface.nodes) {
    const event = events[seq]
    if (event === undefined) continue
    const message = deriveEventMessage(event)
    if (message !== undefined) pairs.push({ seq, message })
  }

  const estimated = Math.max(estimateMessagesTokens(pairs.map(pair => pair.message)), options.lastInputTokens ?? 0)
  const overBudget = pairs.length > maxMessages || estimated > maxTokens
  if (!overBudget) return { compacted: false, removed: 0, estimatedTokens: estimated }

  // 第 0 条通常是系统提示词，必须保留；从它之后开始折叠。
  const startIndex = 1
  let endIndex = pairs.length - keepRecent - 1
  if (endIndex < startIndex) return { compacted: false, removed: 0, estimatedTokens: estimated }

  // 扩展遮蔽区间，直到留下来的第一条工具结果都能找到自己的 assistant。
  // 否则压缩后的历史里会出现孤立的 tool 消息，DeepSeek 会返回 400。
  while (endIndex + 1 < pairs.length && !attachedWithinKept(pairs, endIndex + 1, endIndex + 1)) {
    endIndex += 1
  }
  if (endIndex >= pairs.length - 1) return { compacted: false, removed: 0, estimatedTokens: estimated }

  const shadowed = pairs.slice(startIndex, endIndex + 1)
  const startSeq = shadowed[0]?.seq
  const endSeq = shadowed[shadowed.length - 1]?.seq
  if (startSeq === undefined || endSeq === undefined) {
    return { compacted: false, removed: 0, estimatedTokens: estimated }
  }

  session.append(
    'user/message',
    {
      id: newMessageId('user'),
      role: 'user',
      content: [
        textBlock(
          `[上下文压缩] 以下是更早对话的摘要；原始事件仍在会话日志中，可用 /events 查看。\n`
          + summarize(shadowed.map(pair => pair.message), summaryLimit),
        ),
      ],
      source: { kind: 'agent', reason: 'compaction' },
    },
    {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: shadowed.map(pair => pair.seq),
    },
  )

  // 抢救被遮蔽消息里的服务端工具回显：签名/引用只挂在 assistant 消息上，
  // 一旦节点被遮蔽就不再进入 deriveMessages()，下一轮请求无法原样回传。
  // 放到 request/header 的事件 payload（非消息面、不会被压缩），请求前再插回。
  const header = foldRequestHeader(events)
  if (header !== undefined) {
    const echoes: ServerToolEcho[] = []
    for (const pair of shadowed) {
      const message = pair.message
      if (message.role !== 'assistant') continue
      const assistant = message as AssistantMessage
      const hasServerFields =
        (assistant.serverToolCalls !== undefined && assistant.serverToolCalls.length > 0)
        || (assistant.annotations !== undefined && assistant.annotations.length > 0)
      if (!hasServerFields) continue
      // 带未回答函数调用的 assistant 不能重插：会造成非法的 tool 消息序列。
      if (assistant.content.some(block => block.type === 'tool-call')) continue
      echoes.push({
        messageId: assistant.id,
        sourceSeq: pair.seq,
        shadowSeq: session.seq - 1,
        message: assistant,
      })
    }
    if (echoes.length > 0) {
      session.append('request/header', { header, reason: 'compaction', serverToolEcho: echoes })
    }
  }

  return { compacted: true, removed: shadowed.length, estimatedTokens: estimated }
}

/**
 * 把压缩时抢救出的服务端工具回显插回请求消息数组。
 *
 * 这些消息原本在日志里，被压缩遮蔽后才不出现在 `deriveMessages()`；
 * 在真正发请求前按原位置插回，让 `toWireMessage` 能原样回传签名/引用。
 * 不改 session、不追加事件；按 messageId 去重，已存在的不再插。
 */
export function rehydrateServerToolEcho(
  session: Session,
  messages: readonly Message[],
): readonly Message[] {
  const echoes = foldServerToolEcho(session.events())
  if (echoes.length === 0) return messages

  const present = new Set(messages.map(message => message.id))
  const missing = echoes.filter(echo => !present.has(echo.messageId))
  if (missing.length === 0) return messages

  // 锚点：最后一个压缩摘要节点之后，正是被遮蔽消息原来的位置。
  const events = session.events()
  const surface = session.surface
  let anchor = -1
  for (const seq of surface.nodes) {
    const event = events[seq]
    if (event === undefined || event.type !== 'user/message') continue
    if (event.data.source?.kind === 'agent' && event.data.source.reason === 'compaction') {
      const message = deriveEventMessage(event)
      if (message === undefined) continue
      const index = messages.findIndex(candidate => candidate.id === message.id)
      if (index >= 0) anchor = index
    }
  }

  const insertAt = anchor >= 0 ? anchor + 1 : Math.min(1, messages.length)
  const insert = missing.map(echo => echo.message as Message)
  return [...messages.slice(0, insertAt), ...insert, ...messages.slice(insertAt)]
}
