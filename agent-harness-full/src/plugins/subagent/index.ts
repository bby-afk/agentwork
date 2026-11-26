/**
 * 子 Agent 委派工具（应用层插件）。
 *
 * 工具本身不知道怎么造 Agent：它只接收一次请求并转给入口层注入的工厂，
 * 这样 core 不依赖 app，`setup.ts` 也不用被插件目录反向导入。
 * 子 Agent 固定使用不含本工具的 preset，避免无限自我委派。
 */

import type { ChatClient } from '../../core/llm/index.ts'
import type { ToolDefinition } from '../../core/tools/index.ts'

/** 一次子 Agent 调用。 */
export interface SubagentRequest {
  readonly question: string
  readonly client: ChatClient
  readonly signal?: AbortSignal
  readonly maxRounds?: number
}

/** 由入口层实现：造一个独立会话的子 Agent，跑完一轮返回最终文本。 */
export type SubagentFactory = (request: SubagentRequest) => Promise<string>

let factory: SubagentFactory | undefined

/** 注入子 Agent 工厂；应在创建任何 Agent 之前调用。 */
export function setSubagentFactory(next: SubagentFactory): void {
  factory = next
}

/** 清空工厂，便于测试隔离。 */
export function clearSubagentFactory(): void {
  factory = undefined
}

/** 子 Agent 工具的可选配置。 */
export interface SubagentToolConfig {
  readonly maxRounds?: number
}

/** 构造 `subagent` 工具。 */
export function createSubagentTool(config: SubagentToolConfig = {}): ToolDefinition {
  return {
    name: 'subagent',
    description: '把一个独立的子任务交给另一个 agent 处理，返回它的最终回答（子 agent 不能再次委派）',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '给子 agent 的完整任务描述' },
      },
      required: ['question'],
    },
    permission: 'subagent',
    execute: async (args, context) => {
      const question = typeof args['question'] === 'string' ? args['question'].trim() : ''
      if (question.length === 0) throw new Error('subagent.question 不能为空')
      if (factory === undefined) throw new Error('子 Agent 工厂未初始化')
      if (context.chatClient === undefined) throw new Error('当前上下文没有模型客户端，无法委派')

      return factory({
        question,
        client: context.chatClient,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
        ...(config.maxRounds === undefined ? {} : { maxRounds: config.maxRounds }),
      })
    },
  }
}
