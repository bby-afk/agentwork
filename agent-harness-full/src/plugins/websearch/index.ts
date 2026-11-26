/**
 * 联网能力插件（应用层，只通过 core 公开 API 接入）。
 *
 * 提供两行可被 preset 声明的能力：`web-search` 按关键词检索，`fetch_page` 读正文。
 * 搜索默认走 cn.bing.com 的 HTML 结果，免 Key；检测到 `TAVILY_API_KEY` 时改用 Tavily。
 * DuckDuckGo 与 Brave 在本服务器所在的国内网络不可达，因此不作为候选源。
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import type { ToolDefinition } from '../../core/tools/index.ts'

/** 一条搜索结果。 */
export interface SearchResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

/** 实际使用的搜索源。 */
export type SearchProvider = 'bing' | 'tavily'

const MAX_RESULTS = 10
const SNIPPET_LIMIT = 320
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** Bing 摘要里常见具名实体；表里没有的一律丢弃，避免正文残留 `&xxx;`。 */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  hellip: '…',
  middot: '·',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
}

/** 把码点转成字符，越界或非法时给空串。 */
function fromCodePoint(raw: string, radix: number): string {
  const code = Number.parseInt(raw, radix)
  if (Number.isNaN(code) || code < 0 || code > 0x10ffff) return ''
  return String.fromCodePoint(code)
}

/** 还原 HTML 实体，单次替换避免 `&amp;lt;` 被解两遍。 */
function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,10});/g, (_m: string, body: string) => {
    const key = body.toLowerCase()
    if (key.startsWith('#x')) return fromCodePoint(key.slice(2), 16)
    if (key.startsWith('#')) return fromCodePoint(key.slice(1), 10)
    return NAMED_ENTITIES[key] ?? ''
  })
}

/** 内联标签摘掉后不留空格，否则中文摘要里会夹进无意义的空格。 */
const INLINE_TAG = /^(?:b|strong|em|i|u|s|del|span|a|code|small|sup|sub|mark|abbr)$/i

/** 去掉标签并折叠空白。 */
function stripTags(html: string): string {
  const stripped = html.replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (_tag: string, name: string) =>
    INLINE_TAG.test(name) ? '' : ' ',
  )
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim()
}

/** Bing 结果页尾部固定挂的按钮文案，对模型没有信息量。 */
function dropBoilerplate(text: string): string {
  return text.replace(/(?:阅读更多|查看更多)\s*$/u, '').trim()
}

/**
 * 解析 cn.bing.com 的搜索结果页。
 * @param html - 原始响应体。
 * @param limit - 最多返回几条。
 * @returns 命中的结果；解析不出时为空数组。
 */
export function parseBingResults(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = []
  for (const block of html.split(/<li\s+class="b_algo"/i).slice(1)) {
    const link = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    const url = link?.[1] ?? ''
    const title = stripTags(link?.[2] ?? '')
    if (title.length === 0 || !url.startsWith('http')) continue
    const caption = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    results.push({
      title,
      url: decodeEntities(url),
      snippet: dropBoilerplate(stripTags(caption?.[1] ?? '')).slice(0, SNIPPET_LIMIT),
    })
    if (results.length >= limit) break
  }
  return results
}

/** 读取对象里的字符串字段。 */
function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

async function searchBing(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans&count=${Math.max(limit, 10)}`
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, 'accept-language': 'zh-Hans,zh;q=0.9' },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`Bing 返回 ${response.status} ${response.statusText}`)
  return parseBingResults(await response.text(), limit)
}

async function searchTavily(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const apiKey = (process.env['TAVILY_API_KEY'] ?? '').trim()
  if (apiKey.length === 0) throw new Error('TAVILY_API_KEY 未设置')
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, max_results: limit, search_depth: 'basic' }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`Tavily 返回 ${response.status} ${response.statusText}`)
  const payload = (await response.json()) as Record<string, unknown>
  const items = Array.isArray(payload['results']) ? payload['results'] : []
  return items.slice(0, limit).flatMap(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const record = item as Record<string, unknown>
    const title = readString(record, 'title')
    const url = readString(record, 'url')
    if (title.length === 0 || !url.startsWith('http')) return []
    return [{ title, url, snippet: readString(record, 'content').slice(0, SNIPPET_LIMIT) }]
  })
}

/**
 * 按搜索源检索。
 * @param query - 关键词。
 * @param limit - 返回条数上限。
 * @param signal - 取消信号。
 * @param provider - 指定搜索源；不传则按环境自动选择。
 */
export async function webSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
  provider?: SearchProvider,
): Promise<{ readonly provider: SearchProvider; readonly results: readonly SearchResult[] }> {
  const source = provider ?? resolveSearchProvider()
  if (source === 'tavily') return { provider: source, results: await searchTavily(query, limit, signal) }
  return { provider: source, results: await searchBing(query, limit, signal) }
}

/** 一行 `websearch` 声明可带的配置。 */
export interface WebSearchConfig {
  /** 强制搜索源；未设置时按环境自动选择。 */
  readonly provider?: SearchProvider
  /** 模型没有给 count 时使用的条数，默认 5。 */
  readonly defaultCount?: number
}

/**
 * 决定搜索源。构造期就检查，配了 Tavily 却没 Key 会当场失败，
 * 而不是等到模型真的调用时才报错。
 * @param forced - preset 显式指定的源。
 */
export function resolveSearchProvider(forced?: SearchProvider): SearchProvider {
  const hasTavilyKey = (process.env['TAVILY_API_KEY'] ?? '').trim().length > 0
  if (forced === undefined) return hasTavilyKey ? 'tavily' : 'bing'
  if (forced === 'bing') return 'bing'
  if (!hasTavilyKey) throw new Error('preset 指定 provider=tavily，但 TAVILY_API_KEY 未设置')
  return 'tavily'
}

/** 把结果渲染成给模型读的文本。 */
export function renderResults(provider: SearchProvider, results: readonly SearchResult[]): string {
  if (results.length === 0) return `（${provider} 没有返回可用结果）`
  const head = `来源=${provider}，命中 ${results.length} 条：`
  const body = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
  return [head, ...body].join('\n')
}

/** 构造注册给 Scope 的搜索工具。 */
export function createWebSearchTool(config: WebSearchConfig = {}): ToolDefinition {
  const source = resolveSearchProvider(config.provider)
  const fallback = Math.min(MAX_RESULTS, Math.max(1, Math.trunc(config.defaultCount ?? 5)))
  return {
    name: 'web-search',
    description: '按关键词联网搜索，返回若干条结果的标题、链接和摘要。查事实、剧集、更新时间等优先用这个；没命中就换关键词重试。拿到链接后用 fetch_page 读正文核对，不要只看摘要。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        count: { type: 'number', description: `返回条数，1 到 ${MAX_RESULTS}，默认 ${fallback}` },
      },
      required: ['query'],
    },
    permission: 'network',
    execute: async (args, context) => {
      const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
      if (query.length === 0) throw new Error('query 不能为空')
      const raw = typeof args['count'] === 'number' ? args['count'] : fallback
      const limit = Math.min(MAX_RESULTS, Math.max(1, Math.trunc(raw)))
      const { provider, results } = await webSearch(query, limit, context.signal, source)
      return renderResults(provider, results)
    },
  }
}

/** 一行 `fetch_page` 声明可带的配置。 */
export interface FetchPageConfig {
  /** 正文的字符上限，默认 {@link DEFAULT_FETCH_LIMIT}。 */
  readonly outputLimit?: number
}

/** fetch_page 未指定时的正文上限。 */
export const DEFAULT_FETCH_LIMIT = 8000

/**
 * 把 HTML 压成正文文本。
 *
 * 脚本样式整段丢弃，块级标签换成换行，行内标签换成空格，否则额度会被前端代码占满，
 * 中文正文也会被多余空白切开。
 * @param raw - 原始响应体。
 * @returns 折叠过空白后的正文；提取不到时为占位文本。
 */
export function htmlToText(raw: string): string {
  const text = raw
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|ul|ol|h[1-6]|tr|section|article|header|footer|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(text)
    .replace(/&\w+;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/** 常见私网 / 保留 IPv4 段。 */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  const first = parts[0]
  const second = parts[1]
  if (first === undefined || second === undefined || parts.length !== 4) return true
  if (first === 0 || first === 10 || first === 127) return true
  if (first === 172 && second >= 16 && second <= 31) return true
  if (first === 192 && second === 168) return true
  if (first === 169 && second === 254) return true
  if (first === 100 && second >= 64 && second <= 127) return true
  if (first === 192 && second === 0) return true
  if (first === 198 && (second === 18 || second === 19)) return true
  return first >= 224
}

/** 私网、回环、链路本地与 IPv4 映射地址都要拦住。 */
function isBlockedAddress(ip: string): boolean {
  if (!ip.includes(':')) return isPrivateIpv4(ip)
  const lower = ip.toLowerCase()
  if (lower === '::' || lower === '::1') return true
  if (/^::ffff:/.test(lower)) return isPrivateIpv4(lower.slice('::ffff:'.length))
  return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)
}

/**
 * 校验 fetch_page 的目标地址：只允许公网 http(s)，拒绝内网 IP 与本机域名。
 * 域名会做 DNS 解析并检查结果，降低被诱导访问内网服务的风险。
 * @param raw - 模型给出的原始 URL。
 * @returns 通过校验的 URL。
 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只允许 http/https')

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host.length === 0) throw new Error('URL 缺少主机名')
  const literal = isIP(host) !== 0
  if (literal || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) {
    if (!literal || isBlockedAddress(host)) throw new Error('不允许抓取本机或内网地址')
    return url
  }

  const addresses = await lookup(host, { all: true })
  if (addresses.length === 0 || addresses.some(address => isBlockedAddress(address.address))) {
    throw new Error('不允许抓取本机或内网地址')
  }
  return url
}

/** 构造注册给 Scope 的网页正文工具。 */
export function createFetchPageTool(config: FetchPageConfig = {}): ToolDefinition {
  const limit = config.outputLimit ?? DEFAULT_FETCH_LIMIT
  return {
    name: 'fetch_page',
    description: '抓取一个 http(s) 网页并返回正文。web-search 命中后用它读原文核对；一个来源失败就换另一个来源，不要停在本地数据上。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '完整网页地址' } },
      required: ['url'],
    },
    permission: 'network',
    execute: async (args, context) => {
      const raw = typeof args['url'] === 'string' ? args['url'].trim() : ''
      const url = await assertPublicHttpUrl(raw)
      const response = await fetch(url, context.signal === undefined ? {} : { signal: context.signal })
      const body = await response.text()
      const text = (response.headers.get('content-type') ?? '').includes('html') ? htmlToText(body) : body
      const clipped = text.length <= limit ? text : `${text.slice(0, limit)}\n…（共 ${text.length} 字，已截断）`
      return `${response.status} ${response.statusText}\n${clipped}`
    },
  }
}
