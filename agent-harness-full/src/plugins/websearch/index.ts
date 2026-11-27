/**
 * 联网能力插件（应用层，只通过 core 公开 API 接入）。
 *
 * 提供两条可被 preset 声明的能力：`web-search` 按关键词检索，`fetch_page` 读网页正文。
 * 两个工具都调用 DeepSeek 官方网页搜索与抓取接口：
 * - `POST /v1/tools/search`
 * - `POST /v1/tools/fetch`
 *
 * 鉴权用 Bearer API Key：优先读 `DEEPSEEK_WEB_API_KEY`，未设置时回退到 `DEEPSEEK_API_KEY`。
 * 接口基址可用 `DEEPSEEK_BASE_URL` 覆盖，默认 `https://api.deepseek.com`。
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
export type SearchProvider = 'deepseek'

const MAX_RESULTS = 10
const SNIPPET_LIMIT = 600
const QUERY_LIMIT = 128
const DEFAULT_BASE_URL = 'https://api.deepseek.com'
const SEARCH_PATH = '/v1/tools/search'
const FETCH_PATH = '/v1/tools/fetch'

/** 读取对象里的字符串字段。 */
function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 联网接口使用的 Key；单独配置 `DEEPSEEK_WEB_API_KEY` 时可以跟对话模型分开计费。 */
function readApiKey(): string {
  const key = (process.env['DEEPSEEK_WEB_API_KEY'] ?? process.env['DEEPSEEK_API_KEY'] ?? '').trim()
  if (key.length === 0) {
    throw new Error('未设置 DEEPSEEK_WEB_API_KEY 或 DEEPSEEK_API_KEY，无法调用 DeepSeek 网页搜索与抓取接口')
  }
  return key
}

/** 把基址归一化成不带尾斜杠、不带 /v1 的形式。 */
function apiBaseUrl(): string {
  const raw = (process.env['DEEPSEEK_BASE_URL'] ?? '').trim() || DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '').replace(/\/anthropic$/, '').replace(/\/v1$/, '')
}

/** 从错误响应里尽量取出可读信息。 */
function errorMessage(text: string): string {
  try {
    const payload: unknown = JSON.parse(text)
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      const error = (payload as Record<string, unknown>)['error']
      if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
        const message = readString(error as Record<string, unknown>, 'message')
        if (message.length > 0) return message
      }
    }
  } catch {
    // 非 JSON 响应，直接回退到截断后的原文。
  }
  return text.trim().slice(0, 300) || '未知错误'
}

/**
 * 调用一个 DeepSeek 原始 JSON 接口。
 * @param label - 出现在错误信息里的接口名。
 * @param path - 相对基址的路径，例如 `/v1/tools/search`。
 * @param body - 请求体。
 * @param signal - 取消信号。
 * @returns 解析后的 JSON 对象。
 */
async function requestJson(
  label: string,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${apiBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${readApiKey()}`,
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${label} 返回 ${response.status}：${errorMessage(text)}`)

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`${label} 返回了非 JSON 响应`)
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`${label} 返回格式错误：顶层不是对象`)
  }
  return payload as Record<string, unknown>
}

/** 调 DeepSeek Search 接口。 */
async function searchDeepSeek(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const payload = await requestJson(
    'DeepSeek Search',
    SEARCH_PATH,
    { query, count: limit, need_content: false },
    signal,
  )
  const items = Array.isArray(payload['results']) ? payload['results'] : []
  return items.slice(0, limit).flatMap(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const record = item as Record<string, unknown>
    const title = readString(record, 'title')
    const url = readString(record, 'url')
    if (title.length === 0 || !url.startsWith('http')) return []
    const summary = readString(record, 'summary')
    const snippet = summary.length > 0 ? summary : readString(record, 'snippet')
    return [{ title, url, snippet: snippet.slice(0, SNIPPET_LIMIT) }]
  })
}

/**
 * 按搜索源检索。
 * @param query - 关键词。
 * @param limit - 返回条数上限。
 * @param signal - 取消信号。
 * @param provider - 搜索源；目前只有 `deepseek`。
 */
export async function webSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
  provider: SearchProvider = 'deepseek',
): Promise<{ readonly provider: SearchProvider; readonly results: readonly SearchResult[] }> {
  if (query.length > QUERY_LIMIT) throw new Error(`query 不能超过 ${QUERY_LIMIT} 个字符`)
  return { provider, results: await searchDeepSeek(query, limit, signal) }
}

/** 一行 `websearch` 声明可带的配置。 */
export interface WebSearchConfig {
  /** 搜索源；目前只支持 `deepseek`。 */
  readonly provider?: SearchProvider
  /** 模型没有给 count 时使用的条数，默认 5。 */
  readonly defaultCount?: number
}

/** 校验并返回搜索源。 */
export function resolveSearchProvider(forced?: SearchProvider): SearchProvider {
  return forced ?? 'deepseek'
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
  if (raw.length > 8192) throw new Error('URL 不能超过 8192 个字符')
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只允许 http/https')
  if (url.username.length > 0 || url.password.length > 0) throw new Error('URL 不能包含用户名或密码')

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
    description: '用 DeepSeek 官方抓取接口读取一个 http(s) 网页，返回 Markdown 正文。web-search 命中后用它读原文核对；一个来源失败就换另一个来源，不要停在本地数据上。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '完整网页地址' } },
      required: ['url'],
    },
    permission: 'network',
    execute: async (args, context) => {
      const raw = typeof args['url'] === 'string' ? args['url'].trim() : ''
      const url = await assertPublicHttpUrl(raw)
      const payload = await requestJson('DeepSeek Fetch', FETCH_PATH, { url: url.href }, context.signal)
      const title = readString(payload, 'title')
      const content = typeof payload['content'] === 'string' ? payload['content'].trim() : ''
      if (content.length === 0) throw new Error('DeepSeek Fetch 没有返回正文')
      const text = title.length === 0 || content.startsWith('#') ? content : `# ${title}\n\n${content}`
      return text.length <= limit ? text : `${text.slice(0, limit)}\n…（共 ${text.length} 字，已截断）`
    },
  }
}
