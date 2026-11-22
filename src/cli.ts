#!/usr/bin/env node
/**
 * 交互式命令行 agent 入口（纯文本版，方便管道与脚本驱动）。
 *
 * 用法：
 *   npm run chat                    真实 DeepSeek 模型，Key 取自 .env 的 DEEPSEEK_API_KEY
 *   npm run chat -- --mock          无 Key 环境用脚本客户端跑通"模型请求→工具→回灌→回复"
 *   npm run chat -- --preset minimal  只用某个 preset 的能力集合启动
 *   npm run tui                     全屏 TUI 版（同一套会话内核，见 src/tui/main.ts）
 *
 * 工具与系统提示词来自 `src/app/setup.ts` 装配的 preset，两个入口共用同一份。
 */

import readline from 'node:readline/promises'

import type { Agent } from './app/core/agent/index.ts'
import { runTurn } from './app/core/agent-loop/index.ts'
import { DeepSeekChatClient, messageText } from './app/core/llm/index.ts'
import type { ChatClient } from './app/core/llm/index.ts'
import type { SessionEvent } from './app/core/session/index.ts'
import type { PresetRow } from './app/plugins/preset/types.ts'
import type { PresetRegistry } from './app/plugins/preset/registry.ts'
import {
  ROOT,
  createAppAgent,
  createMockClient,
  loadProjectEnv,
  presets,
  restartAppAgent,
  switchAppPreset,
} from './app/setup.ts'

/** 打印本轮新增事件里的工具轨迹。 */
function printToolTrace(events: readonly SessionEvent[]): void {
  for (const event of events) {
    if (event.type === 'tool/call') {
      console.log(`  ⮞ ${event.data.name} ${event.data.arguments}`)
    } else if (event.type === 'tool/result') {
      const text = messageText(event.data.message).replace(/\s+/g, ' ').slice(0, 120)
      console.log(`  ⮞ ${event.data.message.isError ? '失败' : '结果'} ${text}`)
    }
  }
}

/** 打印从事件日志投影出来的消息历史。 */
function printHistory(agent: Agent): void {
  const messages = agent.history()
  console.log(`会话 ${agent.id.slice(0, 8)}：消息投影共 ${messages.length} 条`)
  for (const message of messages) {
    console.log(`  [${message.role}] ${messageText(message).replace(/\s+/g, ' ').slice(0, 100)}`)
  }
}

/** 打印事件日志本身：日志才是唯一事实源，消息历史只是它的投影。 */
function printEvents(agent: Agent): void {
  const events = agent.session.events()
  console.log(`会话 ${agent.id.slice(0, 8)}：事件日志共 ${events.length} 条`)
  for (const event of events) {
    const time = new Date(event.time).toLocaleTimeString('zh-CN', { hour12: false })
    // 请求头里记着这次请求真正发给模型的配置，包括用的是哪条 preset。
    const mark = event.type === 'request/header' ? ` preset=${event.data.header.config.preset ?? '无'}` : ''
    console.log(`  #${String(event.seq).padStart(3, ' ')} ${event.type}${mark} ${time}`)
  }
}

/** 一行 preset 的工具概览；装配失败时给出原因。 */
function presetSummary(host: PresetRegistry, row: PresetRow): string {
  if (row.broken !== undefined) return `装配失败：${row.broken.split('\n')[0] ?? row.broken}`
  const tools = host.compose(row.id).rows.flatMap(r => [...r.tools])
  return tools.length === 0 ? '（无工具）' : tools.join(', ')
}

/** 打印名册，标出当前会话用的是哪个。 */
function printPresets(agent: Agent): void {
  const host = presets()
  const current = host.composedPreset(agent.session.id) ?? host.defaultId
  console.log(`preset 名册（当前=${current}，默认=${host.defaultId}）：`)
  for (const row of host.list()) {
    const mark = row.id === current ? '*' : ' '
    const label = row.name === undefined ? row.id : `${row.id}（${row.name}）`
    console.log(`  ${mark} ${label.padEnd(20)} ${presetSummary(host, row)}`)
    if (row.description !== undefined) console.log(`    ${row.description}`)
  }
  console.log('  /preset show <id> 看组成，/preset switch <id> 换（仅限没开过轮的会话）')
}

/** 打印某个 preset 的声明与装配结果。 */
function printPresetDetail(host: PresetRegistry, id: string): void {
  console.log(host.readDocument(id))
  const row = host.resolve(id)
  if (row.broken !== undefined) return
  const composition = host.compose(id)
  console.log(`  权限=${composition.permissions.join('/')} 工具=${composition.rows.flatMap(r => [...r.tools]).join(', ') || '无'}`)
  console.log(`  系统提示词 ${composition.systemPrompt.length} 字：${composition.systemPrompt.replace(/\s+/g, ' ').slice(0, 120)}…`)
}

/** 从参数里取 `--flag value` 的值。 */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index < 0 ? undefined : args[index + 1]
}

/** 命令行主流程。 */
async function main(): Promise<number> {
  loadProjectEnv()

  const args = process.argv.slice(2)
  const mock = args.includes('--mock')
  const requestedPreset = flagValue(args, '--preset')
  if (!mock && (process.env['DEEPSEEK_API_KEY'] ?? '').trim().length === 0) {
    console.error('未设置 DEEPSEEK_API_KEY。请在 .env 写入 Key，或用 `npm run chat -- --mock` 离线跑通链路。')
    return 1
  }
  const realClient: ChatClient | null = mock ? null : new DeepSeekChatClient()

  let agent: Agent
  try {
    agent = createAppAgent(requestedPreset === undefined ? {} : { preset: requestedPreset })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(`可用 preset：${presets().list().map(row => row.id).join(', ')}`)
    return 1
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  console.log(
    `agent-harness 就绪：preset=${agent.config.preset ?? '未绑定'}，模型=${mock ? 'MockChatClient' : agent.config.model}，`
      + `工具=${agent.registry.listTools().length} 个，目录=${ROOT}`,
  )
  console.log('输入问题开始对话；/preset 看能力集合，/history 看消息投影，/events 看事件日志，/reset 重开会话，exit 退出。')

  // 一轮进行中时 Ctrl+C 只取消这一轮并保留会话，空闲时 Ctrl+C 退出。
  let activeTurn: AbortController | null = null
  const onInterrupt = (): void => {
    if (activeTurn === null) {
      rl.close()
      return
    }
    activeTurn.abort()
    console.log('\n[已取消当前轮次，会话保留，可继续提问]')
  }
  rl.on('SIGINT', onInterrupt)
  process.on('SIGINT', onInterrupt)

  // 管道输入的多个问题会在同一批 line 事件里到达，必须先入队，否则后面的行会丢。
  const queuedLines: string[] = []
  let waiter: ((value: string | null) => void) | null = null
  let inputClosed = false
  rl.on('line', line => {
    if (waiter === null) {
      queuedLines.push(line)
      return
    }
    const resolve = waiter
    waiter = null
    resolve(line)
  })
  rl.on('close', () => {
    inputClosed = true
    if (waiter !== null) {
      const resolve = waiter
      waiter = null
      resolve(null)
    }
  })
  const readLine = (): Promise<string | null> => {
    const next = queuedLines.shift()
    if (next !== undefined) return Promise.resolve(next)
    if (inputClosed) return Promise.resolve(null)
    return new Promise<string | null>(resolve => {
      waiter = resolve
    })
  }

  /** 处理 /preset 子命令。 */
  const handlePreset = (rest: string): void => {
    const host = presets()
    const parts = rest.trim().length === 0 ? [] : rest.trim().split(/\s+/)
    const [sub, id] = parts
    if (sub === undefined || sub === 'list') {
      printPresets(agent)
      return
    }
    if (sub === 'show') {
      if (id === undefined) {
        console.log('用法：/preset show <id>')
        return
      }
      try {
        printPresetDetail(host, id)
      } catch (error) {
        console.log(error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (sub === 'switch') {
      if (id === undefined) {
        console.log('用法：/preset switch <id>')
        return
      }
      try {
        agent = switchAppPreset(agent, id)
        console.log(`[已切到 preset ${id}：工具 ${agent.registry.listTools().length} 个]`)
        console.log(`[日志里下一次请求头会记 preset=${id}，/events 可查]`)
      } catch (error) {
        console.log(`切换失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    console.log('用法：/preset [list|show <id>|switch <id>]')
  }

  for (;;) {
    process.stdout.write('你 > ')
    const raw = await readLine()
    if (raw === null) break
    const input = raw.trim()
    if (input === 'exit' || input === 'quit') break
    if (input.length === 0) continue

    if (input === '/history') {
      printHistory(agent)
      continue
    }
    if (input === '/events') {
      printEvents(agent)
      continue
    }
    if (input === '/reset') {
      agent = restartAppAgent(agent)
      console.log(`[已重开会话 ${agent.id.slice(0, 8)}，preset=${agent.config.preset ?? '未绑定'}]`)
      continue
    }
    if (input === '/preset' || input.startsWith('/preset ')) {
      handlePreset(input.slice('/preset'.length))
      continue
    }
    if (input.startsWith('/')) {
      console.log('未知命令：/preset · /history · /events · /reset · exit')
      continue
    }

    const client: ChatClient = realClient ?? createMockClient(input)
    const fromSeq = agent.session.seq
    const controller = new AbortController()
    activeTurn = controller
    const result = await runTurn(agent, input, client, { signal: controller.signal }).finally(() => {
      activeTurn = null
    })
    printToolTrace(agent.session.snapshotEvents(fromSeq))
    console.log(`agent > ${result.finalText}`)
    if (result.status !== 'completed') {
      console.log(`  [status=${result.status}${result.error === undefined ? '' : ` ${result.error}`}]`)
    }
  }

  rl.close()
  return 0
}

main()
  .then(code => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
