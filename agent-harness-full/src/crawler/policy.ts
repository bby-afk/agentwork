/**
 * 抓取策略：域名白名单、robots.txt 解析与每主机限速。
 *
 * 这一层只做“能不能抓”和“多久抓一次”，不负责重试与响应解析。
 * robots 规则按 RFC 9309 的常用子集实现：`*` 通配、`$` 结尾锚定、
 * 最长匹配优先、同长度 Allow 优先。
 */

import { CrawlError } from './errors.ts'

/** 站点根地址。 */
export const DEFAULT_BASE_URL = 'https://hongguoduanju.com'

/** 默认 sitemap：详情页清单。 */
export const DEFAULT_SITEMAP_URL = `${DEFAULT_BASE_URL}/seo-important.xml`

/** 默认 User-Agent；诚实标识自己，不伪装浏览器。 */
export const DEFAULT_USER_AGENT = 'agent-harness-crawler/0.1 (+metadata-only)'

/** 一条 Allow/Disallow 规则。 */
export interface RobotsRule {
  readonly allow: boolean
  readonly pattern: string
}

/** 一组针对若干 User-Agent 的规则。 */
export interface RobotsGroup {
  readonly agents: readonly string[]
  readonly rules: readonly RobotsRule[]
  readonly crawlDelayMs?: number
}

/** 解析后的 robots.txt。 */
export interface RobotsRules {
  /** 全部规则组，便于调试。 */
  readonly groups: readonly RobotsGroup[]
  /**
   * 判断一个路径（含查询字符串）是否允许抓取。
   * @param pathWithQuery - 例如 `/detail?series_id=1`。
   * @param userAgent - 抓取器自己的 User-Agent。
   */
  isAllowed(pathWithQuery: string, userAgent: string): boolean
  /**
   * 该 User-Agent 适用的 Crawl-delay。
   * @param userAgent - 抓取器自己的 User-Agent。
   * @returns 毫秒；没有声明时为 undefined。
   */
  crawlDelayMs(userAgent: string): number | undefined
}

/** 把 robots 的 glob 模式转成正则。 */
function patternToRegExp(pattern: string): RegExp {
  let source = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      source += '.*'
      continue
    }
    if (char === '$' && index === pattern.length - 1) {
      source += '$'
      continue
    }
    source += char !== undefined && /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : (char ?? '')
  }
  return new RegExp(source)
}

/** 规范化模式：必须以 `/` 开头。 */
function normalizePattern(pattern: string): string {
  return pattern.startsWith('/') ? pattern : `/${pattern}`
}

/** 解析后的规则实现。 */
class ParsedRobots implements RobotsRules {
  readonly groups: readonly RobotsGroup[]

  constructor(groups: readonly RobotsGroup[]) {
    this.groups = groups
  }

  isAllowed(pathWithQuery: string, userAgent: string): boolean {
    const rules = this.rulesFor(userAgent)
    let best: RobotsRule | undefined
    for (const rule of rules) {
      if (!patternToRegExp(rule.pattern).test(pathWithQuery)) continue
      if (best === undefined || rule.pattern.length > best.pattern.length) {
        best = rule
      } else if (rule.pattern.length === best.pattern.length && rule.allow) {
        best = rule
      }
    }
    return best === undefined ? true : best.allow
  }

  crawlDelayMs(userAgent: string): number | undefined {
    for (const group of this.groupsFor(userAgent)) {
      if (group.crawlDelayMs !== undefined) return group.crawlDelayMs
    }
    return undefined
  }

  /** 选出对当前 UA 生效的规则。 */
  private rulesFor(userAgent: string): readonly RobotsRule[] {
    return this.groupsFor(userAgent).flatMap(group => group.rules)
  }

  /**
   * 选择最具体的 UA 组：非 `*` 的 token 最长者优先；
   * 没有匹配的具体组时退回 `*` 组。
   */
  private groupsFor(userAgent: string): RobotsGroup[] {
    const uaLower = userAgent.toLowerCase()
    let bestTokenLength = 0
    const specific: RobotsGroup[] = []
    const wildcard: RobotsGroup[] = []

    for (const group of this.groups) {
      for (const agent of group.agents) {
        const token = agent.toLowerCase()
        if (token === '*') {
          wildcard.push(group)
          break
        }
        if (!uaLower.includes(token)) continue
        if (token.length > bestTokenLength) {
          bestTokenLength = token.length
          specific.length = 0
          specific.push(group)
        } else if (token.length === bestTokenLength) {
          specific.push(group)
        }
        break
      }
    }

    return specific.length > 0 ? specific : wildcard
  }
}

/** 空 robots（允许一切）。 */
export function emptyRobots(): RobotsRules {
  return new ParsedRobots([])
}

/**
 * 解析 robots.txt。
 * @param text - robots.txt 内容。
 * @returns 可查询的规则对象；空文本表示允许一切。
 */
export function parseRobots(text: string): RobotsRules {
  const groups: RobotsGroup[] = []
  let agents: string[] = []
  let rules: RobotsRule[] = []
  let crawlDelayMs: number | undefined
  let hasDirectives = false

  const pushGroup = (): void => {
    if (agents.length === 0) return
    groups.push(crawlDelayMs === undefined
      ? { agents, rules }
      : { agents, rules, crawlDelayMs })
    agents = []
    rules = []
    crawlDelayMs = undefined
    hasDirectives = false
  }

  for (const rawLine of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (line.length === 0) {
      pushGroup()
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()

    if (key === 'user-agent') {
      if (hasDirectives) pushGroup()
      agents.push(value.toLowerCase())
      continue
    }

    if (key === 'allow' || key === 'disallow') {
      hasDirectives = true
      if (value.length === 0) continue
      rules.push({ allow: key === 'allow', pattern: normalizePattern(value) })
      continue
    }

    if (key === 'crawl-delay') {
      hasDirectives = true
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds >= 0) {
        crawlDelayMs = Math.round(seconds * 1000)
      }
    }
  }
  pushGroup()
  return new ParsedRobots(groups)
}

/** 每主机限速器。 */
export interface RateLimiterOptions {
  /** 默认请求间隔（毫秒）。 */
  readonly intervalMs?: number
  /** 测试可注入的时钟。 */
  readonly now?: () => number
  /** 测试可注入的等待函数。 */
  readonly sleep?: (ms: number) => Promise<void>
}

/**
 * 按主机串行排队，保证两次请求之间至少间隔 `intervalMs`。
 * 并发调用会得到错开的计划时间。
 */
export class RateLimiter {
  /** 默认请求间隔（毫秒）。 */
  readonly intervalMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly nextAt = new Map<string, number>()

  constructor(options: RateLimiterOptions = {}) {
    this.intervalMs = options.intervalMs ?? 1000
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  /**
   * 等待当前主机的下一个可用时间。
   * @param host - 主机名。
   * @param intervalMs - 覆盖默认间隔（例如 robots 的 Crawl-delay）。
   */
  async wait(host: string, intervalMs = this.intervalMs): Promise<void> {
    const interval = Math.max(0, intervalMs)
    const now = this.now()
    const scheduled = Math.max(now, this.nextAt.get(host) ?? 0)
    this.nextAt.set(host, scheduled + interval)
    const delay = scheduled - now
    if (delay > 0) await this.sleep(delay)
  }
}

/**
 * 校验并解析一个允许抓取的 URL。
 * @param raw - 原始 URL。
 * @param allowedHosts - 精确匹配的主机白名单。
 * @returns 解析后的 URL。
 * @throws {CrawlError} 协议、凭据、端口或主机不被允许时。
 */
export function parseAllowedUrl(raw: string, allowedHosts: readonly string[]): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch (error) {
    throw new CrawlError('URL_NOT_ALLOWED', `不是合法 URL：${raw}`, { cause: error })
  }
  if (url.protocol !== 'https:') {
    throw new CrawlError('URL_NOT_ALLOWED', `只允许 https：${url.href}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new CrawlError('URL_NOT_ALLOWED', `URL 不能携带凭据：${url.href}`)
  }
  if (url.port !== '' && url.port !== '443') {
    throw new CrawlError('URL_NOT_ALLOWED', `只允许默认端口：${url.href}`)
  }
  if (!allowedHosts.includes(url.hostname)) {
    throw new CrawlError('URL_NOT_ALLOWED', `主机不在白名单：${url.hostname}`)
  }
  return url
}

/**
 * 是否为站内详情页。
 * @param url - 已解析 URL。
 * @returns 路径为 `/detail` 且 `series_id` 为数字时为 true。
 */
export function isDetailUrl(url: URL): boolean {
  if (url.pathname !== '/detail') return false
  const seriesId = url.searchParams.get('series_id')
  return seriesId !== null && /^\d+$/.test(seriesId)
}
