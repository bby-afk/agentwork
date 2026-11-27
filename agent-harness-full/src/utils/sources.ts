/**
 * 从会话事件里提取联网来源 URL，供回答末尾的「来源」脚注展示。
 *
 * 来源本身已经在事件日志里（fetch_page 的参数、web-search 的结果），这里只做
 * 读取，不新增事件类型、不改日志，因此不属于核心的事实源，只是展示层的投影。
 */

import { messageText } from '../core/llm/index.ts'
import type { SessionEvent } from '../core/session/index.ts'

/** 匹配一段文本里的 http(s) 链接；停在中日韩字符与常见中英文标点，避免把后面的正文吞进来。 */
const URL_PATTERN = /https?:\/\/[^\s"'<>\\()[\]{}，。；：！？、\u3400-\u9fff]+/g

/** 去掉链接末尾跟着的标点，例如 Markdown 里的 `)` 或逗号。 */
function cleanUrl(raw: string): string {
  return raw.replace(/[.,;:!?)\]]+$/, '')
}

/** 从一段文本里捞出全部 http(s) 链接。 */
export function urlsIn(text: string): string[] {
  return [...text.matchAll(URL_PATTERN)].map(match => cleanUrl(match[0]))
}

/** 从 fetch_page 的原始参数 JSON 里取出 url。 */
export function fetchPageUrl(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const url = (parsed as Record<string, unknown>)['url']
      if (typeof url === 'string' && /^https?:\/\//.test(url)) return cleanUrl(url)
    }
  } catch {
    // 参数不是合法 JSON 时忽略。
  }
  return undefined
}

/**
 * 从一段会话事件里提取去重、保序的来源 URL。
 * 只收两类：`fetch_page` 的目标地址、`web-search` 结果里的候选链接；
 * 抓取正文里的站内链接不采，避免把整页链接都当成来源。
 */
export function extractSourceUrls(events: readonly SessionEvent[]): string[] {
  const callName = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'tool/call') callName.set(event.data.callId, event.data.name)
  }

  const seen = new Set<string>()
  const sources: string[] = []
  const push = (url: string): void => {
    if (seen.has(url)) return
    seen.add(url)
    sources.push(url)
  }

  for (const event of events) {
    if (event.type === 'tool/call') {
      if (event.data.name === 'fetch_page') {
        const url = fetchPageUrl(event.data.arguments)
        if (url !== undefined) push(url)
      }
      continue
    }
    if (event.type === 'tool/result') {
      const name = callName.get(event.data.message.toolCallId)
      if (name === 'web-search') {
        for (const url of urlsIn(messageText(event.data.message))) push(url)
      }
    }
  }
  return sources
}
