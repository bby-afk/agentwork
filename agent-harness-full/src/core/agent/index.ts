/**
 * Agent 结构体（对应生产仓库的 `packages/core/agent`）。
 *
 * Agent 把系统提示词、模型配置、工具作用域与权限策略绑定在一起，并把消息
 * 历史完全委托给 Session：历史永远是事件日志的投影，不存在第二份可变数组。
 */

import type { LlmCallConfig, Message, SystemMessage } from '../llm/index.ts'
import { newMessageId, textBlock } from '../llm/index.ts'
import type { PermissionPolicy, Scope } from '../scope/index.ts'
import type { Session } from '../session/index.ts'
import { Session as SessionClass } from '../session/index.ts'
import type { SystemPromptInput } from '../system-prompt/index.ts'
import { resolveSystemPrompt } from '../system-prompt/index.ts'
import type { ToolRegistry } from '../tools/index.ts'

/** 构造 Agent 的参数。 */
export interface AgentOptions {
  /** 系统提示词：固定字符串或 `SystemPrompt` 组装器。 */
  readonly systemPrompt: SystemPromptInput
  /** 模型路由与采样配置。 */
  readonly config: LlmCallConfig
  /** 该 Agent 可见的工具；与 `policy` 配对使用。 */
  readonly registry?: ToolRegistry
  /** 工具权限策略；与 `registry` 配对使用。 */
  readonly policy?: PermissionPolicy
  /** 工具作用域，可替代 `registry` + `policy`；显式字段优先。 */
  readonly scope?: Scope
  /** 最大轮次：一次“模型调用 + 工具执行”算一轮，默认 8。 */
  readonly maxRounds?: number
  /** 复用的已有会话，默认新建。 */
  readonly session?: Session
}

/** 一个可运行的 Agent。 */
export class Agent {
  /** 承载全部历史与会话生命周期的日志。 */
  readonly session: Session
  /** 渲染后的系统提示词。 */
  readonly systemPrompt: string
  /** 模型路由与采样配置。 */
  readonly config: LlmCallConfig
  /** 工具注册表。 */
  readonly registry: ToolRegistry
  /** 权限策略。 */
  readonly policy: PermissionPolicy
  /** 最大轮次。 */
  readonly maxRounds: number

  private systemPromptAppended = false

  /**
   * @param options - Agent 配置。
   */
  constructor(options: AgentOptions) {
    const registry = options.registry ?? options.scope?.registry
    const policy = options.policy ?? options.scope?.policy
    if (registry === undefined || policy === undefined) {
      throw new Error('Agent 需要 registry 与 policy，或提供一个 Scope')
    }

    const systemPrompt = resolveSystemPrompt(options.systemPrompt)
    if (systemPrompt.trim().length === 0) throw new Error('systemPrompt 不能为空')
    if (options.config.model.trim().length === 0) throw new Error('config.model 不能为空')
    const maxRounds = options.maxRounds ?? 8
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('maxRounds 必须是正整数')

    this.session = options.session ?? SessionClass.create()
    this.systemPrompt = systemPrompt
    this.config = options.config
    this.registry = registry
    this.policy = policy
    this.maxRounds = maxRounds
  }

  /** Agent id 与会话 id 相同。 */
  get id(): string {
    return this.session.id
  }

  /**
   * 确保系统提示词已写入日志。
   * 只有在第一次需要模型请求前调用，保证“模型看到的”与“日志记录的”一致。
   * @param turn - 当前轮次；系统节点写在步骤 0。
   */
  ensureSystemPrompt(turn: number): void {
    if (this.systemPromptAppended) return
    const alreadyLogged = this.session.events().some(event => event.type === 'system/message')
    if (!alreadyLogged) {
      const message: SystemMessage = {
        id: newMessageId('system'),
        role: 'system',
        content: [textBlock(this.systemPrompt)],
      }
      this.session.append('system/message', { turn, step: 0, message }, { surfaceOp: 'append' })
    }
    this.systemPromptAppended = true
  }

  /**
   * 从事件日志派生当前模型历史。
   * @returns 可直接发给模型的消息数组。
   */
  history(): Message[] {
    return this.session.deriveMessages()
  }
}
