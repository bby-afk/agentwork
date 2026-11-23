/**
 * sitemap 解析与 URL 过滤。
 *
 * 只读取 `<loc>`，不跟随 sitemap index；M1 使用站点提供的详情页清单。
 * `/player/` 下的播放路径由 robots 与详情页过滤器双重排除。
 */

import { DEFAULT_BASE_URL, isDetailUrl, parseAllowedUrl } from './policy.ts'

const LOC_PATTERN = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi

/** 解码 sitemap 中常见的 XML 实体。 */
export function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, decimal: string) => {
      const code = Number.parseInt(decimal, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/g, '&')
}

/**
 * 提取 sitemap 中的全部 `<loc>`。
 * @param xml - sitemap 或 sitemap index 内容。
 * @returns 去重后的 URL 列表。
 */
export function parseSitemapLocs(xml: string): string[] {
  const seen = new Set<string>()
  for (const match of xml.matchAll(LOC_PATTERN)) {
    const raw = match[1]
    if (raw === undefined) continue
    const value = decodeXml(raw.trim())
    if (value.length > 0) seen.add(value)
  }
  return [...seen]
}

/**
 * 从 sitemap URL 列表中筛出站内详情页。
 * @param locs - sitemap 的 `<loc>` 列表。
 * @param allowedHosts - 主机白名单，默认站点主机。
 * @returns 合法的 `/detail?series_id=...` URL。
 */
export function filterDetailUrls(
  locs: readonly string[],
  allowedHosts: readonly string[] = [new URL(DEFAULT_BASE_URL).hostname],
): string[] {
  const seen = new Set<string>()
  const urls: string[] = []
  for (const loc of locs) {
    try {
      const url = parseAllowedUrl(loc, allowedHosts)
      if (!isDetailUrl(url)) continue
      if (!seen.has(url.href)) {
        seen.add(url.href)
        urls.push(url.href)
      }
    } catch {
      // 非白名单、非 https 或畸形 URL 直接跳过。
    }
  }
  return urls
}
