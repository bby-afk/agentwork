/**
 * 详情页抽取。
 *
 * 站点是 SSR 页面，信息在 JSON-LD 里。详情页有不止一种模板：
 * - 多季剧集：`TVSeries` 只提供 `containsSeason` 引用，标题/简介/集数在 `TVSeason`；
 * - 单季剧集：字段直接挂在 `TVSeries` 上。
 * 因此按 `TVSeries → TVSeason → WebPage` 的优先级合并字段。
 *
 * 集数有两个来源，都来自详情页这一次请求本身，抓取器不会访问播放页：
 * - JSON-LD 的 `episode` 数组与页面上的 `/player/` 链接 —— 只渲染出 `accessible_episode_cnt`
 *   那几集（站点固定给 3 集）；
 * - SSR 状态块 `_ROUTER_DATA` 里的 `seriesDetail.vid_list` —— 全集数 ID，顺序就是集数顺序。
 * 两者能对上时按 `vid_list` 补全整张清单，对不上就退回已渲染的那几集，
 * 宁可少记也不猜序号。`numberOfEpisodes` 始终是全量数字。
 */

/** 抽取到的一集。 */
export interface ExtractedEpisode {
  /** 集数序号，从 1 开始。 */
  readonly ordinal: number
  /** 播放地址里的集数 ID；第 1 集常见于 `/player/<series_id>`，此时缺省。 */
  readonly episodeId?: string
  /** 详情页给出的播放页 URL（只作为元数据记录，不抓取）。 */
  readonly url: string
}

/** 从详情页抽取的剧集元数据。 */
export interface ExtractedSeries {
  readonly seriesId: string
  readonly title: string
  readonly description: string
  readonly coverUrl?: string
  readonly episodeCount?: number
  readonly actors: readonly string[]
  readonly genres: readonly string[]
  readonly datePublished?: string
  readonly episodes: readonly ExtractedEpisode[]
  readonly canonicalUrl: string
}

/** 判断 JSON-LD 的 `@type` 是否为目标类型。 */
function typeIncludes(value: unknown, target: string): boolean {
  if (typeof value === 'string') return value === target
  if (Array.isArray(value)) return value.some(item => typeof item === 'string' && item === target)
  return false
}

/** 递归收集 JSON-LD 节点（包括 `@graph`）。 */
function collectNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  out.push(record)
  if ('@graph' in record) collectNodes(record['@graph'], out)
}

/** 读取非空字符串字段。 */
function stringField(node: Record<string, unknown>, key: string): string | undefined {
  const value = node[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** 按候选顺序读取第一个字符串字段。 */
function firstString(nodes: readonly Record<string, unknown>[], key: string): string | undefined {
  for (const node of nodes) {
    const value = stringField(node, key)
    if (value !== undefined) return value
  }
  return undefined
}

/** 读取第一个可用的图片 URL。 */
function imageUrl(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const candidate = imageUrl(item)
      if (candidate !== undefined) return candidate
    }
    return undefined
  }
  if (typeof value === 'object' && value !== null) {
    return stringField(value as Record<string, unknown>, 'url')
  }
  return undefined
}

/** 按候选顺序读取第一张图片。 */
function firstImage(nodes: readonly Record<string, unknown>[]): string | undefined {
  for (const node of nodes) {
    const value = imageUrl(node['image'])
    if (value !== undefined) return value
  }
  return undefined
}

/** 读取字符串或字符串数组（对象取 `name`）。 */
function stringList(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value]
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) out.push(item)
    else if (typeof item === 'object' && item !== null) {
      const name = stringField(item as Record<string, unknown>, 'name')
      if (name !== undefined) out.push(name)
    }
  }
  return out
}

/** 按候选顺序读取第一个非空列表字段。 */
function firstList(nodes: readonly Record<string, unknown>[], key: string): string[] {
  for (const node of nodes) {
    const values = stringList(node[key])
    if (values.length > 0) return [...new Set(values)]
  }
  return []
}

/** 读取数字或数字字符串。 */
function numberField(node: Record<string, unknown>, key: string): number | undefined {
  const value = node[key]
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** 按候选顺序读取第一个数字字段。 */
function firstNumber(nodes: readonly Record<string, unknown>[], key: string): number | undefined {
  for (const node of nodes) {
    const value = numberField(node, key)
    if (value !== undefined) return value
  }
  return undefined
}

/** 从 URL 的 `series_id` 查询参数中取剧集 ID。 */
function seriesIdOfUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  try {
    const value = new URL(raw).searchParams.get('series_id')
    return value !== null && /^\d+$/.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 从页面 URL 或任一 JSON-LD 节点的 `url` / `@id` 中取剧集 ID。 */
function findSeriesId(pageUrl: URL, nodes: readonly Record<string, unknown>[]): string | undefined {
  const fromPage = seriesIdOfUrl(pageUrl.href)
  if (fromPage !== undefined) return fromPage
  for (const node of nodes) {
    const fromNode = seriesIdOfUrl(stringField(node, 'url')) ?? seriesIdOfUrl(stringField(node, '@id'))
    if (fromNode !== undefined) return fromNode
  }
  return undefined
}

/** 判断是否为可按键取值的对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 从 `start`（指向 `{`）起做括号配平，取出完整的对象字面量文本；跳过字符串与转义。 */
function readObjectLiteral(html: string, start: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < html.length; index += 1) {
    const char = html[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') {
      depth -= 1
      if (depth === 0) return html.slice(start, index + 1)
      if (depth < 0) return undefined
    }
  }
  return undefined
}

/** 递归找本剧的 `seriesDetail`；路由键名随框架版本变，所以只认结构不认键名。 */
function findSeriesDetail(node: unknown, seriesId: string): Record<string, unknown> | undefined {
  if (!isRecord(node)) return undefined
  const detail = node['seriesDetail']
  if (isRecord(detail) && stringField(detail, 'series_id') === seriesId) return detail
  for (const value of Object.values(node)) {
    const found = findSeriesDetail(value, seriesId)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * 从 SSR 状态块 `_ROUTER_DATA` 里读出全集数 ID。
 *
 * `vid_list[i]` 对应第 `i+1` 集，但只有当长度与 `episode_cnt` 吻合时才敢按位置编号。
 */
function ssrEpisodeVids(html: string, seriesId: string): string[] | undefined {
  const marker = html.indexOf('_ROUTER_DATA')
  if (marker < 0) return undefined
  const start = html.indexOf('{', marker)
  if (start < 0) return undefined
  const literal = readObjectLiteral(html, start)
  if (literal === undefined) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(literal) as unknown
  } catch {
    return undefined
  }

  const detail = findSeriesDetail(parsed, seriesId)
  if (detail === undefined) return undefined
  const list = detail['vid_list']
  if (!Array.isArray(list) || list.length === 0) return undefined

  const vids = list.map(item => (typeof item === 'string' || typeof item === 'number' ? String(item) : ''))
  if (!vids.every(vid => /^\d+$/.test(vid))) return undefined

  const count = numberField(detail, 'episode_cnt')
  if (count !== undefined && count !== vids.length) return undefined
  return vids
}

/** 合并中的一集。 */
interface EpisodeDraft {
  readonly url: string
  readonly episodeId: string | undefined
  number: number | undefined
  readonly order: number
}

/**
 * 从 JSON-LD 的 `episode` 数组、页面里的 `/player/` 链接和 SSR 的 `vid_list` 合并集数。
 *
 * 同一个播放地址只保留一条；JSON-LD 的 `episodeNumber` 优先，
 * 缺失时按出现顺序补序号；`vid_list` 只补前面没出现过的序号。
 */
function collectEpisodes(
  nodes: readonly Record<string, unknown>[],
  html: string,
  pageUrl: URL,
  seriesId: string,
  vidList: readonly string[] | undefined,
): ExtractedEpisode[] {
  const merged = new Map<string, EpisodeDraft>()
  let order = 0

  const add = (raw: string, number: number | undefined): void => {
    let url: URL
    try {
      url = new URL(raw, pageUrl)
    } catch {
      return
    }
    if (url.protocol !== 'https:') return
    const match = /^\/player\/(\d+)(?:\/(\d+))?\/?$/.exec(url.pathname)
    if (match === null || match[1] !== seriesId) return

    const normalized = `${url.origin}${url.pathname}`
    const episodeId = match[2]
    const existing = merged.get(normalized)
    if (existing === undefined) {
      merged.set(normalized, { url: normalized, episodeId, number, order })
      order += 1
      return
    }
    if (number !== undefined) existing.number = number
  }

  for (const node of nodes) {
    const list = node['episode']
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const raw = stringField(record, 'url') ?? stringField(record, '@id')
      if (raw !== undefined) add(raw, numberField(record, 'episodeNumber'))
    }
  }

  for (const match of html.matchAll(/\/player\/(\d+)(?:\/(\d+))?/g)) {
    if (match[1] !== seriesId) continue
    add(match[0], undefined)
  }

  const drafts = [...merged.values()]
  const used = new Set<number>()
  for (const draft of drafts) {
    if (draft.number !== undefined) used.add(draft.number)
  }
  let next = 1
  for (const draft of [...drafts].sort((a, b) => a.order - b.order)) {
    if (draft.number !== undefined) continue
    while (used.has(next)) next += 1
    draft.number = next
    used.add(next)
  }

  // SSR 的全集数清单只在顺序可证时才用：拿 JSON-LD 已经确知的「第 n 集 → 集数 ID」逐条对表，
  // 任何一条对不上就整份放弃，宁缺勿错。
  if (vidList !== undefined) {
    const taken = new Set<number>()
    let aligned = true
    for (const draft of drafts) {
      if (draft.number === undefined) continue
      taken.add(draft.number)
      if (draft.episodeId !== undefined && vidList[draft.number - 1] !== draft.episodeId) aligned = false
    }
    if (aligned) {
      vidList.forEach((vid, index) => {
        if (!taken.has(index + 1)) add(`${pageUrl.origin}/player/${seriesId}/${vid}`, index + 1)
      })
    }
  }

  return [...merged.values()]
    .sort((a, b) => (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER))
    .map(draft => ({
      ordinal: draft.number ?? 0,
      ...(draft.episodeId === undefined ? {} : { episodeId: draft.episodeId }),
      url: draft.url,
    }))
}

/**
 * 从一个详情页 HTML 中抽取剧集元数据。
 * @param html - 页面 HTML。
 * @param pageUrl - 页面 URL，用于取 series_id 与解析相对链接。
 * @returns 抽取结果；找不到 `TVSeries`/`TVSeason` 或标题时返回 undefined。
 */
export function extractSeries(html: string, pageUrl: string): ExtractedSeries | undefined {
  let url: URL
  try {
    url = new URL(pageUrl)
  } catch {
    return undefined
  }

  const nodes: Record<string, unknown>[] = []
  for (const match of html.matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    const source = match[1]
    if (source === undefined) continue
    try {
      collectNodes(JSON.parse(source) as unknown, nodes)
    } catch {
      // 单个 JSON-LD 块损坏时继续找下一个。
    }
  }

  const seriesNodes = nodes.filter(node => typeIncludes(node['@type'], 'TVSeries'))
  const seasonNodes = nodes.filter(node => typeIncludes(node['@type'], 'TVSeason'))
  if (seriesNodes.length === 0 && seasonNodes.length === 0) return undefined

  const webNodes = nodes.filter(node => typeIncludes(node['@type'], 'WebPage'))
  const candidates = [...seriesNodes, ...seasonNodes, ...webNodes]

  const seriesId = findSeriesId(url, candidates)
  if (seriesId === undefined) return undefined

  const title = firstString(candidates, 'name')
  if (title === undefined) return undefined

  const description = firstString(candidates, 'description') ?? ''
  const coverUrl = firstImage(candidates)
  const episodeCount = firstNumber(candidates, 'numberOfEpisodes')
  const datePublished = firstString(candidates, 'datePublished')
  const actors = firstList(candidates, 'actor')
  const genres = firstList(candidates, 'genre')
  const vidList = ssrEpisodeVids(html, seriesId)
  const episodes = collectEpisodes([...seriesNodes, ...seasonNodes], html, url, seriesId, vidList)

  return {
    seriesId,
    title,
    description,
    ...(coverUrl === undefined ? {} : { coverUrl }),
    ...(episodeCount === undefined ? {} : { episodeCount }),
    ...(datePublished === undefined ? {} : { datePublished }),
    actors,
    genres,
    episodes,
    canonicalUrl: url.href,
  }
}
