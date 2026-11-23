/**
 * M1 元数据抓取流程：sitemap → 详情页 → SQLite。
 *
 * 只读取 sitemap 中列出的 `/detail` 页面，不进入 `/player/` 下的播放页。
 * 队列状态在 SQLite 里，进程中断后可以接着跑。
 */

import { describeError, CrawlError } from './errors.ts'
import { extractSeries } from './extract.ts'
import { HttpClient } from './fetch.ts'
import { DEFAULT_SITEMAP_URL, RateLimiter } from './policy.ts'
import { filterDetailUrls, parseSitemapLocs } from './sitemap.ts'
import { CrawlStore, type CrawlStats } from './state.ts'

/** 默认数据库路径。 */
export const DEFAULT_DB_PATH = 'data/hongguo.sqlite'

/** 一次抓取的配置。 */
export interface CrawlOptions {
  /** SQLite 文件路径，默认 `data/hongguo.sqlite`。 */
  readonly dbPath?: string
  /** 详情页 sitemap，默认站点提供的清单。 */
  readonly sitemapUrl?: string
  /** 本次最多处理多少个详情页；0 表示不限，默认 50。 */
  readonly limit?: number
  /** 每秒请求数，默认 1。注入 client 时忽略。 */
  readonly ratePerSecond?: number
  /** 首次失败后的重试次数，默认 2。注入 client 时忽略。 */
  readonly retries?: number
  /** 单个 URL 的最大尝试次数，默认 3。 */
  readonly maxAttempts?: number
  /** 只抓 sitemap 并统计详情页数量，不写数据库。 */
  readonly dryRun?: boolean
  /** 注入的存储（测试用）；不注入时按 `dbPath` 创建并负责关闭。 */
  readonly store?: CrawlStore
  /** 注入的 HTTP 客户端（测试用）。 */
  readonly client?: HttpClient
  /** 进度输出；默认静默。 */
  readonly log?: (line: string) => void
}

/** 一次抓取的结果。 */
export interface CrawlSummary {
  /** 本次新入队的 URL 数。 */
  readonly enqueued: number
  /** 本次处理的 URL 数（成功 + 失败）。 */
  readonly processed: number
  /** 成功入库的剧集数。 */
  readonly saved: number
  /** 处理失败的 URL 数。 */
  readonly failed: number
  /** 数据库中的累计状态；dry-run 时省略。 */
  readonly stats?: CrawlStats
}

/** 按 `ratePerSecond` 构造默认客户端。 */
function createClient(options: CrawlOptions): HttpClient {
  const rate = options.ratePerSecond ?? 1
  if (!(rate > 0)) throw new RangeError(`ratePerSecond 必须大于 0：${rate}`)
  return new HttpClient({
    rateLimiter: new RateLimiter({ intervalMs: Math.max(1, Math.round(1000 / rate)) }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
  })
}

/**
 * 抓取详情页元数据。
 * @param options - 抓取配置。
 * @returns 本次处理的统计。
 * @throws {CrawlError} sitemap 抓取失败或参数非法时。
 */
export async function crawlMetadata(options: CrawlOptions = {}): Promise<CrawlSummary> {
  const limit = options.limit ?? 50
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`limit 必须是非负整数：${limit}`)
  }
  const maxAttempts = options.maxAttempts ?? 3
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts 必须是正整数：${maxAttempts}`)
  }

  const log = options.log ?? (() => {})
  const client = options.client ?? createClient(options)

  const sitemap = await client.fetchText(options.sitemapUrl ?? DEFAULT_SITEMAP_URL, 'xml')
  const detailUrls = filterDetailUrls(parseSitemapLocs(sitemap.text), client.allowedHosts)
  if (options.dryRun === true) {
    for (const url of detailUrls) log(`would fetch ${url}`)
    return { enqueued: detailUrls.length, processed: 0, saved: 0, failed: 0 }
  }

  const store = options.store ?? new CrawlStore(options.dbPath ?? DEFAULT_DB_PATH)
  const ownsStore = options.store === undefined
  try {
    const recovered = store.recoverRunning()
    if (recovered > 0) log(`recovered ${recovered} interrupted url(s)`)

    let enqueued = 0
    for (const url of detailUrls) {
      if (store.enqueue(url, 'detail')) enqueued += 1
    }
    log(`enqueued ${enqueued} new detail url(s) of ${detailUrls.length}`)

    let processed = 0
    let saved = 0
    let failed = 0
    while (limit === 0 || processed < limit) {
      const item = store.claimNext()
      if (item === undefined) break
      processed += 1

      try {
        const page = await client.fetchText(item.url, 'html')
        const record = extractSeries(page.text, item.url)
        if (record === undefined) {
          throw new CrawlError('PARSE_FAILED', `详情页缺少 TVSeries JSON-LD：${item.url}`)
        }
        store.upsertSeries(record, item.url)
        store.markDone(item.url)
        saved += 1
        log(`saved ${record.seriesId}\t${record.title}\t${record.episodes.length} 集`)
      } catch (error) {
        failed += 1
        const detail = error instanceof CrawlError
          ? `${error.code}: ${error.message}`
          : describeError(error)
        store.markFailed(item.url, detail, Date.now(), maxAttempts)
        log(`failed ${item.url}\t${detail}`)
      }
    }

    return { enqueued, processed, saved, failed, stats: store.stats() }
  } finally {
    if (ownsStore) store.close()
  }
}
