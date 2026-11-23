#!/usr/bin/env node
/**
 * TUI 入口：全屏终端里的 agent。
 *
 * 用法：
 *   npm run tui              真实 DeepSeek 模型，Key 取自 .env
 *   npm run tui -- --mock    无 Key 环境用脚本客户端跑通渲染链路
 *   npm run tui -- --preset research   只用某个 preset 的能力集合启动
 *   npm run tui -- --theme light       换配色（dark / light / mono），进界面后 /theme 也能换
 *
 * 与 `npm run chat` 共用 src/app/setup.ts 装配的 preset，只是换了一层皮。
 */

import type { Agent } from '../app/core/agent/index.ts'
import { DeepSeekChatClient, type ChatClient } from '../app/core/llm/index.ts'
import {
  configureAppModel,
  createAppAgent,
  createMockClient,
  loadProjectEnv,
  modelOptionsFromFlags,
  presets,
  restartAppAgent,
  switchAppPreset,
} from '../app/setup.ts'
import { runTui } from './app.ts'
import { setTheme, themeNames } from './ansi.ts'

/** 从参数里取 `--flag value` 的值。 */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index < 0 ? undefined : args[index + 1]
}

/** 主流程。 */
async function main(): Promise<number> {
  loadProjectEnv()

  const args = process.argv.slice(2)
  const mock = args.includes('--mock')
  const requestedPreset = flagValue(args, '--preset')
  const requestedTheme = flagValue(args, '--theme')
  try {
    configureAppModel(modelOptionsFromFlags(args))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  const themeName = requestedTheme === undefined ? undefined : themeNames.find(name => name === requestedTheme)
  if (requestedTheme !== undefined && themeName === undefined) {
    console.error(`没有主题 ${requestedTheme}。可用：${themeNames.join(', ')}（进界面后 /theme 也能换）`)
    return 1
  }
  if (themeName !== undefined) setTheme(themeName)
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    console.error('TUI 需要真实终端（stdin/stdout 都要是 TTY）。非交互环境请用 `npm run chat`，它可以管道驱动。')
    return 1
  }
  if (!mock && (process.env['DEEPSEEK_API_KEY'] ?? '').trim().length === 0) {
    console.error('未设置 DEEPSEEK_API_KEY。请在 .env 写入 Key，或用 `npm run tui -- --mock` 离线跑通渲染链路。')
    return 1
  }

  let agent: Agent
  try {
    agent = createAppAgent(requestedPreset === undefined ? {} : { preset: requestedPreset })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(`可用 preset：${presets().list().map(row => row.id).join(', ')}`)
    return 1
  }

  const real: ChatClient | null = mock ? null : new DeepSeekChatClient()
  return await runTui({
    stdin: process.stdin,
    stdout: process.stdout,
    makeClient: input => real ?? createMockClient(input),
    presets: { registry: presets(), switchTo: switchAppPreset, restart: restartAppAgent },
    agent,
  })
}

main()
  .then(code => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    // 任何异常都先退出备用屏，否则用户的终端会停在花屏状态。
    process.stdout.write('\x1b[?1049l\x1b[?25h')
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
