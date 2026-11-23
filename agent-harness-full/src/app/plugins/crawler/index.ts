/**
 * 短剧元数据的只读查询工具。
 *
 * 抓取由独立进程完成（`npm run crawl`），这里只把已经落库的结果开给 agent：
 * 两个工具都以 readOnly 方式打开 SQLite —— 不建表、不写入、也不发任何网络请求。
 *
 * 没显式指定库位置、而 `data/hongguo.sqlite` 又不存在时（刚 clone 下来还没爬过），
 * 退回读随仓库发布的 `share/sample.sqlite`，并在结果里说明这是示例库。
 * 显式传 `dbPath` 时不做退回：那种调用多半是测试，读不到就该直接报错。
 *
 * 集数清单里的 `/player/` 地址是元数据而非待抓链接：站点 robots.txt 禁止抓取播放页，
 * persona 里也明确要求不许把它们交给 fetch_page。
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { DEFAULT_DB_PATH } from '../../../crawler/crawl.ts'
import { CrawlStore } from '../../../crawler/state.ts'
import type { CrawlStats, SeriesSummary, StoredSeries } from '../../../crawler/state.ts'
import type { ToolDefinition } from '../../core/tools/index.ts'

/** 列剧时默认与最多返回几部。 */
const DEFAULT_SERIES_LIMIT = 5
const MAX_SERIES_LIMIT = 20

/** 取整部剧时默认与最多列出几集。 */
const DEFAULT_EPISODE_LIMIT = 10
const MAX_EPISODE_LIMIT = 50

/** 简介的字符上限。 */
const DESCRIPTION_LIMIT = 160

/** 随仓库发布的示例库：按相对本文件的位置解析，不受进程工作目录影响。 */
export const SAMPLE_DB_PATH = fileURLToPath(new URL('../../../../share/sample.sqlite', import.meta.url))

/** 改用示例库时附在结果末尾的说明。 */
const SAMPLE_NOTE = '注意：以上是随仓库发布的示例库（20 部剧），不是站点全量；跑过 npm run crawl 后会自动改读 data/hongguo.sqlite。'

/** 取一个非空字符串参数。 */
function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** 取一个数字参数，夹进 `[1, max]`。 */
function numberArg(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const value = args[key]
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(1, Math.trunc(raw)))
}

/** 时间戳渲染成 UTC 的 `YYYY-MM-DD HH:mm`，不依赖运行环境的时区。 */
function formatTime(milliseconds: number): string {
  return `${new Date(milliseconds).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** 截断长文本。 */
function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** 把队列与入库量渲染成一段文本。 */
function renderStats(dbPath: string, stats: CrawlStats, sourceNote: string): string {
  const lines = [
    `数据文件：${dbPath}`,
    `抓取队列：待抓 ${stats.urls.pending} · 失败 ${stats.urls.failed} · 已完成 ${stats.urls.done}`,
    `已入库：剧集 ${stats.series} 部 · 集数清单 ${stats.episodes} 条`,
    '查具体内容用 search_series（按标题，或按 series_id 取整部剧）。',
  ]
  if (sourceNote.length > 0) lines.push(sourceNote)
  return lines.join('\n')
}

/** 渲染一行检索结果。 */
function renderSummary(row: SeriesSummary, index: number): string {
  const declared = row.episodeCount === undefined ? '' : `站点标称 ${row.episodeCount} 集，`
  return `${index + 1}. ${row.title} — ${declared}清单 ${row.storedEpisodes} 条 · series_id=${row.seriesId} · ${formatTime(row.updatedAt)}`
}

/** 渲染一部剧的详情与集数清单。 */
function renderSeries(series: StoredSeries, episodeLimit: number): string {
  const head = [
    series.title,
    `series_id：${series.seriesId}`,
    `标签：${series.genres.length === 0 ? '无' : series.genres.join('、')}`,
    `集数：${series.episodeCount ?? series.episodes.length}（清单已入库 ${series.episodes.length} 条）`,
    `详情页：${series.canonicalUrl}`,
    `抓取于：${formatTime(series.updatedAt)}`,
  ]
  if (series.description.length > 0) head.push(`简介：${clip(series.description, DESCRIPTION_LIMIT)}`)
  if (series.episodeCount !== undefined && series.episodeCount !== series.episodes.length) {
    head.push(`注意：站点标称 ${series.episodeCount} 集，清单只有 ${series.episodes.length} 条。`)
  }
  if (series.episodes.length === 0) {
    head.push('集数清单：库里没有这一部的记录。')
    return head.join('\n')
  }

  const listed = series.episodes.slice(0, episodeLimit)
  const lines = listed.map(
    episode => `第${episode.ordinal}集 ${episode.url}`,
  )
  head.push(`集数清单（列出前 ${listed.length} 集，播放地址只是元数据，禁止抓取）：`)
  head.push(...lines)
  if (series.episodes.length > listed.length) {
    head.push(`…其余 ${series.episodes.length - listed.length} 集未列出，加大 limit 可多看。`)
  }
  return head.join('\n')
}

/** `crawler` 一行可带的配置。 */
export interface CrawlerToolConfig {
  /** SQLite 路径；不给就用 `data/hongguo.sqlite`，它不存在时退回示例库。 */
  readonly dbPath?: string
}

/**
 * 决定读哪个库文件。
 * 显式指定 `dbPath` 时照它来，读不到就报错；只有走默认位置、且默认库不存在时，
 * 才退回随仓库发布的示例库，让刚 clone 的人也能立刻查到东西。
 * @param config - 插件声明里的配置。
 * @param exists - 文件是否存在，注入以便离线单测覆盖三个分支。
 * @returns 实际要打开的路径，以及是否用上了示例库。
 */
export function resolveCrawlerDb(
  config: CrawlerToolConfig,
  exists: (path: string) => boolean,
): { dbPath: string; usingSample: boolean } {
  if (config.dbPath !== undefined) return { dbPath: config.dbPath, usingSample: false }
  if (exists(DEFAULT_DB_PATH)) return { dbPath: DEFAULT_DB_PATH, usingSample: false }
  if (exists(SAMPLE_DB_PATH)) return { dbPath: SAMPLE_DB_PATH, usingSample: true }
  // 两处都没有：报默认路径，让人知道该往哪儿爬出数据来。
  return { dbPath: DEFAULT_DB_PATH, usingSample: false }
}

/**
 * 构造爬虫元数据的两个只读工具。
 * @param config - 数据库位置。
 * @returns 注册进 Scope 的工具定义。
 */
export function createCrawlerTools(config: CrawlerToolConfig = {}): ToolDefinition[] {
  const { dbPath, usingSample } = resolveCrawlerDb(config, existsSync)
  const sourceNote = usingSample ? SAMPLE_NOTE : ''
  /** 结果末尾带上数据来源的说明。 */
  const annotate = (text: string): string => (sourceNote.length === 0 ? text : `${text}\n${sourceNote}`)

  // 每次调用现开现关：工具是被模型随手调的，不该长期占着文件句柄。
  const open = (): CrawlStore => {
    try {
      return new CrawlStore(dbPath, { readOnly: true })
    } catch (error) {
      throw new Error(`读不到抓取数据库 ${dbPath}，先跑一次 npm run crawl 再查`, { cause: error })
    }
  }

  const statusTool: ToolDefinition = {
    name: 'crawl_status',
    description:
      '查看短剧元数据的抓取进度：队列还剩多少条、库里已有多少部剧和多少条集数清单。只读本地 SQLite，不联网、不会触发抓取。',
    parameters: { type: 'object', properties: {} },
    permission: 'filesystem-read',
    execute: async () => {
      const store = open()
      try {
        return renderStats(dbPath, store.stats(), sourceNote)
      } finally {
        store.close()
      }
    },
  }

  const searchTool: ToolDefinition = {
    name: 'search_series',
    description:
      '在已入库的短剧元数据里查内容：给 query 就按标题模糊匹配，给 series_id 就返回那部剧的详情与集数清单。只读本地数据，不联网。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: `标题关键词，子串匹配；留空则按最近入库的顺序返回前 ${DEFAULT_SERIES_LIMIT} 部`,
        },
        series_id: { type: 'string', description: '剧的 ID；给出它时改为返回这部剧的详情与集数清单' },
        limit: {
          type: 'number',
          description: `条数：列剧默认 ${DEFAULT_SERIES_LIMIT}（上限 ${MAX_SERIES_LIMIT}）；按 series_id 查询时是列出的集数（默认 ${DEFAULT_EPISODE_LIMIT}，上限 ${MAX_EPISODE_LIMIT}）`,
        },
      },
    },
    permission: 'filesystem-read',
    execute: async (args) => {
      const seriesId = stringArg(args, 'series_id')
      const store = open()
      try {
        if (seriesId !== undefined) {
          const found = store.getSeries(seriesId)
          if (found === undefined) return annotate(`库里没有 series_id=${seriesId} 的剧，改用 query 按标题查一次。`)
          return annotate(renderSeries(found, numberArg(args, 'limit', DEFAULT_EPISODE_LIMIT, MAX_EPISODE_LIMIT)))
        }
        const keyword = stringArg(args, 'query') ?? ''
        const rows = store.searchSeries({
          keyword,
          limit: numberArg(args, 'limit', DEFAULT_SERIES_LIMIT, MAX_SERIES_LIMIT),
        })
        if (rows.length === 0) {
          return keyword.length === 0
            ? '库里还没有任何剧集，先跑 npm run crawl。'
            : annotate(`标题里没有匹配「${keyword}」的剧（关键词按字面匹配，试试更短的词）。`)
        }
        return annotate([`匹配 ${rows.length} 部：`, ...rows.map((row, index) => renderSummary(row, index))].join('\n'))
      } finally {
        store.close()
      }
    },
  }

  return [statusTool, searchTool]
}
