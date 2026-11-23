/**
 * 工具契约、注册表与单次执行（对应生产仓库的 `packages/core/tools`）。
 *
 * 这一层只回答“工具是什么、如何注册、如何执行一次”，不关心权限策略
 * （在 `../scope`）也不关心 ReAct 轮次与事件写入（在 `../agent-loop`）。
 *
 * 上游的 tools 包还包含 batch/PTC 执行器、完整 JSON Schema 校验、工具展示与
 * 协作式超时；最小实现保留注册、模型可见声明和单次调用。
 */

import type { ChatClient, ToolSchema } from '../llm/index.ts'

/** 工具需要的能力。 */
export type ToolPermission = 'none' | 'network' | 'filesystem-read' | 'filesystem-write' | 'subagent'

/** 工具执行时拿到的上下文。 */
export interface ToolContext {
  /** 本次调用的 id。 */
  readonly callId: string
  /** 所属会话 id。 */
  readonly sessionId: string
  /** 取消信号；长耗时工具应当转发给 fetch 等 API。 */
  readonly signal?: AbortSignal
  /** 当前轮次使用的模型客户端；委派类工具可用它开一个子 Agent 轮次。 */
  readonly chatClient?: ChatClient
}

/** 一个可注册的工具。 */
export interface ToolDefinition {
  /** 模型可见的工具名，必须唯一。 */
  readonly name: string
  /** 模型可见的用途说明。 */
  readonly description: string
  /** 模型可见的参数 JSON Schema。 */
  readonly parameters: Record<string, unknown>
  /** 执行所需能力。 */
  readonly permission: ToolPermission
  /**
   * 执行一次工具调用。
   * @param args - 已解析为对象的模型参数。
   * @param context - 调用身份、会话与取消信号。
   * @returns 任意可 JSON 序列化的结果，或字符串。
   */
  execute(args: Record<string, unknown>, context: ToolContext): unknown | Promise<unknown>
}

/** 模型请求的一次工具调用。 */
export interface ToolInvocation {
  /** 模型给出的调用 id，用于和 `tool/result` 配对。 */
  readonly callId: string
  /** 模型给出的原始参数文本（JSON）。 */
  readonly arguments: string
}

/** 单次工具执行的结果；失败也作为结果回灌给模型。 */
export interface ToolOutcome {
  /** 回灌给模型的文本。 */
  readonly content: string
  /** 是否把这次结果标记为错误。 */
  readonly isError: boolean
  /** 结构化的失败身份，写入 `tool/result.error`。 */
  readonly error?: { readonly name: string; readonly code: string }
}

/** 调用 `invokeTool` 时除调用身份外的上下文。 */
export interface ToolInvocationContext {
  /** 所属会话 id。 */
  readonly sessionId: string
  /** 取消信号。 */
  readonly signal?: AbortSignal
  /** 当前轮次的模型客户端，供子 Agent 工具使用。 */
  readonly chatClient?: ChatClient
}

const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/

/** 注册前做最小校验，把配置错误挡在注册时。 */
function validateTool(tool: ToolDefinition): void {
  if (!TOOL_NAME_PATTERN.test(tool.name)) {
    throw new Error(`工具名不合法：${tool.name}（只允许字母、数字、下划线、短横线）`)
  }
  if (tool.description.trim().length === 0) throw new Error(`工具 ${tool.name} 缺少 description`)
  if (typeof tool.parameters !== 'object' || tool.parameters === null || Array.isArray(tool.parameters)) {
    throw new Error(`工具 ${tool.name} 的 parameters 必须是 JSON Schema 对象`)
  }
  if (tool.parameters['type'] !== 'object') {
    throw new Error(`工具 ${tool.name} 的 parameters.type 必须是 "object"`)
  }
}

/** 工具注册表：注册、查找与枚举。 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>()

  /**
   * 注册一个工具。
   * @param tool - 工具定义。
   * @returns 注销函数；重复注册同名工具会抛错。
   */
  registerTool(tool: ToolDefinition): () => void {
    validateTool(tool)
    if (this.tools.has(tool.name)) throw new Error(`工具重复注册：${tool.name}`)
    this.tools.set(tool.name, tool)
    return () => {
      // 只删除自己注册的那一个，避免旧注销函数误删后来的同名注册。
      if (this.tools.get(tool.name) === tool) this.tools.delete(tool.name)
    }
  }

  /**
   * 按名字查找工具。
   * @param name - 工具名。
   * @returns 工具定义；未注册时为 undefined。
   */
  getTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  /** 列出当前所有工具。 */
  listTools(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  /** 投影成模型可见的工具声明。 */
  schemas(): ToolSchema[] {
    return this.listTools().map(({ name, description, parameters }) => ({ name, description, parameters }))
  }
}

/** 提取错误文本，兼容非 Error 抛出值。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把任意工具返回值转换成模型可读文本。 */
function renderToolValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return 'null'
  const text = JSON.stringify(value, null, 2)
  return text === undefined ? String(value) : text
}

/** 判断运行时值是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 执行一次已授权的工具调用。
 *
 * 参数解析失败、参数不是对象、工具抛错都会变成错误结果，不会向上抛；
 * 调用方仍负责记录 `tool/call`、`tool/result` 事件。
 * @param tool - 已找到并通过权限检查的工具。
 * @param invocation - 模型给出的调用。
 * @param context - 会话与取消信号。
 * @returns 回灌给模型的结果。
 */
export async function invokeTool(
  tool: ToolDefinition,
  invocation: ToolInvocation,
  context: ToolInvocationContext,
): Promise<ToolOutcome> {
  let args: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(invocation.arguments.length === 0 ? '{}' : invocation.arguments)
    if (!isRecord(parsed)) {
      return {
        content: '工具参数必须是 JSON 对象',
        isError: true,
        error: { name: 'ToolArgumentsError', code: 'TOOL_ARGUMENTS_INVALID' },
      }
    }
    args = parsed
  } catch {
    return {
      content: `工具参数不是合法 JSON：${invocation.arguments}`,
      isError: true,
      error: { name: 'ToolArgumentsError', code: 'TOOL_ARGUMENTS_INVALID' },
    }
  }

  try {
    const value = await tool.execute(args, {
      callId: invocation.callId,
      sessionId: context.sessionId,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...(context.chatClient === undefined ? {} : { chatClient: context.chatClient }),
    })
    return { content: renderToolValue(value), isError: false }
  } catch (error) {
    return {
      content: `工具执行失败：${describeError(error)}`,
      isError: true,
      error: { name: 'ToolExecutionError', code: 'TOOL_EXECUTION_FAILED' },
    }
  }
}
