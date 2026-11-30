/**
 * 联网搜索插件（应用层，只通过 core 公开 API 接入）。
 *
 * 提供 `web-search`：调用 DeepSeek 官方搜索接口 `POST /v1/tools/search`。
 * 请求参数、鉴权与基址由 `../shared/deepseek-web.ts` 统一处理；
 * 网页正文抓取见 `../webfetch/index.ts` 的 `fetch_page`。
 *
 * 鉴权用 Bearer API Key：优先读 `DEEPSEEK_WEB_API_KEY`，未设置时回退到 `DEEPSEEK_API_KEY`。
 * 接口基址可用 `DEEPSEEK_BASE_URL` 覆盖，默认 `https://api.deepseek.com`。
 */

import type { ToolDefinition } from '../../core/tools/index.ts'
import { readString, requestJson } from '../shared/deepseek-web.ts'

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
const SEARCH_PATH = '/v1/tools/search'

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
