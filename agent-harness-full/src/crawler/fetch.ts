/**
 * 受控 HTTP 客户端。
 *
 * 与裸 `fetch` 的差别都来自“礼貌抓取”这条线：
 * - 只访问白名单主机，且只允许 https；
 * - 每次请求前检查 robots.txt，并遵守 Crawl-delay；
 * - 每主机限速，失败按退避重试（尊重 `Retry-After`）；
 * - 手动跟随有限次重定向，重定向目标同样过白名单与 robots；
 * - 校验 Content-Type，限制响应体大小，超时中断。
 */

import { CrawlError } from './errors.ts'
import {
  DEFAULT_BASE_URL,
  DEFAULT_USER_AGENT,
  emptyRobots,
  parseAllowedUrl,
  parseRobots,
  RateLimiter,
  type RobotsRules,
} from './policy.ts'

/** 期望的响应类型，决定 Accept 头与 Content-Type 校验。 */
export type AcceptKind = 'html' | 'xml' | 'text'

/** 一次成功请求的结果。 */
export interface FetchTextResult {
  /** 最终地址（跟随重定向之后）。 */
  readonly url: string
  /** HTTP 状态码。 */
  readonly status: number
  /** 响应 Content-Type。 */
  readonly contentType: string
  /** 解码后的正文。 */
  readonly text: string
  /** 正文字节数。 */
  readonly bytes: number
}

/** 可注入的 fetch 实现。 */
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>

/** `HttpClient` 的配置。 */
export interface HttpClientOptions {
  /** 站点根地址，用于定位 robots.txt。 */
  readonly baseUrl?: string
  /** 精确匹配的主机白名单；默认只允许 baseUrl 的主机。 */
  readonly allowedHosts?: readonly string[]
  /** 诚实标识抓取器身份的 User-Agent。 */
  readonly userAgent?: string
  /** 单次请求超时（毫秒）。 */
  readonly timeoutMs?: number
  /** 响应体上限（字节）。 */
  readonly maxBytes?: number
  /** 最多跟随的重定向次数。 */
  readonly maxRedirects?: number
  /** 首次失败后的额外重试次数。 */
  readonly retries?: number
  /** 每主机限速器。 */
  readonly rateLimiter?: RateLimiter
  /** 测试或特殊网络环境注入的 fetch。 */
  readonly fetchImpl?: FetchLike
  /**
   * robots 规则来源：
   * - 缺省：首次请求时抓取 `/robots.txt`；
   * - `false`：不抓取，允许一切；
   * - 对象：直接使用给定规则。
   */
  readonly robots?: RobotsRules | false
  /** 重试退避使用的等待函数。 */
  readonly sleep?: (ms: number) => Promise<void>
}

/** 尚未跟随的重定向。 */
interface Redirect {
  readonly kind: 'redirect'
  readonly location: string
}

/** 一次请求（含正文读取）的结果。 */
interface Attempt {
  readonly kind: 'done'
  readonly result: FetchTextResult
}

/** 单次尝试的返回类型。 */
type AttemptOutcome = Attempt | Redirect

/** 默认重试退避上限。 */
const MAX_BACKOFF_MS = 30_000

/** 重定向状态码。 */
function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** 解析 `Retry-After`（秒数或 HTTP 日期）。 */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - Date.now())
}

/** 请求头中的 Accept。 */
function acceptHeader(kind: AcceptKind): string {
  switch (kind) {
    case 'html':
      return 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1'
    case 'xml':
      return 'application/xml,text/xml;q=0.9,*/*;q=0.1'
    case 'text':
      return 'text/plain,*/*;q=0.1'
  }
}

/** Content-Type 是否可接受。 */
function contentTypeAccepted(contentType: string, kind: AcceptKind): boolean {
  const base = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (base.length === 0) return false
  switch (kind) {
    case 'html':
      return base === 'text/html' || base === 'application/xhtml+xml'
    case 'xml':
      return base === 'application/xml'
        || base === 'text/xml'
        || base === 'text/plain'
        || base === 'application/octet-stream'
    case 'text':
      return base.startsWith('text/') || base === 'application/octet-stream'
  }
}

/** 该错误是否值得重试。 */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof CrawlError)) return false
  if (error.code === 'NETWORK' || error.code === 'TIMEOUT') return true
  if (error.code !== 'HTTP_STATUS') return false
  return error.status === 429 || (error.status !== undefined && error.status >= 500)
}

/** 把底层 fetch 异常映射成稳定错误码。 */
function networkError(error: unknown, url: URL): CrawlError {
  if (error instanceof CrawlError) return error
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new CrawlError('TIMEOUT', `请求超时：${url.href}`, { cause: error })
  }
  return new CrawlError('NETWORK', `网络错误：${url.href}`, { cause: error })
}

/**
 * robots 感知、限速、带重试的文本抓取客户端。
 */
export class HttpClient {
  private readonly baseUrl: URL
  /** 允许访问的主机白名单。 */
  readonly allowedHosts: readonly string[]
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly maxBytes: number
  private readonly maxRedirects: number
  private readonly retries: number
  private readonly rateLimiter: RateLimiter
  private readonly fetchImpl: FetchLike
  private readonly sleep: (ms: number) => Promise<void>
  private readonly injectedRobots: RobotsRules | false | undefined
  private robotsPromise: Promise<RobotsRules> | undefined

  constructor(options: HttpClientOptions = {}) {
    this.baseUrl = new URL(options.baseUrl ?? DEFAULT_BASE_URL)
    this.allowedHosts = options.allowedHosts ?? [this.baseUrl.hostname]
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.maxBytes = options.maxBytes ?? 2 * 1024 * 1024
    this.maxRedirects = options.maxRedirects ?? 5
    this.retries = Math.max(0, options.retries ?? 2)
    this.rateLimiter = options.rateLimiter ?? new RateLimiter()
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.injectedRobots = options.robots
  }

  /**
   * 抓取一个受信 URL 的文本内容。
   * @param rawUrl - 目标 URL。
   * @param accept - 期望的响应类型。
   * @returns 最终响应。
   * @throws {CrawlError} 白名单、robots、HTTP、内容类型、大小或网络失败。
   */
  async fetchText(rawUrl: string, accept: AcceptKind): Promise<FetchTextResult> {
    const robots = await this.loadRobots()
    const intervalMs = Math.max(
      this.rateLimiter.intervalMs,
      robots.crawlDelayMs(this.userAgent) ?? 0,
    )
    let url = parseAllowedUrl(rawUrl, this.allowedHosts)

    for (let redirects = 0; ; redirects += 1) {
      this.assertRobots(robots, url)
      const outcome = await this.requestWithRetries(url, accept, intervalMs)
      if (outcome.kind === 'done') return outcome.result
      if (redirects >= this.maxRedirects) {
        throw new CrawlError(
          'TOO_MANY_REDIRECTS',
          `重定向超过 ${this.maxRedirects} 次：${rawUrl}`,
        )
      }
      url = parseAllowedUrl(new URL(outcome.location, url).href, this.allowedHosts)
    }
  }

  /** 懒加载 robots.txt；4xx 视为“无规则”，其余失败拒绝抓取。 */
  private async loadRobots(): Promise<RobotsRules> {
    if (this.injectedRobots === false) return emptyRobots()
    if (this.injectedRobots !== undefined) return this.injectedRobots
    this.robotsPromise ??= this.fetchRobots()
    return this.robotsPromise
  }

  /** 抓取并解析 `/robots.txt`。 */
  private async fetchRobots(): Promise<RobotsRules> {
    const start = new URL('/robots.txt', this.baseUrl)
    let url = start
    try {
      for (let redirects = 0; ; redirects += 1) {
        const outcome = await this.requestWithRetries(url, 'text', this.rateLimiter.intervalMs)
        if (outcome.kind === 'done') return parseRobots(outcome.result.text)
        if (redirects >= this.maxRedirects) {
          throw new CrawlError('TOO_MANY_REDIRECTS', `robots.txt 重定向过多：${start.href}`)
        }
        url = parseAllowedUrl(new URL(outcome.location, url).href, this.allowedHosts)
      }
    } catch (error) {
      if (error instanceof CrawlError) {
        if (error.status !== undefined && error.status >= 400 && error.status < 500) {
          return emptyRobots()
        }
        throw new CrawlError(
          'ROBOTS_UNAVAILABLE',
          `无法确认 robots.txt，拒绝抓取：${error.message}`,
          { cause: error },
        )
      }
      throw new CrawlError('ROBOTS_UNAVAILABLE', '无法确认 robots.txt，拒绝抓取', {
        cause: error,
      })
    }
  }

  /** robots 检查失败时抛出。 */
  private assertRobots(robots: RobotsRules, url: URL): void {
    if (!robots.isAllowed(`${url.pathname}${url.search}`, this.userAgent)) {
      throw new CrawlError('ROBOTS_DISALLOWED', `robots.txt 禁止抓取：${url.pathname}${url.search}`)
    }
  }

  /** 在重试预算内完成一次请求。 */
  private async requestWithRetries(
    url: URL,
    accept: AcceptKind,
    intervalMs: number,
  ): Promise<AttemptOutcome> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      if (attempt > 0) {
        const retryAfter = lastError instanceof CrawlError ? lastError.retryAfterMs : undefined
        await this.sleep(retryAfter ?? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1)))
      }
      try {
        return await this.fetchOnce(url, accept, intervalMs)
      } catch (error) {
        if (!isRetryable(error) || attempt === this.retries) throw error
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new CrawlError('NETWORK', `请求失败：${url.href}`)
  }

  /** 执行一次 HTTP 请求并读取（受限）正文。 */
  private async fetchOnce(
    url: URL,
    accept: AcceptKind,
    intervalMs: number,
  ): Promise<AttemptOutcome> {
    await this.rateLimiter.wait(url.hostname, intervalMs)

    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: acceptHeader(accept),
          'user-agent': this.userAgent,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw networkError(error, url)
    }

    const contentType = response.headers.get('content-type') ?? ''
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))

    if (isRedirectStatus(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (location === null) {
        throw new CrawlError('HTTP_STATUS', `重定向缺少 Location：${url.href}`, {
          status: response.status,
        })
      }
      return { kind: 'redirect', location }
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new CrawlError(
        'HTTP_STATUS',
        `HTTP ${response.status}：${url.href}`,
        retryAfterMs === undefined
          ? { status: response.status }
          : { status: response.status, retryAfterMs },
      )
    }

    if (!contentTypeAccepted(contentType, accept)) {
      await response.body?.cancel().catch(() => {})
      throw new CrawlError(
        'UNEXPECTED_CONTENT_TYPE',
        `Content-Type 不符合预期（${accept}）：${contentType || '缺失'} @ ${url.href}`,
      )
    }

    let text: string
    let bytes: number
    try {
      ({ text, bytes } = await this.readCapped(response))
    } catch (error) {
      throw networkError(error, url)
    }
    return {
      kind: 'done',
      result: { url: url.href, status: response.status, contentType, text, bytes },
    }
  }

  /** 流式读取正文并在超过上限时中断。 */
  private async readCapped(response: Response): Promise<{ text: string; bytes: number }> {
    if (response.body === null) {
      const buffer = new Uint8Array(await response.arrayBuffer())
      if (buffer.byteLength > this.maxBytes) {
        throw new CrawlError(
          'RESPONSE_TOO_LARGE',
          `响应超过 ${this.maxBytes} 字节：${response.url || 'unknown'}`,
        )
      }
      return { text: new TextDecoder().decode(buffer), bytes: buffer.byteLength }
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      bytes += value.byteLength
      if (bytes > this.maxBytes) {
        await reader.cancel().catch(() => {})
        throw new CrawlError('RESPONSE_TOO_LARGE', `响应超过 ${this.maxBytes} 字节`)
      }
      chunks.push(value)
    }

    const buffer = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      buffer.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { text: new TextDecoder().decode(buffer), bytes }
  }
}
