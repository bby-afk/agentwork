/**
 * 最小 LLM 适配层。
 *
 * 职责与生产仓库的 `packages/llm/*` 对应：
 * - 定义会话与循环共用的消息、工具声明和调用配置；
 * - 实现 DeepSeek 的 OpenAI 兼容接口 `POST /chat/completions`；
 * - 提供按脚本返回响应的 Mock 客户端，让没有 API Key 的环境也能跑通整条链路。
 *
 * 生产实现有一整套 wire 扩展（reasoning、工具增量等）。这里保留
 * “请求 → 一条完整消息”与“请求 → 文本增量 → 一条完整消息”两条路径，
 * 后者复用同一套消息/工具块类型，便于看清流式重组的主流程。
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

/** DeepSeek 服务端内置工具声明；工具调用在服务端完成，客户端不执行。 */
export interface ServerTool {
  readonly type: string
}

/** 内置联网工具：服务端搜索与读取链接。 */
export const DEEPSEEK_WEB_SERVER_TOOLS: readonly ServerTool[] = [
  { type: 'deepseek_web_search' },
  { type: 'deepseek_read_url' },
]

/** 服务端工具返回的引用。 */
export interface UrlCitationAnnotation {
  readonly type: 'url_citation'
  readonly url_citation: {
    readonly url: string
    readonly title: string
    readonly start_index: number
    readonly end_index: number
  }
}

/** 一次服务端工具调用；其余字段（尤其是 signature）必须原样保留并回传。 */
export interface ServerToolCall extends Readonly<Record<string, unknown>> {
  readonly index: number
  readonly id: string
  readonly type: string
  readonly status: string
  readonly signature?: string
}

/** 一步推理里的服务端工具调用集合。 */
export interface ServerToolCallGroup extends Readonly<Record<string, unknown>> {
  readonly index: number
  readonly calls: readonly ServerToolCall[]
  readonly reasoning_content?: string
}

/** 一条 assistant 消息。 */
export interface AssistantMessage {
  readonly id: MessageId
  readonly role: 'assistant'
  readonly content: readonly AssistantContent[]
  /** DeepSeek 内置联网工具的引用；下一轮请求必须原样回传。 */
  readonly annotations?: readonly UrlCitationAnnotation[]
  /** DeepSeek 内置联网工具调用；signature 原样回传才能保留读过的网页内容。 */
  readonly serverToolCalls?: readonly ServerToolCallGroup[]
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
  /** 服务端内置工具声明；由 preset 注入，随每轮请求到达客户端。 */
  readonly serverTools?: readonly ServerTool[]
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

/**
 * 流式文本增量回调。只发送 assistant 的文本增量，不发送工具调用信息，
 * 因此不会把工具过程重新带进对话显示。
 */
export type ChatDeltaHandler = (text: string) => void

/** 一次模型请求。 */
export interface ChatRequest {
  readonly config: LlmCallConfig
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
  readonly signal?: AbortSignal
  /**
   * 提供后启用流式响应：每个文本增量都会回调这里。
   * 不提供时走原来的非流式路径，返回值不受影响。
   */
  readonly onDelta?: ChatDeltaHandler
  /**
   * 可选的模型思考过程增量（DeepSeek reasoner 的 reasoning_content）。
   * 与 onDelta 分开回调，方便界面单独展示，不混进最终回答。
   */
  readonly onReasoning?: ChatDeltaHandler
}

/** 一次模型响应。 */
export interface ChatResponse {
  readonly message: AssistantMessage
  readonly finishReason: ChatFinishReason
  readonly usage?: TokenUsage
  /** 模型返回的思考过程；非 reasoner 模型通常没有。 */
  readonly reasoning?: string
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

/**
 * 丢掉没有对应 assistant 工具调用的 tool 消息。
 *
 * OpenAI 兼容接口要求每条 role=tool 的消息紧随一个带 tool_calls 的 assistant；
 * 历史若经过压缩或从中间恢复，可能留下孤立的 tool 结果，直接发送会得到 400。
 * 事件日志不因此改变，这只是发给模型前的一次传输层清理。
 */
export function dropOrphanToolResults(messages: readonly Message[]): Message[] {
  const kept: Message[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      let attached = false
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        const previous = kept[index]
        if (previous?.role !== 'assistant') continue
        attached = previous.content.some(block =>
          block.type === 'tool-call' && block.id === message.toolCallId,
        )
        break
      }
      if (!attached) continue
    }
    kept.push(message)
  }
  return kept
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
  /** DeepSeek 服务端工具的扩展字段，下一轮必须原样回传。 */
  annotations?: readonly UrlCitationAnnotation[]
  server_tool_calls?: readonly ServerToolCallGroup[]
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
      ...(message.annotations === undefined ? {} : { annotations: message.annotations }),
      ...(message.serverToolCalls === undefined ? {} : { server_tool_calls: message.serverToolCalls }),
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

/** 把 wire 的 finish_reason 归一成内部词汇。 */
function normalizeFinishReason(raw: unknown): ChatFinishReason {
  return raw === 'stop'
    ? 'stop'
    : raw === 'tool_calls'
      ? 'tool-calls'
      : raw === 'length'
        ? 'length'
        : 'unknown'
}

interface ServerFieldSink {
  annotations?: readonly UrlCitationAnnotation[]
  serverToolCalls?: readonly ServerToolCallGroup[]
}

/** 校验引用块；原始对象原样保留，避免丢失 DeepSeek 的附加字段。 */
function parseAnnotations(raw: unknown): readonly UrlCitationAnnotation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: UrlCitationAnnotation[] = []
  for (const item of raw) {
    const record = asRecord(item, 'annotation')
    if (record['type'] !== 'url_citation') continue
    const citation = asRecord(record['url_citation'], 'annotation.url_citation')
    if (
      typeof citation['url'] !== 'string'
      || typeof citation['title'] !== 'string'
      || typeof citation['start_index'] !== 'number'
      || typeof citation['end_index'] !== 'number'
    ) continue
    out.push(record as unknown as UrlCitationAnnotation)
  }
  return out.length === 0 ? undefined : out
}

/** 校验服务端工具调用；signature 等字段原样保留，下一轮要逐字回传。 */
function parseServerToolCalls(raw: unknown): readonly ServerToolCallGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ServerToolCallGroup[] = []
  for (const item of raw) {
    const record = asRecord(item, 'server_tool_call')
    if (typeof record['index'] !== 'number' || !Array.isArray(record['calls'])) continue
    const calls: ServerToolCall[] = []
    for (const rawCall of record['calls']) {
      const call = asRecord(rawCall, 'server_tool_call.call')
      if (
        typeof call['index'] !== 'number'
        || typeof call['id'] !== 'string'
        || typeof call['type'] !== 'string'
        || typeof call['status'] !== 'string'
      ) continue
      calls.push(call as unknown as ServerToolCall)
    }
    if (calls.length === 0) continue
    out.push({ ...record, calls } as unknown as ServerToolCallGroup)
  }
  return out.length === 0 ? undefined : out
}

/** 从响应里捕获服务端工具字段；流式时它们只在最终 chunk 出现一次。 */
function captureServerFields(sink: ServerFieldSink, raw: unknown): void {
  if (raw === null || typeof raw !== 'object') return
  const record = raw as Record<string, unknown>
  const annotations = parseAnnotations(record['annotations'])
  if (annotations !== undefined) sink.annotations = annotations
  const calls = parseServerToolCalls(record['server_tool_calls'])
  if (calls !== undefined) sink.serverToolCalls = calls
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

  const finishReason = normalizeFinishReason(choice.finish_reason)

  const usageRaw = typeof root.usage === 'object' && root.usage !== null ? root.usage : undefined
  const usage = usageRaw === undefined
    ? undefined
    : {
        inputTokens: Number((usageRaw as Record<string, unknown>).prompt_tokens ?? 0),
        outputTokens: Number((usageRaw as Record<string, unknown>).completion_tokens ?? 0),
      }

  const reasoning = typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0
    ? message.reasoning_content
    : undefined

  const serverFields: ServerFieldSink = {}
  captureServerFields(serverFields, message)

  return {
    message: {
      id: newMessageId('assistant'),
      role: 'assistant',
      content,
      ...(serverFields.annotations === undefined ? {} : { annotations: serverFields.annotations }),
      ...(serverFields.serverToolCalls === undefined ? {} : { serverToolCalls: serverFields.serverToolCalls }),
    },
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

// ---------------------------------------------------------------------------
// 流式响应（SSE）
// ---------------------------------------------------------------------------

/** 流式工具调用的累积状态；arguments 按 index 跨帧拼接。 */
export interface StreamToolAccumulator {
  /** 首帧给 id，缺省时 finalizeStream 回退成 call-{index}。 */
  id: string
  name: string
  arguments: string
}

/** 一次流式响应的累积状态。 */
export interface StreamState {
  content: string
  reasoning: string
  tools: StreamToolAccumulator[]
  finishReason?: ChatFinishReason
  usage?: TokenUsage
  annotations?: readonly UrlCitationAnnotation[]
  serverToolCalls?: readonly ServerToolCallGroup[]
}

/** 创建一份空的流式状态。 */
export function newStreamState(): StreamState {
  return { content: '', reasoning: '', tools: [] }
}

/**
 * 解析一条 SSE `data:` 行。
 * @param line - 单个 SSE 帧里的一行。
 * @returns `[DONE]` 返回 done；合法 JSON 返回值；注释/心跳/坏 JSON 返回 undefined。
 */
export function parseSseData(
  line: string,
): { readonly done: true } | { readonly done: false; readonly value: unknown } | undefined {
  if (!line.startsWith('data:')) return undefined
  const payload = line.slice('data:'.length).trim()
  if (payload === '[DONE]') return { done: true }
  try {
    return { done: false, value: JSON.parse(payload) as unknown }
  } catch {
    return undefined
  }
}

/**
 * 把一帧 SSE JSON 并入状态，文本增量通过 onDelta 立即发出。
 * 工具调用帧不触发回调，避免把工具过程带进对话显示。
 */
export function applyStreamFrame(
  state: StreamState,
  value: unknown,
  onDelta?: ChatDeltaHandler,
  onReasoning?: ChatDeltaHandler,
): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const root = value as Record<string, unknown>

  if (typeof root.usage === 'object' && root.usage !== null && !Array.isArray(root.usage)) {
    const raw = root.usage as Record<string, unknown>
    state.usage = {
      inputTokens: Number(raw.prompt_tokens ?? 0),
      outputTokens: Number(raw.completion_tokens ?? 0),
    }
  }

  if (!Array.isArray(root.choices) || root.choices.length === 0) return
  const choice = root.choices[0]
  if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) return
  const rawChoice = choice as Record<string, unknown>
  // 服务端工具的完整字段只在最终 chunk 出现一次，可能在 delta 或 message 上。
  captureServerFields(state, rawChoice['delta'])
  captureServerFields(state, rawChoice['message'])
  if (rawChoice.finish_reason !== undefined) {
    state.finishReason = normalizeFinishReason(rawChoice.finish_reason)
  }

  const rawDelta = rawChoice.delta
  if (typeof rawDelta !== 'object' || rawDelta === null || Array.isArray(rawDelta)) return
  const delta = rawDelta as Record<string, unknown>

  if (typeof delta.content === 'string' && delta.content.length > 0) {
    state.content += delta.content
    onDelta?.(delta.content)
  }
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    state.reasoning += delta.reasoning_content
    onReasoning?.(delta.reasoning_content)
  }

  if (!Array.isArray(delta.tool_calls)) return
  for (const [index, raw] of delta.tool_calls.entries()) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const rawTool = raw as Record<string, unknown>
    const at = typeof rawTool.index === 'number' ? rawTool.index : index
    let slot = state.tools[at]
    if (slot === undefined) {
      slot = { id: '', name: '', arguments: '' }
      state.tools[at] = slot
    }
    if (typeof rawTool.id === 'string' && rawTool.id.length > 0) slot.id = rawTool.id

    const rawFn = rawTool.function
    if (typeof rawFn !== 'object' || rawFn === null || Array.isArray(rawFn)) continue
    const fn = rawFn as Record<string, unknown>
    if (typeof fn.name === 'string' && fn.name.length > 0) slot.name = fn.name
    if (typeof fn.arguments === 'string') slot.arguments += fn.arguments
  }
}

/**
 * 把累积状态封成与非流式路径完全一致的 ChatResponse。
 */
export function finalizeStream(state: StreamState): ChatResponse {
  const content: AssistantContent[] = []
  if (state.content.length > 0) content.push(textBlock(state.content))
  for (const [index, call] of state.tools.entries()) {
    if (call === undefined) continue
    content.push({
      type: 'tool-call',
      id: call.id.length > 0 ? call.id : `call-${index}`,
      name: requiredString(call.name, `tool_calls[${index}].function.name`),
      arguments: call.arguments.length > 0 ? call.arguments : '{}',
    })
  }
  return {
    message: {
      id: newMessageId('assistant'),
      role: 'assistant',
      content,
      ...(state.annotations === undefined ? {} : { annotations: state.annotations }),
      ...(state.serverToolCalls === undefined ? {} : { serverToolCalls: state.serverToolCalls }),
    },
    finishReason: state.finishReason ?? 'unknown',
    ...(state.usage === undefined ? {} : { usage: state.usage }),
    ...(state.reasoning.length === 0 ? {} : { reasoning: state.reasoning }),
  }
}

/**
 * 读取 SSE 字节流，边收边发文本增量，结束时返回完整响应。
 * 以空行分帧，兼容跨 chunk 的半帧、`\r\n`、心跳注释与结尾无空行。
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onDelta?: ChatDeltaHandler,
  onReasoning?: ChatDeltaHandler,
): Promise<ChatResponse> {
  const state = newStreamState()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false

  const consume = (frame: string): void => {
    const line = frame.split('\n').find(part => part.startsWith('data:'))
    if (line === undefined) return
    const parsed = parseSseData(line)
    if (parsed === undefined) return
    if (parsed.done) {
      finished = true
      return
    }
    applyStreamFrame(state, parsed.value, onDelta, onReasoning)
  }

  try {
    while (!finished) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: true })
      // 对整个缓冲归一，才能接住跨 chunk 的 `\r` + `\n`。
      buffer = buffer.replace(/\r\n/g, '\n')
      let split = buffer.indexOf('\n\n')
      while (split >= 0) {
        const frame = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        consume(frame)
        if (finished) break
        split = buffer.indexOf('\n\n')
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }

  if (buffer.trim().length > 0) consume(buffer)
  return finalizeStream(state)
}

/** DeepSeek 客户端配置。 */
export interface DeepSeekChatOptions {
  /** API Key，默认读 `DEEPSEEK_API_KEY`。 */
  readonly apiKey?: string
  /** 端点基址，默认读 `DEEPSEEK_BASE_URL`，再回退到公开 API。 */
  readonly baseURL?: string
  /** 单次请求超时（毫秒），默认 120 秒。 */
  readonly timeoutMs?: number
  /** 注入 fetch 实现，便于测试；默认用全局 fetch。 */
  readonly fetchImpl?: typeof fetch
  /** 首次失败后的重试次数，默认 2。 */
  readonly maxRetries?: number
  /** 退避基数（毫秒），默认 500；第 n 次重试等待 base * 2^n。 */
  readonly retryBaseMs?: number
  /** 单次退避上限（毫秒），默认 8000。 */
  readonly retryMaxMs?: number
}

/** DeepSeek chat completions 客户端。 */
export class DeepSeekChatClient implements ChatClient {
  /** 实际请求的端点，便于日志与诊断。 */
  readonly endpoint: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly maxRetries: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number

  /**
   * 缺少 API Key 时在构造期失败，而不是等到第一次请求。
   * @param options - 凭据、端点、超时与重试配置。
   */
  constructor(options: DeepSeekChatOptions = {}) {
    const apiKey = options.apiKey ?? process.env.DEEPSEEK_API_KEY
    if (apiKey === undefined || apiKey.length === 0) {
      throw new LlmError('缺少 DEEPSEEK_API_KEY，无法调用 DeepSeek API', 'MISSING_API_KEY')
    }
    this.apiKey = apiKey
    this.endpoint = chatCompletionsEndpoint(options.baseURL ?? process.env.DEEPSEEK_BASE_URL)
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.maxRetries = options.maxRetries ?? 2
    this.retryBaseMs = options.retryBaseMs ?? 500
    this.retryMaxMs = options.retryMaxMs ?? 8_000
  }

  /** 网络抖动、限流与服务端 5xx 才值得重试；鉴权与格式错误重试也没用。 */
  private static isRetryable(error: unknown): boolean {
    if (!(error instanceof LlmError)) return false
    if (error.code === 'NETWORK' || error.code === 'RATE_LIMIT') return true
    return error.code === 'HTTP' && (error.status ?? 0) >= 500
  }

  /** 指数退避；调用方取消时立即以 ABORTED 结束等待。 */
  private async backoff(attempt: number, signal?: AbortSignal): Promise<void> {
    const ms = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** attempt)
    if (ms <= 0) return
    if (signal?.aborted === true) throw new LlmError('DeepSeek 请求已取消', 'ABORTED')
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        reject(new LlmError('DeepSeek 请求已取消', 'ABORTED'))
      }
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 单次请求：建连、解析；重试由 chat 决定。 */
  private async attempt(
    request: ChatRequest,
    body: Record<string, unknown>,
    onDelta?: ChatDeltaHandler,
    onReasoning?: ChatDeltaHandler,
  ): Promise<ChatResponse> {
    const streaming = onDelta !== undefined
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout])

    let response: Response
    try {
      response = await this.fetchImpl(this.endpoint, {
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

    if (!response.ok) {
      const text = await response.text()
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

    if (!streaming) {
      const text = await response.text()
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch (error) {
        throw new LlmError('DeepSeek 返回了非 JSON 响应', 'MALFORMED', { cause: error })
      }
      const parsed = parseChatResponse(payload)
      if (onReasoning !== undefined && parsed.reasoning !== undefined) onReasoning(parsed.reasoning)
      return parsed
    }

    if (response.body === null) {
      throw new LlmError('DeepSeek 流式响应缺少 body', 'MALFORMED')
    }
    try {
      return await readEventStream(response.body, onDelta, onReasoning)
    } catch (error) {
      if (request.signal?.aborted === true) {
        throw new LlmError('DeepSeek 请求已取消', 'ABORTED', { cause: error })
      }
      throw new LlmError(`DeepSeek 流式读取失败：${describeError(error)}`, 'NETWORK', { cause: error })
    }
  }

  /**
   * 发起一次 chat completions 请求，按失败码决定是否退避重试。
   * 流式一旦已经发出文本增量就不再重试，避免用户看到重复内容。
   *
   * @param request - 调用配置、消息、工具、取消信号与可选增量回调。
   * @returns 解析后的 assistant 消息。
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const streaming = request.onDelta !== undefined
    let emitted = 0
    let reasoningEmitted = 0
    const onDelta: ChatDeltaHandler | undefined = streaming
      ? text => {
          emitted += 1
          request.onDelta?.(text)
        }
      : undefined
    const onReasoning: ChatDeltaHandler | undefined = request.onReasoning === undefined
      ? undefined
      : text => {
          reasoningEmitted += 1
          request.onReasoning?.(text)
        }
    const functionTools = request.tools?.map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    })) ?? []
    const serverTools = (request.config.serverTools ?? []).map(tool => ({ type: tool.type }))
    const wireTools = [...functionTools, ...serverTools]
    const body: Record<string, unknown> = {
      model: request.config.model,
      messages: request.messages.map(toWireMessage),
      ...(wireTools.length === 0 ? {} : { tools: wireTools }),
      ...(request.config.temperature === undefined ? {} : { temperature: request.config.temperature }),
      ...(request.config.maxTokens === undefined ? {} : { max_tokens: request.config.maxTokens }),
      ...(streaming
        ? { stream: true, stream_options: { include_usage: true } }
        : { stream: false }),
    }

    let lastError: unknown
    for (let attempt = 0; ; attempt += 1) {
      if (request.signal?.aborted === true) throw new LlmError('DeepSeek 请求已取消', 'ABORTED')
      try {
        return await this.attempt(request, body, onDelta, onReasoning)
      } catch (error) {
        lastError = error
        if (attempt >= this.maxRetries) break
        if (!DeepSeekChatClient.isRetryable(error)) break
        if (streaming && (emitted > 0 || reasoningEmitted > 0)) break
        await this.backoff(attempt, request.signal)
      }
    }
    throw lastError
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
    if (request.onDelta !== undefined) {
      // 只发文本块：工具调用的名字与参数不进入对话显示。
      for (const block of message.content) {
        if (block.type !== 'text') continue
        for (let at = 0; at < block.text.length; at += 4) {
          request.onDelta(block.text.slice(at, at + 4))
        }
      }
    }
    return { message, finishReason: hasToolCalls ? 'tool-calls' : 'stop' }
  }
}

/** 提取错误文本，兼容非 Error 抛出值。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
