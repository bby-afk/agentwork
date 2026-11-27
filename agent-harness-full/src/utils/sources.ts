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

/** 按终端显示宽度估算：中日韩与全角字符占两格，其余占一格。 */
function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    width += /[\u3400-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1
  }
  return width
}

/**
 * 把来源 URL 压成一行：能放下就全列，放不下就列前几个，其余折叠成「…等 N 个来源」。
 * @param urls - 去重保序的来源 URL。
 * @param maxWidth - 这一行可用的最大显示宽度。
 */
export function formatSourceLine(urls: readonly string[], maxWidth: number): string {
  if (urls.length === 0) return ''
  const prefix = '来源 '
  const budget = Math.max(12, maxWidth - 4)
  const joiner = ' · '
  const fold = `…等 ${urls.length} 个来源`

  // 连前缀加折叠提示都放不下时，至少给出计数。
  if (displayWidth(prefix + fold) > budget) return `${prefix}${fold}`

  let line = prefix
  let listed = 0
  for (const [index, url] of urls.entries()) {
    const addition = `${index === 0 ? '' : joiner}${url}`
    if (displayWidth(line + addition) <= budget) {
      line += addition
      listed += 1
      continue
    }
    // 一个都放不下时不要留下悬空的分隔符。
    return listed === 0 ? `${prefix}${fold}` : `${line}${joiner}${fold}`
  }
  return line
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
