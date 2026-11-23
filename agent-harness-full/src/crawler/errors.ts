/**
 * 抓取器使用的稳定错误码。
 *
 * 工具结果和数据库的 `last_error` 都按 code 路由，不解析错误文本。
 */

/** 抓取失败的稳定分类。 */
export type CrawlErrorCode =
  | 'URL_NOT_ALLOWED'
  | 'ROBOTS_DISALLOWED'
  | 'ROBOTS_UNAVAILABLE'
  | 'HTTP_STATUS'
  | 'RESPONSE_TOO_LARGE'
  | 'UNEXPECTED_CONTENT_TYPE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'TOO_MANY_REDIRECTS'
  | 'PARSE_FAILED'

/** 带稳定 code 的抓取错误。 */
export class CrawlError extends Error {
  /** 稳定失败码。 */
  readonly code: CrawlErrorCode
  /** HTTP 状态码（如果失败发生在响应之后）。 */
  readonly status?: number
  /** 服务端要求的重试等待（来自 `Retry-After`）。 */
  readonly retryAfterMs?: number

  /**
   * @param code - 稳定失败码。
   * @param message - 人类可读的诊断。
   * @param options - 可选的 HTTP 状态、重试等待与底层原因。
   */
  constructor(
    code: CrawlErrorCode,
    message: string,
    options: { cause?: unknown; status?: number; retryAfterMs?: number } = {},
  ) {
    super(message, options.cause === undefined ? {} : { cause: options.cause })
    this.name = 'CrawlError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
  }
}

/** 提取错误文本，兼容非 Error 抛出值。 */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
