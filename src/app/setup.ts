/**
 * 应用装配：preset 注册表与 Agent 构造。
 *
 * CLI（`src/cli.ts`）和 TUI（`src/tui/main.ts`）共用这一份，避免两个入口的
 * 能力清单和提示词各说各话。这里不再手写工具数组：能看见什么工具、用哪段
 * 系统提示词，全部由 `src/app/plugins/preset/` 里的声明装配出来。
 */

import path from 'node:path'

import { Agent } from './core/agent/index.ts'
import { MockChatClient, newMessageId, textBlock } from './core/llm/index.ts'
import type { AssistantMessage, ChatClient } from './core/llm/index.ts'
import { Session } from './core/session/index.ts'
import { createPresetRegistry } from './plugins/preset/presets.ts'
import type { PresetRegistry } from './plugins/preset/registry.ts'

/** 文件类工具的活动范围：进程启动目录。 */
export const ROOT = process.cwd()

/** 默认对话模型名。 */
export const MODEL = 'deepseek-chat'

/** 未指定时使用的 preset。 */
export const DEFAULT_PRESET = 'standard'

let registry: PresetRegistry | null = null

/** 进程内共享的 preset 注册表，首次取用时按 ROOT 与 MODEL 建好。 */
export function presets(): PresetRegistry {
  if (registry === null) registry = createPresetRegistry({ root: ROOT, model: MODEL, defaultId: DEFAULT_PRESET })
  return registry
}

/**
 * 按 preset 造一个 Agent。
 * @param options - 指定 preset 与复用的会话；省略 preset 时用默认值。
 * @returns 绑好作用域与系统提示词的 Agent。
 */
export function createAppAgent(options: { readonly preset?: string; readonly session?: Session } = {}): Agent {
  const host = presets()
  const session = options.session ?? Session.create()
  const composition = host.bind(session, options.preset)
  return new Agent({
    systemPrompt: composition.systemPrompt,
    config: { provider: 'deepseek', model: MODEL, preset: composition.presetId },
    scope: composition.scope,
    session,
  })
}

/**
 * 在同一个空白会话上换 preset，返回新的 Agent。
 *
 * 注册表会拒绝已经开过轮的会话：工具清单和系统提示词都已经进了日志。
 * @param agent - 当前 Agent。
 * @param presetId - 目标 preset。
 * @returns 换好组合的 Agent，会话不变。
 */
export function switchAppPreset(agent: Agent, presetId: string): Agent {
  return createAppAgent({ preset: presetId, session: agent.session })
}

/**
 * 重开会话，preset 默认沿用当前这个。
 * @param agent - 要被替换的 Agent。
 * @param presetId - 顺便换一个 preset。
 * @returns 新会话上的 Agent。
 */
export function restartAppAgent(agent: Agent, presetId?: string): Agent {
  const host = presets()
  const wanted = presetId ?? host.composedPreset(agent.session.id)
  host.release(agent.session.id)
  return createAppAgent(wanted === undefined ? {} : { preset: wanted })
}

/** 读取项目根目录的 .env；没有就沿用进程已有的环境变量。 */
export function loadProjectEnv(): void {
  try {
    process.loadEnvFile(path.join(ROOT, '.env'))
  } catch {
    // 没有 .env 时退回进程已有的环境变量。
  }
}

/** 无 Key 环境下的两轮脚本客户端：先请求工具，再基于工具结果作答。 */
export function createMockClient(input: string): ChatClient {
  const callRound = (): AssistantMessage => ({
    id: newMessageId('assistant'),
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'call-list-dir', name: 'list_dir', arguments: '{"path":"."}' }],
  })
  const answerRound = (): AssistantMessage => ({
    id: newMessageId('assistant'),
    role: 'assistant',
    content: [textBlock(`（Mock）已用 list_dir 查看目录，并针对「${input}」给出脚本化回复。`)],
  })
  return new MockChatClient([callRound, answerRound])
}
