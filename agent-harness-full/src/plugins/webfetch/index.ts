/**
 * 网页正文抓取插件（应用层，只通过 core 公开 API 接入）。
 *
 * 提供 `fetch_page`：调用 DeepSeek 官方抓取接口 `POST /v1/tools/fetch`，
 * 把目标网页转成 Markdown 正文返回给模型。请求参数、鉴权与基址由
 * `../shared/deepseek-web.ts` 统一处理；本文件只负责目标地址校验与结果截断。
 *
 * 鉴权用 Bearer API Key：优先读 `DEEPSEEK_WEB_API_KEY`，未设置时回退到 `DEEPSEEK_API_KEY`。
 * 接口基址可用 `DEEPSEEK_BASE_URL` 覆盖，默认 `https://api.deepseek.com`。
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import type { ToolDefinition } from '../../core/tools/index.ts'
import { readString, requestJson } from '../shared/deepseek-web.ts'

const FETCH_PATH = '/v1/tools/fetch'

/** fetch_page 未指定时的正文上限。 */
export const DEFAULT_FETCH_LIMIT = 8000

/** 一行 `fetch_page` 声明可带的配置。 */
export interface FetchPageConfig {
  /** 正文的字符上限，默认 {@link DEFAULT_FETCH_LIMIT}。 */
  readonly outputLimit?: number
}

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
