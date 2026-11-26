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

import type { Agent } from './core/agent/index.ts'
import { runTurn } from './core/agent-loop/index.ts'
import { currentTheme, paint, paintPlain } from './tui/ansi.ts'
import { renderWelcome, type WelcomeInfo } from './tui/welcome.ts'
import { BURST_TICKS, renderDynamicWelcome, renderSceneRepaintScript } from './tui/animation.ts'
import { DeepSeekChatClient, messageText } from './core/llm/index.ts'
import type { ChatClient } from './core/llm/index.ts'
import type { PresetRow } from './plugins/preset/types.ts'
import type { PresetRegistry } from './plugins/preset/registry.ts'
import { listSessions, loadSession, saveSession } from './app/persistence.ts'
import {
  ROOT,
  configureAppModel,
  createAppAgent,
  createMockClient,
  loadProjectEnv,
  modelOptionsFromFlags,
  presets,
  restartAppAgent,
  resumeAppAgent,
  switchAppPreset,
} from './app/setup.ts'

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
  try {
    configureAppModel(modelOptionsFromFlags(args))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  for (const error of presets().fileErrors) {
    console.error(`[preset 文件错误] ${error}`)
  }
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
  const sampling = [
    agent.config.temperature === undefined ? '' : `temperature=${agent.config.temperature}`,
    agent.config.maxTokens === undefined ? '' : `maxTokens=${agent.config.maxTokens}`,
  ].filter(part => part.length > 0).join('，')
  const width = Math.max(20, process.stdout.columns ?? 80)
  const noColor = (process.env['NO_COLOR'] ?? '').length > 0
  const emit = process.stdout.isTTY === true && !noColor ? paint : paintPlain
  const info: WelcomeInfo = {
    preset: agent.config.preset ?? presets().defaultId,
    model: (mock ? 'MockChatClient' : `${agent.config.provider}/${agent.config.model}`)
      + (sampling.length === 0 ? '' : ` (${sampling})`),
    tools: agent.registry.listTools().length,
    themeName: currentTheme(),
    cwd: ROOT,
    hints: '输入问题开始对话；/preset 能力集合，/history 消息投影，/events 事件日志，exit 退出',
  }
  // 只有真实终端且没禁用颜色时才动起来；管道/NO_COLOR 走原来的静态卡，字节不变。
  const isAnimated = process.stdout.isTTY === true && !noColor
  const animatedRows = isAnimated ? renderDynamicWelcome(width, info, 0, null) : null
  if (animatedRows !== null) {
    process.stdout.write(`${animatedRows.map(paint).join('\n')}\n`)
  } else {
    process.stdout.write(`${renderWelcome(width, info).map(emit).join('\n')}\n`)
  }

  // 动画状态：TTY 下循环播放，首次发送播放 burst 后定格。
  let cliAnimTimer: ReturnType<typeof setInterval> | null = null
  let animTick = 0
  let burstTick: number | null = null
  const stopCliAnimation = (): void => {
    if (cliAnimTimer !== null) {
      clearInterval(cliAnimTimer)
      cliAnimTimer = null
    }
  }
  process.on('exit', stopCliAnimation)

  if (animatedRows !== null) {
    // 场景从卡片第 1 行开始，提示符在卡片末尾下一行：两者相差 length - 1 行。
    const offsetFromPrompt = Math.max(1, animatedRows.length - 1)
    cliAnimTimer = setInterval(() => {
      animTick += 1
      if (burstTick !== null && animTick - burstTick >= BURST_TICKS) {
        burstTick = null
        stopCliAnimation()
        return
      }
      process.stdout.write(renderSceneRepaintScript(width, animTick, burstTick, offsetFromPrompt, paint))
    }, 100)
    cliAnimTimer.unref()
  }

  // 一轮进行中时 Ctrl+C 只取消这一轮并保留会话，空闲时 Ctrl+C 退出。
  let activeTurn: AbortController | null = null
  const onInterrupt = (): void => {
    stopCliAnimation()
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
    stopCliAnimation()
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

  // 动画路径先写好提示符并保存光标锚点；重绘脚本用 DECRC 回到这里，不会碰输入行。
  let promptShown = false
  if (animatedRows !== null) {
    process.stdout.write('你 > \x1b7')
    promptShown = true
  }

  for (;;) {
    if (!promptShown) process.stdout.write('你 > ')
    promptShown = false
    const raw = await readLine()
    if (raw === null) break
    const input = raw.trim()
    if (input === 'exit' || input === 'quit') break
    if (input.length === 0) continue
    // 命令不触发 burst，但同样要停止重绘，避免后续输出被固定位置覆盖。
    if (input.startsWith('/')) stopCliAnimation()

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
    if (input === '/save' || input.startsWith('/save ')) {
      const name = input.slice('/save'.length).trim() || 'default'
      try {
        const file = saveSession(agent.session, name)
        console.log(`[已保存会话 ${name}（${agent.session.events().length} 条事件）→ ${file}]`)
      } catch (error) {
        console.log(`保存失败：${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (input === '/sessions') {
      const names = listSessions()
      console.log(names.length === 0 ? '[还没有保存的会话]' : `已保存会话：${names.join(', ')}`)
      continue
    }
    if (input === '/load' || input.startsWith('/load ')) {
      const name = input.slice('/load'.length).trim() || 'default'
      try {
        const session = loadSession(name)
        agent = resumeAppAgent(session)
        console.log(
          `[已载入会话 ${name}（${agent.id.slice(0, 8)}，${session.events().length} 条事件，`
          + `preset=${agent.config.preset ?? '未绑定'}）]`,
        )
      } catch (error) {
        console.log(`载入失败：${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (input === '/preset' || input.startsWith('/preset ')) {
      handlePreset(input.slice('/preset'.length))
      continue
    }
    if (input.startsWith('/')) {
      console.log('未知命令：/preset · /history · /events · /save · /sessions · /load · /reset · exit')
      continue
    }

    // 用户真的发了一条消息（斜杠命令已在上面 continue）：触发一次反馈动画。
    if (animatedRows !== null && cliAnimTimer !== null && burstTick === null) burstTick = animTick
    const client: ChatClient = realClient ?? createMockClient(input)
    const controller = new AbortController()
    activeTurn = controller
    // 只有真实模型 + 真实终端才逐字输出；--mock 与管道输入输出保持单行整洁。
    const streaming = realClient !== null && process.stdout.isTTY === true
    if (streaming) process.stdout.write('agent > ')
    let reasoningStarted = false
    let reasoningEnded = false
    const result = await runTurn(agent, input, client, {
      signal: controller.signal,
      parallelTools: true,
      ...(streaming
        ? {
            onDelta: (text: string) => {
              // stderr 的思考与 stdout 的回答汇到同一个终端，显式换行避免挤在一行。
              if (reasoningStarted && !reasoningEnded) {
                process.stdout.write('\n')
                reasoningEnded = true
              }
              process.stdout.write(text)
            },
            // 思考过程走 stderr：stdout 仍是干净的一行回答，管道/脚本不受影响。
            onReasoning: (text: string) => {
              if (!reasoningStarted) {
                process.stderr.write('\n[思考] ')
                reasoningStarted = true
              }
              process.stderr.write(text)
            },
          }
        : {}),
    }).finally(() => {
      activeTurn = null
      // burst 期间若 ticker 已自行停止，这里只是幂等兜底。
      if (burstTick === null) stopCliAnimation()
    })
    if (reasoningStarted && !reasoningEnded) process.stderr.write('\n')
    if (streaming) process.stdout.write('\n')
    else console.log(`agent > ${result.finalText}`)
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
