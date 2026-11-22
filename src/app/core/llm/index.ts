/**
 * 最小 LLM 适配层。
 *
 * 职责与生产仓库的 `packages/llm/*` 对应：
 * - 定义会话与循环共用的消息、工具声明和调用配置；
 * - 实现 DeepSeek 的 OpenAI 兼容接口 `POST /chat/completions`；
 * - 提供按脚本返回响应的 Mock 客户端，让没有 API Key 的环境也能跑通整条链路。
 *
 * 生产实现有一整套 wire 扩展（reasoning、tool 增量、流式重组等）。
 * 这里只保留“请求 → 一条完整消息”这一条路径，便于看清主流程。
 */

import { randomUUID } from 'node:crypto'

/** 一条消息的稳定标识。 */
export type MessageId = string

/** 一次工具调用的稳定标识，用于把调用和结果配对。 */
export type ToolCallId = string

/** 模型可见的文本块。 */
export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** 模型请求的一次工具调用；`arguments` 保留模型产出的原始 JSON 字符串。 */
export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: ToolCallId
  readonly name: string
  readonly arguments: string
}

/** 一条 assistant 消息的内容：文本与工具调用可以同时出现。 */
export type AssistantContent = TextBlock | ToolCallBlock

/** 系统提示词。 */
export interface SystemMessage {
  readonly id: MessageId
  readonly role: 'system'
  readonly content: readonly TextBlock[]
}

/** 用户消息的来源；`agent` 表示由 harness 注入的上下文，而非直接的人类输入。 */
export type UserMessageSource =
  | { readonly kind: 'user' }
  | { readonly kind: 'agent'; readonly reason: string }

/** 一条用户消息。 */
export interface UserMessage {
  readonly id: MessageId
  readonly role: 'user'
  readonly content: readonly TextBlock[]
  readonly source: UserMessageSource
}

/** 工具增删消息的内容块。 */
export type DeveloperContent =
  | TextBlock
  | { readonly type: 'tool-addition'; readonly toolName: string }
  | { readonly type: 'tool-removal'; readonly toolName: string }

/** 会话运行期间的工具变更通知。 */
export interface DeveloperMessage {
  readonly id: MessageId
  readonly role: 'developer'
  readonly content: readonly DeveloperContent[]
}

/** 一条 assistant 消息。 */
export interface AssistantMessage {
  readonly id: MessageId
  readonly role: 'assistant'
  readonly content: readonly AssistantContent[]
}

/** 一条工具结果消息；失败也作为正常消息回灌给模型。 */
export interface ToolResultMessage {
  readonly id: MessageId
  readonly role: 'tool'
  readonly toolCallId: ToolCallId
  readonly isError: boolean
  readonly content: readonly TextBlock[]
  readonly source: { readonly kind: 'tool'; readonly callId: ToolCallId }
}

/** 会话历史中的一条消息。 */
export type Message =
  | SystemMessage
  | DeveloperMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage

/** 发给模型的工具声明（JSON Schema）。 */
export interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** 一次模型调用的配置。 */
export interface LlmCallConfig {
  /** 提供方名称；最小实现只实现 DeepSeek。 */
  readonly provider: string
  /** 模型 id，例如 `deepseek-chat`。 */
  readonly model: string
  /** 采样温度。 */
  readonly temperature?: number
  /** 单次响应的最大输出 token。 */
  readonly maxTokens?: number
}

/** 结构化失败事实，可原样写进会话日志。 */
export interface LlmFailure {
  readonly message: string
  /** 稳定的失败码，调用方按 code 路由，不解析错误文本。 */
  readonly code: string
}

/** token 用量。 */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 模型结束一轮的原因。 */
export type ChatFinishReason = 'stop' | 'tool-calls' | 'length' | 'unknown'

/** 一次模型请求。 */
export interface ChatRequest {
  readonly config: LlmCallConfig
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
  readonly signal?: AbortSignal
}

/** 一次模型响应。 */
export interface ChatResponse {
  readonly message: AssistantMessage
  readonly finishReason: ChatFinishReason
  readonly usage?: TokenUsage
}

/** 循环只依赖这个接口，便于测试注入 Mock 实现。 */
export interface ChatClient {
  /**
   * 发起一次模型调用。
   * @param request - 调用配置、完整消息历史、工具声明与取消信号。
   * @returns 一条 assistant 消息及其结束原因。
   */
  chat(request: ChatRequest): Promise<ChatResponse>
}

/**
 * 创建一个消息 id。
 * @param prefix - 便于阅读的前缀。
 * @returns 前缀加随机值；不参与语义。
 */
export function newMessageId(prefix = 'msg'): MessageId {
  return `${prefix}_${randomUUID()}`
}

/**
 * 构造一个文本块。
 * @param text - 文本内容。
 * @returns 文本块。
 */
export function textBlock(text: string): TextBlock {
  return { type: 'text', text }
}

/**
 * 拼接一条消息中的全部文本块。
 * @param message - 任意角色的一条消息。
 * @returns 按顺序拼接的文本；没有文本块时返回空字符串。
 */
export function messageText(message: Message): string {
  return message.content
    .filter((block): block is TextBlock => block.type === 'text')
    .map(block => block.text)
    .join('')
}

// ---------------------------------------------------------------------------
// DeepSeek 客户端
// ---------------------------------------------------------------------------

/** 稳定的失败分类。 */
export type LlmErrorCode =
  | 'MISSING_API_KEY'
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'HTTP'
  | 'NETWORK'
  | 'ABORTED'
  | 'MALFORMED'

/** 带稳定 code 的 LLM 失败。 */
export class LlmError extends Error {
  readonly code: LlmErrorCode
  readonly status?: number

  /**
   * @param message - 人类可读的诊断。
   * @param code - 稳定失败码。
   * @param options - HTTP 状态或底层 cause。
   */
  constructor(message: string, code: LlmErrorCode, options: { cause?: unknown; status?: number } = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause })
    this.name = 'LlmError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
  }
}

/**
 * 把各种基址归一化成 chat completions 端点。
 * @param baseURL - 可选基址，默认 `https://api.deepseek.com`。
 * @returns 完整的 `.../chat/completions` URL。
 */
export function chatCompletionsEndpoint(baseURL?: string): string {
  const raw = (baseURL?.trim() ?? '') || 'https://api.deepseek.com'
  const base = raw.replace(/\/+$/, '').replace(/\/anthropic$/, '').replace(/\/v1$/, '')
  if (base.endsWith('/chat/completions')) return base
  return `${base}/chat/completions`
}

// ---------------------------------------------------------------------------
// 线上请求 / 响应映射
// ---------------------------------------------------------------------------

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: WireToolCall[]
  tool_call_id?: string
}

/**
 * 把内部消息映射成 OpenAI 兼容请求体。
 * `developer` 消息在完整实现里属于模型可见的工具变更通知；最小实现把它
 * 当作普通用户上下文发送，因为 DeepSeek 的 OpenAI 兼容接口不提供该角色。
 */
function toWireMessage(message: Message): WireMessage {
  if (message.role === 'assistant') {
    const text = messageText(message)
    const toolCalls = message.content.filter(
      (block): block is ToolCallBlock => block.type === 'tool-call',
    )
    return {
      role: 'assistant',
      // 只有工具调用时 content 必须为 null，部分服务会拒绝空字符串。
      content: text.length === 0 ? null : text,
      ...(toolCalls.length === 0
        ? {}
        : {
            tool_calls: toolCalls.map(call => ({
              id: call.id,
              type: 'function' as const,
              function: { name: call.name, arguments: call.arguments },
            })),
          }),
    }
  }
  if (message.role === 'tool') {
    return { role: 'tool', content: messageText(message), tool_call_id: message.toolCallId }
  }
  return { role: message.role === 'developer' ? 'user' : message.role, content: messageText(message) }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LlmError(`DeepSeek 响应格式错误：${what} 不是对象`, 'MALFORMED')
  }
  return value as Record<string, unknown>
}

function requiredString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new LlmError(`DeepSeek 响应格式错误：缺少 ${what}`, 'MALFORMED')
  }
  return value
}

/** 解析 `/chat/completions` 的 JSON 响应。 */
function parseChatResponse(payload: unknown): ChatResponse {
  const root = asRecord(payload, 'response')
  if (!Array.isArray(root.choices) || root.choices.length === 0) {
    throw new LlmError('DeepSeek 响应没有 choices', 'MALFORMED')
  }
  const choice = asRecord(root.choices[0], 'choices[0]')
  const message = asRecord(choice.message, 'choices[0].message')

  const content: AssistantContent[] = []
  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push(textBlock(message.content))
  }
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const [index, raw] of rawCalls.entries()) {
    const call = asRecord(raw, `tool_calls[${index}]`)
    const fn = asRecord(call.function, `tool_calls[${index}].function`)
    content.push({
      type: 'tool-call',
      id: typeof call.id === 'string' && call.id.length > 0 ? call.id : `call-${index}`,
      name: requiredString(fn.name, `tool_calls[${index}].function.name`),
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
    })
  }

  const rawFinish = choice.finish_reason
  const finishReason: ChatFinishReason = rawFinish === 'stop'
    ? 'stop'
    : rawFinish === 'tool_calls'
      ? 'tool-calls'
      : rawFinish === 'length'
        ? 'length'
        : 'unknown'

  const usageRaw = typeof root.usage === 'object' && root.usage !== null ? root.usage : undefined
  const usage = usageRaw === undefined
    ? undefined
    : {
        inputTokens: Number((usageRaw as Record<string, unknown>).prompt_tokens ?? 0),
        outputTokens: Number((usageRaw as Record<string, unknown>).completion_tokens ?? 0),
      }

  return {
    message: { id: newMessageId('assistant'), role: 'assistant', content },
    finishReason,
    ...(usage === undefined ? {} : { usage }),
  }
}

/** DeepSeek 客户端配置。 */
export interface DeepSeekChatOptions {
  /** API Key，默认读 `DEEPSEEK_API_KEY`。 */
  readonly apiKey?: string
  /** 端点基址，默认读 `DEEPSEEK_BASE_URL`，再回退到公开 API。 */
  readonly baseURL?: string
  /** 单次请求超时（毫秒），默认 120 秒。 */
  readonly timeoutMs?: number
}

/** DeepSeek chat completions 客户端。 */
export class DeepSeekChatClient implements ChatClient {
  /** 实际请求的端点，便于日志与诊断。 */
  readonly endpoint: string
  private readonly apiKey: string
  private readonly timeoutMs: number

  /**
   * 缺少 API Key 时在构造期失败，而不是等到第一次请求。
   * @param options - 凭据、端点与超时配置。
   */
  constructor(options: DeepSeekChatOptions = {}) {
    const apiKey = options.apiKey ?? process.env.DEEPSEEK_API_KEY
    if (apiKey === undefined || apiKey.length === 0) {
      throw new LlmError('缺少 DEEPSEEK_API_KEY，无法调用 DeepSeek API', 'MISSING_API_KEY')
    }
    this.apiKey = apiKey
    this.endpoint = chatCompletionsEndpoint(options.baseURL ?? process.env.DEEPSEEK_BASE_URL)
    this.timeoutMs = options.timeoutMs ?? 120_000
  }

  /**
   * 发起一次非流式 chat completions 请求。
   * @param request - 调用配置、消息、工具与取消信号。
   * @returns 解析后的 assistant 消息。
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = {
      model: request.config.model,
      messages: request.messages.map(toWireMessage),
      ...(request.tools === undefined || request.tools.length === 0
        ? {}
        : {
            tools: request.tools.map(tool => ({
              type: 'function' as const,
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }),
      ...(request.config.temperature === undefined ? {} : { temperature: request.config.temperature }),
      ...(request.config.maxTokens === undefined ? {} : { max_tokens: request.config.maxTokens }),
      stream: false,
    }

    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout])

    let response: Response
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (request.signal?.aborted === true) {
        throw new LlmError('DeepSeek 请求已取消', 'ABORTED', { cause: error })
      }
      throw new LlmError(`DeepSeek 网络请求失败：${describeError(error)}`, 'NETWORK', { cause: error })
    }

    const text = await response.text()
    if (!response.ok) {
      const code: LlmErrorCode = response.status === 401 || response.status === 403
        ? 'AUTH'
        : response.status === 429
          ? 'RATE_LIMIT'
          : 'HTTP'
      throw new LlmError(
        `DeepSeek API 返回 ${response.status}：${text.slice(0, 500)}`,
        code,
        { status: response.status },
      )
    }

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch (error) {
      throw new LlmError('DeepSeek 返回了非 JSON 响应', 'MALFORMED', { cause: error })
    }
    return parseChatResponse(payload)
  }
}

// ---------------------------------------------------------------------------
// Mock 客户端
// ---------------------------------------------------------------------------

/** 第 N 轮响应的生产者；可以读取请求历史来断言工具结果确实回灌了。 */
export type MockResponder = (
  request: ChatRequest,
  round: number,
) => AssistantMessage | Promise<AssistantMessage>

/** 按脚本逐轮返回响应的客户端，让无 Key 环境也能跑通完整链路。 */
export class MockChatClient implements ChatClient {
  private readonly responders: readonly MockResponder[]
  private round = 0
  /** 记录收到的全部请求，测试可据此断言历史内容。 */
  readonly requests: ChatRequest[] = []

  /**
   * @param responders - 每轮一个响应生产者，按顺序消费。
   */
  constructor(responders: readonly MockResponder[]) {
    if (responders.length === 0) throw new Error('MockChatClient 至少需要一个响应')
    this.responders = responders
  }

  /**
   * 返回脚本中的下一条响应。
   * @param request - 循环构造的请求。
   * @returns 脚本响应。
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request)
    const responder = this.responders[this.round]
    if (responder === undefined) {
      throw new Error(`MockChatClient 脚本在第 ${this.round + 1} 轮耗尽`)
    }
    const round = this.round
    this.round += 1
    const message = await responder(request, round)
    const hasToolCalls = message.content.some(block => block.type === 'tool-call')
    return { message, finishReason: hasToolCalls ? 'tool-calls' : 'stop' }
  }
}

/** 提取错误文本，兼容非 Error 抛出值。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
