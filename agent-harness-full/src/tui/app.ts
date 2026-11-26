/**
 * TUI 交互层：raw mode 键盘、事件轮询、逐帧重绘、取消与待处理队列。
 *
 * 屏幕内容全部由会话事件投影而来，因此 TUI 崩溃重启不影响事实源；
 * 一轮进行中再按回车会把提问排进队列，状态栏的"待处理 N"就是这个队列的长度。
 */

import type { Agent } from '../core/agent/index.ts'
import { runTurn } from '../core/agent-loop/index.ts'
import { messageText, type ChatClient } from '../core/llm/index.ts'
import type { SessionEvent } from '../core/session/index.ts'
import type { PresetRegistry } from '../plugins/preset/registry.ts'
import {
  clipSegments,
  currentTheme,
  padSegments,
  paint,
  seg,
  segmentWidth,
  setTheme,
  term,
  theme,
  themeNames,
  themeRoster,
  textWidth,
  type Segment,
} from './ansi.ts'
import { renderAnswerBox } from './answer-box.ts'
import {
  BURST_TICKS,
  renderDynamicWelcome,
  renderScene,
  renderSceneTitle,
  sceneLevel,
} from './animation.ts'
import { renderThinkingLine, type ThinkingSnapshot } from './thinking.ts'
import { TranscriptProjector, toolElapsed, type TuiEntry } from './transcript.ts'

/** TUI 用到的 preset 操作，由 setup 提供实现。 */
export interface TuiPresets {
  readonly registry: PresetRegistry
  /** 在空白会话上换 preset，返回新 Agent。 */
  readonly switchTo: (agent: Agent, id: string) => Agent
  /** 重开会话，preset 沿用当前的。 */
  readonly restart: (agent: Agent) => Agent
}

/** TUI 需要的运行环境注入点，方便测试与替换入口。 */
export interface TuiConfig {
  readonly stdin: NodeJS.ReadStream & { isTTY: boolean }
  readonly stdout: NodeJS.WriteStream
  /** 每条提问用的模型客户端；离线 Mock 需要读输入文本。 */
  readonly makeClient: (input: string) => ChatClient
  /** preset 名册与切换。 */
  readonly presets: TuiPresets
  /** 初始 Agent。 */
  readonly agent: Agent
}

/** 解析后的按键。 */
export type Key =
  | { readonly name: 'text'; readonly chars: string }
  | {
      readonly name:
        | 'enter'
        | 'backspace'
        | 'delete'
        | 'up'
        | 'down'
        | 'left'
        | 'right'
        | 'home'
        | 'end'
        | 'pageup'
        | 'pagedown'
        | 'escape'
        | 'ctrl-c'
        | 'ctrl-d'
        | 'ctrl-l'
        | 'ctrl-u'
        | 'ignore'
    }

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

const CSI_KEYS: Record<string, Exclude<Key['name'], 'text'>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  '1~': 'home',
  '4~': 'end',
  '3~': 'delete',
  '5~': 'pageup',
  '6~': 'pagedown',
}

/** 把一段终端输入切成按键序列。 */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = []
  let index = 0
  while (index < data.length) {
    const ch = data[index] ?? ''
    if (ch === '\x1b') {
      const rest = data.slice(index + 1)
      const csi = /^\[([0-9;?]*)([A-Za-z~])/.exec(rest)
      if (csi !== null) {
        const code = `${csi[1] ?? ''}${csi[2] ?? ''}`
        keys.push({ name: CSI_KEYS[code] ?? 'ignore' })
        index += 1 + (csi[0] ?? '').length
        continue
      }
      const ss3 = /^O([A-D])/.exec(rest)
      if (ss3 !== null) {
        const map: Record<string, Exclude<Key['name'], 'text'>> = { A: 'home', B: 'up', C: 'end', D: 'down' }
        keys.push({ name: map[ss3[1] ?? ''] ?? 'ignore' })
        index += 3
        continue
      }
      keys.push({ name: 'escape' })
      index += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      keys.push({ name: 'enter' })
      index += 1
      continue
    }
    if (ch === '\x7f' || ch === '\x08') {
      keys.push({ name: 'backspace' })
      index += 1
      continue
    }
    const code = ch.charCodeAt(0)
    if (code === 3) {
      keys.push({ name: 'ctrl-c' })
      index += 1
      continue
    }
    if (code === 4) {
      keys.push({ name: 'ctrl-d' })
      index += 1
      continue
    }
    if (code === 12 || code === 15) {
      keys.push({ name: 'ctrl-l' })
      index += 1
      continue
    }
    if (code === 21) {
      keys.push({ name: 'ctrl-u' })
      index += 1
      continue
    }
    if (code < 32) {
      index += 1
      continue
    }
    // 连续可见字符合成一次文本插入，代理对自然包含在内。
    let text = ''
    while (index < data.length) {
      const next = data[index] ?? ''
      const nextCode = next.charCodeAt(0)
      if (next === '\x1b' || next === '\r' || next === '\n' || next === '\x7f' || nextCode < 32) break
      text += next
      index += 1
    }
    if (text.length > 0) keys.push({ name: 'text', chars: text })
  }
  return keys
}

/** 毫秒耗时的可读形式。 */
export function formatMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  return safe < 1000 ? `${safe} ms` : `${(safe / 1000).toFixed(1)} s`
}

/** 工具行：运行中是 `● 名称 {参数}`，完成后是 `▶ 名称 …… 耗时`，耗时右对齐成一列。 */
export function toolRow(entry: Extract<TuiEntry, { kind: 'tool' }>, now: number, width: number): Segment[] {
  const running = entry.endedAt === null
  const dot = running ? '●' : '▶'
  const dotStyle = running ? theme.toolRun : entry.isError ? theme.toolError : theme.toolDone
  const head = [seg(`${dot} `, dotStyle), seg(entry.name, theme.bold)]
  if (running) {
    if (entry.args.length > 0) head.push(seg(` ${entry.args}`, theme.meta))
    return clipSegments(head, width)
  }
  // 耗时对齐到行尾，多次调用就能竖着读出一列时间。
  const time = seg(formatMs(toolElapsed(entry, now)), theme.meta)
  const clipped = clipSegments(head, Math.max(1, width - segmentWidth([time]) - 1))
  return [...padSegments(clipped, Math.max(0, width - segmentWidth([time]))), time]
}

/** 结果摘要行：缩进对齐工具行，失败的那条整行标红。 */
function summaryRow(entry: Extract<TuiEntry, { kind: 'tool' }>, width: number): Segment[] {
  const style = entry.isError ? theme.error : theme.meta
  return clipSegments([seg('  ↳ ', theme.meta), seg(entry.summary, style)], width)
}

/** 提示块的一行：左侧一条竖线，把命令输出和对话分开。 */
function noticeRow(text: string, width: number): Segment[] {
  return clipSegments([seg('▎ ', theme.meta), seg(text, theme.quote)], width)
}

/** 把投影条目展开成屏幕文本行（含 ANSI）。 */
export function entryLines(entries: readonly TuiEntry[], width: number, now: number): string[] {
  const rows: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'user') {
      rows.push(paint(clipSegments([seg('❯ ', theme.user), seg(entry.text, theme.user)], width)))
      rows.push('')
      continue
    }
    if (entry.kind === 'tool') {
      rows.push(paint(toolRow(entry, now, width)))
      if (entry.endedAt !== null && entry.summary.length > 0) rows.push(paint(summaryRow(entry, width)))
      continue
    }
    if (entry.kind === 'answer') {
      for (const line of renderAnswerBox(entry.text, width)) rows.push(paint(line))
      rows.push('')
      continue
    }
    for (const line of entry.text.split('\n')) rows.push(paint(noticeRow(line, width)))
    rows.push('')
  }
  return rows
}

/** 思考面板的一行：只在轮次运行时临时显示，不进入会话投影。 */
export function thinkingPanelRow(thinking: string, width: number): Segment[] {
  return clipSegments(
    [seg('▎ [思考] ', theme.meta), seg(thinking.replace(/\s+/g, ' '), theme.quote)],
    width,
  )
}

/** 状态栏整行上底色：每段样式前缀背景色，没指定前景的段用 statusFg。 */
function statusBar(segments: readonly Segment[], width: number): Segment[] {
  return padSegments(segments, width).map(part =>
    seg(part.text, `${theme.status}${part.style.length === 0 ? theme.statusFg : part.style}`),
  )
}

/** 跑一次全屏 TUI，直到退出。 */
export async function runTui(config: TuiConfig): Promise<number> {
  const { stdin, stdout } = config
  if (stdin.isTTY !== true) throw new Error('TUI 需要真实终端；离线跑通请用 `npm run chat`。')

  let resolveExit: (code: number) => void = () => {}
  const exitPromise = new Promise<number>(resolve => {
    resolveExit = resolve
  })
  let timer: ReturnType<typeof setInterval> | null = null

  const projector = new TranscriptProjector()
  let agent = config.agent
  let cursor = agent.session.seq

  const chars: string[] = []
  let caret = 0
  const queue: string[] = []
  let busy = false
  let note = '就绪'
  /** 当前轮次模型的思考增量；只用于临时面板，不写进会话事件。 */
  let thinking = ''
  let thinkingStartedAt = 0
  let turnStartSeq = agent.session.seq
  let frame = 0
  let turnStartedAt = 0
  let scroll = 0
  let dirty = true
  let exiting = false
  let controller: AbortController | null = null
  /** 像素动画：独立 100ms tick，burst 由用户提交触发。 */
  let animTick = 0
  let burstAtTick: number | null = null
  let firstSubmitDone = false
  let animTimer: ReturnType<typeof setInterval> | null = null
  const decoder = new TextDecoder()

  const inputText = (): string => chars.join('')
  const touch = (): void => {
    dirty = true
  }

  /** 消费新增事件；事件日志才是屏幕内容的唯一来源。 */
  const pollEvents = (): void => {
    const events: readonly SessionEvent[] = agent.session.snapshotEvents(cursor)
    if (events.length === 0) return
    cursor = agent.session.seq
    projector.apply(events)
    scroll = 0
    touch()
  }

  /** 组装并写出当前帧。 */
  const draw = (): void => {
    frame += 1
    const width = Math.max(20, stdout.columns || 80)
    const height = Math.max(6, stdout.rows || 24)
    // 动画卡片常驻屏幕上方，思考面板另占一行；两者都不进入会话投影。
    const thinkingActive = thinking.length > 0
    const info = {
      preset: agent.config.preset ?? config.presets.registry.defaultId,
      model: `${agent.config.provider}/${agent.config.model}`,
      tools: agent.registry.listTools().length,
      themeName: currentTheme(),
      hints: '↵ 提问 · /help 命令 · Esc 取消 · Ctrl+C 退出',
    }
    const cardRows =
      height < 12
        ? [renderSceneTitle(width, animTick, sceneLevel(animTick))]
        : height < 20 || firstSubmitDone
          ? [
              renderSceneTitle(width, animTick, sceneLevel(animTick)),
              ...renderScene(Math.max(0, width - 4), animTick, burstAtTick),
            ]
          : renderDynamicWelcome(width, info, animTick, burstAtTick)
    const welcomeRows = cardRows.map(line => paint(line))
    const reserved = (thinkingActive ? 1 : 0) + welcomeRows.length + 1
    const transcriptHeight = Math.max(1, height - 2 - reserved)

    const rows = entryLines(projector.entries(), width, Date.now())
    // /reset 之后投影是空的，给一行说明，别让屏幕像挂了。
    if (rows.length === 0) {
      rows.push(paint(noticeRow('会话已重开，还没有内容：输入问题后回车开始，/help 看命令与按键。', width)))
      rows.push('')
    }
    const maxStart = Math.max(0, rows.length - transcriptHeight)
    // 先夹住滚动偏移，避免指示器报出比实际可滚行数更大的数字。
    scroll = Math.min(scroll, maxStart)
    const start = maxStart - scroll
    const shown = rows.slice(start, start + transcriptHeight)

    const prompt = clipSegments([seg('❯ ', theme.accent), seg(inputText())], width)
    const caretColumn = Math.min(width - 1, 2 + textWidth(inputText().slice(0, caret)))

    const left: Segment[] = [
      seg('◆ ', theme.accent),
      seg(`${agent.config.provider}/${agent.config.model}`, theme.statusFg),
      seg(' · ', theme.meta),
      seg(agent.config.preset ?? config.presets.registry.defaultId, theme.success),
      seg(' · ', theme.meta),
      seg(busy ? `${SPINNER[frame % SPINNER.length] ?? ''} ` : '', theme.thinking),
      seg(busy ? `运行中 ${formatMs(Date.now() - turnStartedAt)}` : `● ${note}`, busy ? theme.thinking : theme.success),
      seg(' · ', theme.meta),
      seg(`待处理 ${queue.length}`, queue.length === 0 ? theme.meta : theme.thinking),
      seg(' · ', theme.meta),
      seg(`工具 ${agent.registry.listTools().length}`, theme.meta),
      seg(' · ', theme.meta),
      seg(`主题 ${currentTheme()}`, theme.meta),
    ]
    if (scroll > 0) left.push(seg(' · ', theme.meta), seg(`↑${scroll}`, theme.meta))

    const hint: Segment[] = [seg('/help · Esc 取消 · Ctrl+C 退出', theme.meta)]
    const gap = Math.max(1, width - segmentWidth(left) - segmentWidth(hint))
    const bar = statusBar([...left, seg(' '.repeat(gap)), ...hint], width)

    let out = term.home
    for (const row of welcomeRows) out += `${row}\x1b[0K\r\n`
    if (welcomeRows.length > 0) out += '\x1b[0K\r\n'
    for (const row of shown) out += `${row}\x1b[0K\r\n`
    if (thinkingActive) {
      const snapshot: ThinkingSnapshot = {
        text: thinking,
        startedAt: thinkingStartedAt,
        tools: agent.session.events().slice(turnStartSeq).filter(event => event.type === 'tool/call').length,
        active: busy,
      }
      out += `${paint(renderThinkingLine(snapshot, frame, width))}\x1b[0K\r\n`
    }
    out += `${paint(prompt)}\x1b[0K\r\n`
    out += `${paint(bar)}\x1b[0K`
    out += term.eraseBelow
    out += term.move(height - 1, caretColumn)
    stdout.write(out)
    dirty = false
  }

  const pushNotice = (text: string): void => {
    projector.pushNotice(text)
    scroll = 0
    touch()
  }

  /** 依次执行队列里的提问；一轮结束才起下一轮，避免两个 turn 在日志里交叠。 */
  const pump = async (): Promise<void> => {
    if (busy || exiting || queue.length === 0) return
    const input = queue.shift() ?? ''
    busy = true
    // 直接提交与排队提交都经过这里：触发一次发送反馈，并把卡片切到紧凑模式。
    burstAtTick = animTick
    firstSubmitDone = true
    turnStartedAt = Date.now()
    thinkingStartedAt = turnStartedAt
    turnStartSeq = agent.session.seq
    controller = new AbortController()
    touch()
    try {
      thinking = ''
      const result = await runTurn(agent, input, config.makeClient(input), {
        signal: controller.signal,
        parallelTools: true,
        onReasoning: (text: string) => {
          if (thinking.length === 0) thinkingStartedAt = Date.now()
          thinking = `${thinking}${text}`.slice(-400)
          touch()
        },
      })
      note =
        result.status === 'completed'
          ? '就绪'
          : result.status === 'aborted'
            ? '已取消本轮'
            : result.status === 'max-rounds'
              ? '已达最大轮次'
              : `错误：${result.error ?? result.status}`
    } catch (error) {
      note = `错误：${error instanceof Error ? error.message : String(error)}`
    } finally {
      busy = false
      controller = null
      pollEvents()
      void pump()
    }
  }

  /** 一行 preset 的工具概览，装配失败时给原因。 */
  const presetSummary = (row: { readonly id: string; readonly broken?: string }): string => {
    if (row.broken !== undefined) return `装配失败：${row.broken.split('\n')[0] ?? row.broken}`
    return config.presets.registry.compose(row.id).rows.flatMap(r => [...r.tools]).join(', ') || '（无工具）'
  }

  /** `/preset [list|show <id>|switch <id>]` */
  const runPresetCommand = (rest: string): void => {
    const registry = config.presets.registry
    const parts = rest.length === 0 ? ['list'] : rest.split(/\s+/)
    const sub = parts[0] ?? 'list'
    const id = parts[1]
    if (sub === 'list') {
      const current = agent.config.preset ?? registry.defaultId
      const lines = registry.list().map(row => {
        const mark = row.id === current ? '*' : ' '
        return `  ${mark} ${row.id.padEnd(9)} ${presetSummary(row)}`
      })
      pushNotice(
        [`preset 名册（当前=${current}，默认=${registry.defaultId}）：`, ...lines].join('\n'),
      )
      return
    }
    if (sub === 'show') {
      if (id === undefined) {
        pushNotice('用法：/preset show <id>')
        return
      }
      try {
        pushNotice(`${registry.readDocument(id)}\n工具：${presetSummary(registry.resolve(id))}`)
      } catch (error) {
        pushNotice(error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (sub === 'switch') {
      if (id === undefined) {
        pushNotice('用法：/preset switch <id>')
        return
      }
      if (busy) {
        pushNotice('本轮仍在运行，先按 Esc 取消再换 preset')
        return
      }
      try {
        agent = config.presets.switchTo(agent, id)
        cursor = agent.session.seq
        note = '就绪'
        pushNotice(`已切到 preset ${id}：${presetSummary(registry.resolve(id))}`)
      } catch (error) {
        pushNotice(`切换失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    pushNotice('用法：/preset [list|show <id>|switch <id>]')
  }

  /** `/theme [list|<名字>]`：换配色，下一帧起全局生效，不动任何已投影的内容。 */
  const runThemeCommand = (rest: string): void => {
    const arg = rest.length === 0 ? '' : (rest.split(/\s+/)[0] ?? '')
    if (arg.length === 0 || arg === 'list') {
      pushNotice([`主题名册（当前=${currentTheme()}）：`, themeRoster()].join('\n'))
      return
    }
    const found = themeNames.find(name => name === arg)
    if (found === undefined) {
      pushNotice(`没有主题 ${arg}。可用：${themeNames.join(', ')}`)
      return
    }
    setTheme(found)
    pushNotice(`已切到主题 ${found}；想在启动时固定就用 \`npm run tui -- --theme ${found}\`。`)
  }

  const runCommand = (line: string): void => {
    if (line === '/help') {
      pushNotice(
        [
          '/help 本帮助          /tools 工具清单',
          '/preset 能力集合      /preset show <id> 看组成',
          '/theme 换主题         /theme list 看名册',
          '/history 消息投影     /events 事件日志',
          '/reset 重开会话       /quit 退出',
          '回车提问；运行中再按回车会把提问排进队列（状态栏"待处理"）。',
          'Esc 取消当前轮次（会话保留）；Ctrl+C 空闲时退出。',
          '↑/↓、PgUp/PgDn 滚动历史；Ctrl+L 重绘。',
        ].join('\n'),
      )
      return
    }
    if (line === '/theme' || line.startsWith('/theme ')) {
      runThemeCommand(line.slice('/theme'.length).trim())
      return
    }
    if (line === '/preset' || line.startsWith('/preset ')) {
      runPresetCommand(line.slice('/preset'.length).trim())
      return
    }
    if (line === '/tools') {
      const list = agent.registry.listTools().map(tool => `${tool.name} — ${tool.description}`).join('\n')
      pushNotice(list.length > 0 ? list : '（没有注册工具）')
      return
    }
    if (line === '/history') {
      const messages = agent.history()
      pushNotice(
        `消息投影 ${messages.length} 条：\n${messages
          .map(message => `[${message.role}] ${messageText(message).replace(/\s+/g, ' ').slice(0, 80)}`)
          .join('\n')}`,
      )
      return
    }
    if (line === '/events') {
      const events = agent.session.events()
      const tail = events.slice(-30).map(event => `#${String(event.seq).padStart(3, ' ')} ${event.type}`)
      pushNotice(`事件日志共 ${events.length} 条（末 ${tail.length} 条）：\n${tail.join('\n')}`)
      return
    }
    if (line === '/reset') {
      if (busy) {
        pushNotice('本轮仍在运行，先按 Esc 取消再 /reset')
        return
      }
      agent = config.presets.restart(agent)
      cursor = agent.session.seq
      projector.clear()
      queue.length = 0
      note = '就绪'
      pushNotice(`已重开会话 ${agent.id.slice(0, 8)}（preset=${agent.config.preset ?? '未绑定'}）`)
      return
    }
    if (line === '/quit' || line === '/exit') {
      void leave()
      return
    }
    pushNotice(`未知命令：${line}（/help 看可用命令）`)
  }

  const leave = async (): Promise<void> => {
    if (exiting) return
    exiting = true
    controller?.abort()
    if (timer !== null) clearInterval(timer)
    if (animTimer !== null) clearInterval(animTimer)
    process.off('SIGWINCH', onResize)
    stdin.off('data', onData)
    stdin.setEncoding('utf8')
    stdin.setRawMode(false)
    stdout.write(term.showCursor + '\x1b[0m' + term.altOff)
    resolveExit(0)
  }

  const onData = (chunk: string | Buffer): void => {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    for (const key of parseKeys(text)) {
      if (key.name === 'ctrl-c') {
        if (busy) {
          controller?.abort()
          pushNotice('已请求取消本轮，会话保留')
        } else {
          void leave()
        }
        continue
      }
      if (key.name === 'ctrl-d') {
        if (inputText().length === 0) void leave()
        continue
      }
      if (key.name === 'ctrl-l') {
        stdout.write(term.clearDisplay)
        touch()
        continue
      }
      if (key.name === 'escape') {
        if (busy) {
          controller?.abort()
          pushNotice('已请求取消本轮，会话保留')
        } else if (inputText().length > 0) {
          chars.length = 0
          caret = 0
          touch()
        }
        continue
      }
      if (key.name === 'enter') {
        const input = inputText().trim()
        chars.length = 0
        caret = 0
        if (input.length === 0) continue
        if (input.startsWith('/')) {
          projector.pushNotice(`❯ ${input}`)
          scroll = 0
          runCommand(input)
          continue
        }
        queue.push(input)
        void pump()
        continue
      }
      if (key.name === 'backspace') {
        if (caret > 0) {
          chars.splice(caret - 1, 1)
          caret -= 1
          touch()
        }
        continue
      }
      if (key.name === 'delete') {
        chars.splice(caret, 1)
        touch()
        continue
      }
      if (key.name === 'ctrl-u') {
        chars.length = 0
        caret = 0
        touch()
        continue
      }
      if (key.name === 'left') {
        caret = Math.max(0, caret - 1)
        touch()
        continue
      }
      if (key.name === 'right') {
        caret = Math.min(chars.length, caret + 1)
        touch()
        continue
      }
      if (key.name === 'home') {
        caret = 0
        touch()
        continue
      }
      if (key.name === 'end') {
        caret = chars.length
        touch()
        continue
      }
      if (key.name === 'up') {
        scroll += 1
        touch()
        continue
      }
      if (key.name === 'down') {
        scroll = Math.max(0, scroll - 1)
        touch()
        continue
      }
      if (key.name === 'pageup') {
        scroll += Math.max(1, (stdout.rows || 24) - 4)
        touch()
        continue
      }
      if (key.name === 'pagedown') {
        scroll = Math.max(0, scroll - Math.max(1, (stdout.rows || 24) - 4))
        touch()
        continue
      }
      if (key.name === 'text') {
        for (const ch of key.chars) {
          const units = [...ch]
          chars.splice(caret, 0, ...units)
          caret += units.length
        }
        touch()
      }
    }
  }

  const onResize = (): void => {
    touch()
  }

  stdout.write(term.altOn + term.clearDisplay)
  projector.pushNotice(
    [`agent-harness TUI · 会话 ${agent.id.slice(0, 8)} · 目录 ${process.cwd()}`, '/help 查看按键与命令；输入问题后回车即可。'].join(
      '\n',
    ),
  )
  timer = setInterval(() => {
    pollEvents()
    if (dirty || busy) draw()
  }, 60)
  // 动画只推进相位并标脏，由 60ms 循环实际重绘，输入延迟不变。
  animTimer = setInterval(() => {
    animTick += 1
    if (burstAtTick !== null && animTick - burstAtTick >= BURST_TICKS) burstAtTick = null
    dirty = true
  }, 100)
  process.on('SIGWINCH', onResize)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.on('data', onData)
  draw()

  return await exitPromise
}
