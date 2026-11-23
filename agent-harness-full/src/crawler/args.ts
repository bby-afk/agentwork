/**
 * 命令行参数解析（与入口分离，便于测试）。
 */

import { DEFAULT_DB_PATH, type CrawlOptions } from './crawl.ts'
import { DEFAULT_SITEMAP_URL } from './policy.ts'

/** 解析后的命令行参数。 */
export interface CliOptions extends CrawlOptions {
  readonly help: boolean
}

/** `--help` 文本。 */
export const USAGE = `用法：npm run crawl -- [选项]

选项：
  --db <path>         SQLite 文件，默认 ${DEFAULT_DB_PATH}
  --sitemap <url>     sitemap 地址，默认 ${DEFAULT_SITEMAP_URL}
  --limit <n>         最多处理 n 个详情页，0 表示不限，默认 50
  --rate <n>          每秒请求数，默认 1
  --retries <n>       首次失败后的重试次数，默认 2
  --max-attempts <n>  单个 URL 的最大尝试次数，默认 3
  --dry-run           只抓 sitemap 并统计详情页数量
  --help              显示本说明

只抓取 robots.txt 允许的元数据页面，不访问播放页、不下载视频。`

/** 读取下一个参数值。 */
function nextValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`缺少 ${flag} 的值`)
  }
  return value
}

/** 解析整数。 */
function parseInteger(raw: string, flag: string, allowZero: boolean): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${flag} 需要${allowZero ? '非负' : '正'}整数：${raw}`)
  }
  return value
}

/**
 * 解析命令行参数。
 * @param argv - 不含 node 与脚本名的参数。
 * @throws {Error} 参数缺失、重复或未知时。
 */
export function parseArgs(argv: readonly string[]): CliOptions {
  let dbPath: string | undefined
  let sitemapUrl: string | undefined
  let limit: number | undefined
  let ratePerSecond: number | undefined
  let retries: number | undefined
  let maxAttempts: number | undefined
  let dryRun = false
  let help = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    switch (arg) {
      case '--db':
        dbPath = nextValue(argv, index, arg)
        index += 1
        break
      case '--sitemap':
        sitemapUrl = nextValue(argv, index, arg)
        index += 1
        break
      case '--limit':
        limit = parseInteger(nextValue(argv, index, arg), arg, true)
        index += 1
        break
      case '--rate':
        ratePerSecond = parseInteger(nextValue(argv, index, arg), arg, false)
        index += 1
        break
      case '--retries':
        retries = parseInteger(nextValue(argv, index, arg), arg, true)
        index += 1
        break
      case '--max-attempts':
        maxAttempts = parseInteger(nextValue(argv, index, arg), arg, false)
        index += 1
        break
      case '--dry-run':
        dryRun = true
        break
      case '--help':
      case '-h':
        help = true
        break
      default:
        throw new Error(`未知参数：${arg}`)
    }
  }

  return {
    ...(dbPath === undefined ? {} : { dbPath }),
    ...(sitemapUrl === undefined ? {} : { sitemapUrl }),
    ...(limit === undefined ? {} : { limit }),
    ...(ratePerSecond === undefined ? {} : { ratePerSecond }),
    ...(retries === undefined ? {} : { retries }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(dryRun ? { dryRun: true } : {}),
    help,
  }
}
