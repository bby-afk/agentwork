/**
 * DeepSeek 联网接口（Search / Fetch）共用的请求工具。
 *
 * 这不是一个可被 preset 声明的插件，只是 `websearch/` 与 `webfetch/` 之间共享的
 * 内部模块：鉴权、基址归一化、错误提取与 JSON 请求都放在这里，避免两个插件
 * 各自维护一份相同实现。
 */

const DEFAULT_BASE_URL = 'https://api.deepseek.com'

/** 读取对象里的字符串字段。 */
export function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 联网接口使用的 Key；单独配置 `DEEPSEEK_WEB_API_KEY` 时可以跟对话模型分开计费。 */
function readApiKey(): string {
  const key = (process.env['DEEPSEEK_WEB_API_KEY'] ?? process.env['DEEPSEEK_API_KEY'] ?? '').trim()
  if (key.length === 0) {
    throw new Error('未设置 DEEPSEEK_WEB_API_KEY 或 DEEPSEEK_API_KEY，无法调用 DeepSeek 网页搜索与抓取接口')
  }
  return key
}

/** 把基址归一化成不带尾斜杠、不带 /v1 的形式。 */
function apiBaseUrl(): string {
  const raw = (process.env['DEEPSEEK_BASE_URL'] ?? '').trim() || DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '').replace(/\/anthropic$/, '').replace(/\/v1$/, '')
}

/** 从错误响应里尽量取出可读信息。 */
function errorMessage(text: string): string {
  try {
    const payload: unknown = JSON.parse(text)
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      const error = (payload as Record<string, unknown>)['error']
      if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
        const message = readString(error as Record<string, unknown>, 'message')
        if (message.length > 0) return message
      }
    }
  } catch {
    // 非 JSON 响应，直接回退到截断后的原文。
  }
  return text.trim().slice(0, 300) || '未知错误'
}

/**
 * 调用一个 DeepSeek 原始 JSON 接口。
 * @param label - 出现在错误信息里的接口名。
 * @param path - 相对基址的路径，例如 `/v1/tools/search`。
 * @param body - 请求体。
 * @param signal - 取消信号。
 * @returns 解析后的 JSON 对象。
 */
export async function requestJson(
  label: string,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${apiBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${readApiKey()}`,
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${label} 返回 ${response.status}：${errorMessage(text)}`)

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`${label} 返回了非 JSON 响应`)
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`${label} 返回格式错误：顶层不是对象`)
  }
  return payload as Record<string, unknown>
}
