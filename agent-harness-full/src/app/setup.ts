/**
 * 应用装配：preset 注册表与 Agent 构造。
 *
 * CLI（`src/cli.ts`）和 TUI（`src/tui/main.ts`）共用这一份，避免两个入口的
 * 能力清单和提示词各说各话。这里不再手写工具数组：能看见什么工具、用哪段
 * 系统提示词，全部由 `src/plugins/preset/` 里的声明装配出来。
 */

import path from 'node:path'

import { Agent } from '../core/agent/index.ts'
import { runTurn } from '../core/agent-loop/index.ts'
import { MockChatClient, newMessageId, textBlock } from '../core/llm/index.ts'
import type { AssistantMessage, ChatClient } from '../core/llm/index.ts'
import { foldRequestHeader, Session } from '../core/session/index.ts'
import { createPresetRegistry } from '../plugins/preset/presets.ts'
import type { PresetRegistry } from '../plugins/preset/registry.ts'
import { setSubagentFactory } from '../plugins/subagent/index.ts'

/** 文件类工具的活动范围：进程启动目录。 */
export const ROOT = process.cwd()

/** 默认对话模型名。 */
export const MODEL = 'deepseek-chat'

/** 默认采样温度：事实/代码类问答更稳，避免服务端默认值偏高带来的漂移；`--temperature` 可覆盖。 */
export const DEFAULT_TEMPERATURE = 0.3

/** 未指定时使用的 preset。 */
export const DEFAULT_PRESET = 'standard'

/** 启动期可覆盖的模型与采样参数。 */
export interface AppModelOptions {
  readonly model?: string
  readonly temperature?: number
  readonly maxTokens?: number
}

// 子 Agent 固定用 research：它不含 subagent 工具，因此不会无限递归委派。
setSubagentFactory(async ({ question, client, signal, maxRounds }) => {
  const child = createAppAgent({ preset: 'research' })
  const result = await runTurn(child, question, client, {
    ...(signal === undefined ? {} : { signal }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    parallelTools: true,
  })
  return result.finalText
})

let activeModel = process.env['DEEPSEEK_MODEL']?.trim() || MODEL
let activeTemperature: number | undefined = DEFAULT_TEMPERATURE
let activeMaxTokens: number | undefined
let registry: PresetRegistry | null = null

/**
 * 设置本次进程使用的模型参数；会重建 preset 注册表，让系统提示词里的 {{model}} 跟着变。
 * 应在创建任何 Agent 之前调用。
 */
export function configureAppModel(options: AppModelOptions = {}): void {
  const model = (options.model ?? process.env['DEEPSEEK_MODEL']?.trim()) || MODEL
  if (model.trim().length === 0) throw new Error('模型名不能为空')
  activeModel = model
  activeTemperature = options.temperature ?? DEFAULT_TEMPERATURE
  activeMaxTokens = options.maxTokens
  registry = null
}

/** 从 `--model` / `--temperature` / `--max-tokens` 里解析模型参数。 */
export function modelOptionsFromFlags(args: readonly string[]): AppModelOptions {
  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag)
    return index < 0 ? undefined : args[index + 1]
  }
  const model = value('--model')
  const rawTemperature = value('--temperature')
  const rawMaxTokens = value('--max-tokens')

  let temperature: number | undefined
  if (rawTemperature !== undefined) {
    temperature = Number(rawTemperature)
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new Error('--temperature 需要 0 到 2 之间的数字')
    }
  }
  let maxTokens: number | undefined
  if (rawMaxTokens !== undefined) {
    maxTokens = Number(rawMaxTokens)
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
      throw new Error('--max-tokens 需要正整数')
    }
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}

/** 当前生效的模型参数，便于入口打印。 */
export function appModelOptions(): AppModelOptions {
  return {
    model: activeModel,
    ...(activeTemperature === undefined ? {} : { temperature: activeTemperature }),
    ...(activeMaxTokens === undefined ? {} : { maxTokens: activeMaxTokens }),
  }
}

/** 进程内共享的 preset 注册表，首次取用时按当前模型建好。 */
export function presets(): PresetRegistry {
  if (registry === null) {
    registry = createPresetRegistry({ root: ROOT, model: activeModel, defaultId: DEFAULT_PRESET })
  }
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
    config: {
      provider: 'deepseek',
      // preset 指定的模型优先：内置联网工具只在 deepseek-flash 上可用。
      model: composition.model ?? activeModel,
      ...(activeTemperature === undefined ? {} : { temperature: activeTemperature }),
      ...(activeMaxTokens === undefined ? {} : { maxTokens: activeMaxTokens }),
      ...(composition.serverTools === undefined || composition.serverTools.length === 0
        ? {}
        : { serverTools: composition.serverTools }),
      preset: composition.presetId,
    },
    scope: composition.scope,
    session,
  })
}

/**
 * 从磁盘恢复的会话重建 Agent。
 *
 * 已开过轮的会话不能走 `bind`，所以这里用只读的 `compose` 取工具与提示词；
 * 请求头里记录的配置优先，保证恢复后与保存前用同一套模型参数。
 *
 * @param session - 已恢复并闭合轮次的会话。
 * @returns 绑定该会话的 Agent。
 */
export function resumeAppAgent(session: Session): Agent {
  const host = presets()
  const folded = foldRequestHeader(session.events())
  const wanted = folded?.config.preset ?? host.presetForSession(session) ?? undefined
  const composition = host.compose(wanted)
  return new Agent({
    systemPrompt: composition.systemPrompt,
    config: {
      ...(folded?.config ?? { provider: 'deepseek', model: activeModel }),
      preset: folded?.config.preset ?? composition.presetId,
    },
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
