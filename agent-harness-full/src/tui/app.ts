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
  type Segment,
} from './ansi.ts'
import { renderAnswerBox } from './answer-box.ts'
import { BRAND, type WelcomeInfo } from './welcome.ts'
import {
  BURST_TICKS,
  renderCardScript,
  renderCompactWelcome,
  renderDynamicWelcome,
} from './animation.ts'
import { renderComposer, renderComposerInitial, renderComposerScript } from './composer.ts'
import {
  ARCADE_MIN_HEIGHT,
  ARCADE_MIN_WIDTH,
  COCKPIT_MIN_HEIGHT,
  COCKPIT_MIN_WIDTH,
  renderArcadeSplash,
  renderCockpitWelcome,
} from './hero.ts'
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
  /**
   * 是否显示启动街机厅。默认关闭，方便单测直接进入分层工作区；
   * 真实入口 src/tui/main.ts 会打开它。
   */
  readonly splash?: boolean
}

/** 顶部欢迎卡形态：指挥舱 / CLI 同款完整卡 / 6 行紧凑卡。 */
type CardMode = 'hero' | 'full' | 'compact'

/** 启动页结果：跳过 / 已进入 / 用户取消。 */
type SplashResult = 'skipped' | 'started' | 'aborted'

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
        // 应用光标模式下方向键走 SS3：OA/B/C/D = 上/下/右/左。
        const map: Record<string, Exclude<Key['name'], 'text'>> = { A: 'up', B: 'down', C: 'right', D: 'left' }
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

/** 回答页脚：耗时与 token，全部来自事件投影，不另记一份账。 */
function answerMeta(entry: Extract<TuiEntry, { kind: 'answer' }>): string {
  const parts: string[] = []
  if (entry.elapsedMs !== undefined) parts.push(formatMs(entry.elapsedMs))
  if (entry.usage !== undefined) parts.push(`↑${entry.usage.inputTokens} ↓${entry.usage.outputTokens} tok`)
  return parts.join(' · ')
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
      for (const line of renderAnswerBox(entry.text, width, 'agent', answerMeta(entry))) rows.push(paint(line))
      if (entry.sources !== undefined && entry.sources.length > 0) {
        rows.push(paint([seg('  来源 ', theme.meta)]))
        for (const url of entry.sources) {
          rows.push(paint(clipSegments([seg('  · ', theme.meta), seg(url, theme.link)], width)))
        }
      }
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

/** 跑一次全屏 TUI，直到退出。 */
export async function runTui(config: TuiConfig): Promise<number> {
  const { stdin, stdout } = config
  if (stdin.isTTY !== true) throw new Error('TUI 需要真实终端；离线跑通请用 `npm run chat`。')

  let resolveExit: (code: number) => void = () => {}
  const exitPromise = new Promise<number>(resolve => {
    resolveExit = resolve
  })
  let timer: ReturnType<typeof setInterval> | null = null

  // 追加式布局：工具执行中只在底部行显示，完成后追加一行摘要，绝不改写已写出的行。
  const projector = new TranscriptProjector({ showToolActivity: true })
  let agent = config.agent
  let cursor = agent.session.seq

  const chars: string[] = []
  let caret = 0
  const queue: string[] = []
  let busy = false
  let note = '就绪'
  let dirty = true
  let exiting = false
  let controller: AbortController | null = null
  /** 已经追加到 stdout 的投影条目数；分层模式下问答只写一次。 */
  let appendedCount = 0
  /** 顶栏动画：独立 100ms tick，burst 由用户提交触发。 */
  let animTick = 0
  let burstAtTick: number | null = null
  let animTimer: ReturnType<typeof setInterval> | null = null
  /** 顶部卡片形态；真实入口从指挥舱开始，单测默认紧凑卡。 */
  let cardMode: CardMode = chooseCardMode()
  /** 底部 3 行输入框是否已经画在屏幕上；重新切屏/清屏后为 false。 */
  let composerDrawn = false
  /** 整个会话累计 token，用于输入框顶栏。 */
  let usage = { inputTokens: 0, outputTokens: 0 }
  /** 输入历史：↑/↓ 翻阅，命令也记录，上限 100 条。 */
  const history: string[] = []
  const HISTORY_LIMIT = 100
  let historyIndex = -1
  let draft = ''
  /** 本轮思考流：只显示在底部行，不进会话事件。 */
  let thinkingText = ''
  let thinkingStartedAt = 0
  /** 回答流式增量：底栏实时预览，定稿后清空。 */
  let streamingText = ''
  const decoder = new TextDecoder()

  /** 把 assistant/message 上报的 usage 累加进顶栏。 */
  function addUsage(events: readonly SessionEvent[]): void {
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      const used = event.data.usage
      if (used === undefined) continue
      usage = {
        inputTokens: usage.inputTokens + used.inputTokens,
        outputTokens: usage.outputTokens + used.outputTokens,
      }
    }
  }
  addUsage(agent.session.events())

  const inputText = (): string => chars.join('')
  const setInput = (value: string): void => {
    chars.length = 0
    chars.push(...[...value])
    caret = chars.length
    touch()
  }
  const touch = (): void => {
    dirty = true
  }

  /** 清空输入、记录历史并分派一行提交。 */
  const submit = (raw: string, record: boolean): void => {
    const input = raw.trim()
    chars.length = 0
    caret = 0
    historyIndex = -1
    draft = ''
    if (input.length === 0) return
    if (record) {
      if (history[history.length - 1] !== input) history.push(input)
      if (history.length > HISTORY_LIMIT) history.shift()
    }
    // 第一次真实输入就收起启动大卡；命令也进入紧凑工作区，避免长 help 把大卡挤滚动。
    collapseCard()
    if (input.startsWith('/')) {
      pushNotice(`❯ ${input}`)
      runCommand(input)
      return
    }
    queue.push(input)
    void pump()
  }

  /** 欢迎卡要展示的运行信息。 */
  const makeStatusInfo = (): WelcomeInfo => {
    const cwd = process.cwd()
    const home = (process.env['HOME'] ?? '').replace(/\/+$/, '')
    return {
      preset: agent.config.preset ?? config.presets.registry.defaultId,
      model: `${agent.config.provider}/${agent.config.model}`,
      tools: agent.registry.listTools().length,
      themeName: currentTheme(),
      // 长路径先缩成 ~，再交给卡片裁剪，信息区更容易读。
      cwd: home.length > 0 && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd,
      session: agent.id.slice(0, 8),
      hints: '↵ 提问 · ↑↓ 历史 · 滚轮/Shift-PgUp 回看 · /help 命令 · Ctrl+C 退出',
    }
  }

  /** 宽高够大才用指挥舱；否则退回 CLI 同款完整卡或紧凑卡。 */
  function chooseCardMode(): CardMode {
    if (config.splash !== true) return 'compact'
    const width = Math.max(20, stdout.columns || 80)
    const rows = Math.max(1, stdout.rows || 24)
    if (width >= COCKPIT_MIN_WIDTH && rows >= COCKPIT_MIN_HEIGHT) return 'hero'
    if (width >= 56 && rows >= 22) return 'full'
    return 'compact'
  }

  /** 按当前形态生成整张卡片；动画 tick 由调用方的 100ms 循环推进。 */
  function cardRows(mode: CardMode): Segment[][] {
    const width = Math.max(20, stdout.columns || 80)
    const info = makeStatusInfo()
    if (mode === 'hero') return renderCockpitWelcome(width, info, animTick, burstAtTick)
    if (mode === 'full') return renderDynamicWelcome(width, info, animTick, burstAtTick)
    return renderCompactWelcome(width, info, animTick, burstAtTick)
  }

  /** 第一次提交时把大卡折成 6 行紧凑卡，给对话区和终端回滚让出空间。 */
  function collapseCard(): void {
    if (cardMode === 'compact') return
    cardMode = 'compact'
    const width = Math.max(20, stdout.columns || 80)
    stdout.write(term.clearDisplay + term.home)
    stdout.write(
      `${renderCompactWelcome(width, makeStatusInfo(), animTick, burstAtTick).map(line => paint(line)).join('\r\n')}\r\n\r\n`,
    )
    // 折叠后重放已有提示，避免之前的命令输出随清屏一起消失。
    composerDrawn = false
    const entries = projector.entries()
    const lines = entryLines(entries, width, Date.now())
    if (lines.length > 0) stdout.write(`${lines.join('\r\n')}\r\n`)
    appendedCount = entries.length
    drawLive(true)
  }

  /** 清掉 3 行输入框，把光标留在输入框顶部，供追加内容使用。 */
  function clearComposer(): void {
    stdout.write('\x1b[1A\r\x1b[2K\x1b[1B\r\x1b[2K\x1b[1B\r\x1b[2K\x1b[2A\r')
    composerDrawn = false
  }

  /** 把新增的投影条目追加到 stdout 一次，交给终端回滚保存历史。 */
  const appendNewEntries = (): void => {
    const entries = projector.entries()
    if (appendedCount >= entries.length) return
    const fresh = entries.slice(appendedCount)
    appendedCount = entries.length
    const width = Math.max(20, stdout.columns || 80)
    const lines = entryLines(fresh, width, Date.now())
    if (lines.length === 0) return
    // 先清掉输入框，从它的顶行开始写历史；写完再把输入框放到新位置。
    if (composerDrawn) clearComposer()
    stdout.write(`${lines.join('\r\n')}\r\n`)
    drawLive(true)
  }

  /** 消费新增事件；事件日志才是屏幕内容的唯一来源。 */
  const pollEvents = (): void => {
    const events: readonly SessionEvent[] = agent.session.snapshotEvents(cursor)
    if (events.length === 0) return
    cursor = agent.session.seq
    addUsage(events)
    projector.apply(events)
    appendNewEntries()
    touch()
  }

  /** 顶部卡片：100ms ticker 推进，原地重绘整张卡片（只改当前屏幕，不写换行）。 */
  const drawStatus = (): void => {
    stdout.write(renderCardScript(cardRows(cardMode), paint))
  }

  /** 底部 3 行输入框：初始绘制或原地重绘，光标始终回到输入行。 */
  function drawLive(initial = !composerDrawn): void {
    const width = Math.max(20, stdout.columns || 80)
    const frame = renderComposer(width, {
      input: inputText(),
      caret,
      preset: agent.config.preset ?? config.presets.registry.defaultId,
      model: agent.config.model,
      busy,
      note,
      tool: projector.currentTool(),
      thinkingText,
      thinkingStartedAt,
      streamingText,
      queueLength: queue.length,
      usage,
      frame: animTick,
    })
    stdout.write(initial ? renderComposerInitial(frame, paint) : renderComposerScript(frame, paint))
    composerDrawn = true
    dirty = false
  }

  const pushNotice = (text: string): void => {
    projector.pushNotice(text)
    appendNewEntries()
    touch()
  }

  /** 依次执行队列里的提问；一轮结束才起下一轮，避免两个 turn 在日志里交叠。 */
  const pump = async (): Promise<void> => {
    if (busy || exiting || queue.length === 0) return
    const input = queue.shift() ?? ''
    busy = true
    thinkingText = ''
    streamingText = ''
    thinkingStartedAt = 0
    // 直接提交与排队提交都经过这里：触发一次发送反馈。
    burstAtTick = animTick
    controller = new AbortController()
    touch()
    try {
      const result = await runTurn(agent, input, config.makeClient(input), {
        signal: controller.signal,
        parallelTools: true,
        // 正文增量只进底栏实时预览；正式回答仍走 assistant/message 追加进回滚，避免重复写入。
        onDelta: text => {
          streamingText += text
          touch()
        },
        onReasoning: text => {
          if (thinkingStartedAt === 0) thinkingStartedAt = Date.now()
          thinkingText = `${thinkingText}${text}`.slice(-400)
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
      thinkingText = ''
      streamingText = ''
      thinkingStartedAt = 0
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
        usage = { inputTokens: 0, outputTokens: 0 }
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
    pushNotice(`已切到主题 ${found}；想在启动时固定就用 \`npm start -- --theme ${found}\`。`)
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
          '滚轮 / Shift-PgUp 用终端原生回滚看历史；Ctrl+L 不再清屏。',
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
      usage = { inputTokens: 0, outputTokens: 0 }
      projector.clear()
      appendedCount = 0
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
    // 清掉 3 行输入框，再留一个换行让 shell 提示符另起一行。
    if (composerDrawn) {
      clearComposer()
      stdout.write('\x1b[2B')
    }
    stdout.write(term.showCursor + '\x1b[0m\r\n')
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
      // 分层模式交给终端回滚，Ctrl+L 不再清屏。
      if (key.name === 'ctrl-l') continue
      if (key.name === 'escape') {
        if (busy) {
          controller?.abort()
          pushNotice('已请求取消本轮，会话保留')
        } else if (inputText().length > 0) {
          chars.length = 0
          caret = 0
          historyIndex = -1
          touch()
        }
        continue
      }
      if (key.name === 'enter') {
        submit(inputText(), true)
        continue
      }
      if (key.name === 'backspace') {
        if (caret > 0) {
          chars.splice(caret - 1, 1)
          caret -= 1
          historyIndex = -1
          touch()
        }
        continue
      }
      if (key.name === 'delete') {
        chars.splice(caret, 1)
        historyIndex = -1
        touch()
        continue
      }
      if (key.name === 'ctrl-u') {
        chars.length = 0
        caret = 0
        historyIndex = -1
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
        if (history.length === 0) continue
        if (historyIndex === -1) draft = inputText()
        historyIndex = historyIndex === -1 ? history.length - 1 : Math.max(0, historyIndex - 1)
        setInput(history[historyIndex] ?? '')
        continue
      }
      if (key.name === 'down') {
        if (historyIndex === -1) continue
        if (historyIndex < history.length - 1) {
          historyIndex += 1
          setInput(history[historyIndex] ?? '')
        } else {
          historyIndex = -1
          setInput(draft)
        }
        continue
      }
      // 回滚页交给终端原生回滚（滚轮 / Shift-PgUp）。
      if (key.name === 'pageup' || key.name === 'pagedown') continue
      if (key.name === 'text') {
        for (const ch of key.chars) {
          const units = [...ch]
          chars.splice(caret, 0, ...units)
          caret += units.length
        }
        historyIndex = -1
        touch()
      }
    }
  }

  /** 备用屏里的街机启动页；回车/ESC 进入工作区，Ctrl+C 直接退出。 */
  async function showSplash(info: WelcomeInfo): Promise<SplashResult> {
    if (config.splash !== true || stdout.isTTY !== true) return 'skipped'
    const columns = stdout.columns ?? 0
    const rows = stdout.rows ?? 0
    if (columns < ARCADE_MIN_WIDTH || rows < ARCADE_MIN_HEIGHT) return 'skipped'

    let splashTick = 0
    let splashBurst: number | null = 0
    let splashTimer: ReturnType<typeof setInterval> | null = null
    let done = false
    let resolveSplash: (result: SplashResult) => void = () => {}
    const splashPromise = new Promise<SplashResult>(resolve => {
      resolveSplash = resolve
    })

    const finish = (result: SplashResult): void => {
      if (done) return
      done = true
      if (splashTimer !== null) clearInterval(splashTimer)
      process.off('SIGWINCH', onSplashResize)
      stdin.off('data', onSplashData)
      // 离开备用屏后清掉工作区，让下方的指挥舱从干净画布开始。
      stdout.write(`${term.showCursor}${term.altOff}${term.clearDisplay}${term.home}`)
      resolveSplash(result)
    }

    const drawSplash = (): void => {
      const width = stdout.columns ?? 0
      const height = stdout.rows ?? 0
      if (width < ARCADE_MIN_WIDTH || height < ARCADE_MIN_HEIGHT) {
        // 运行中把窗口拖小了：不再硬画，直接进工作区。
        finish('started')
        return
      }
      const lines = renderArcadeSplash(width, height, info, splashTick, splashBurst)
      // 绝对定位逐行重画：整行正好等于终端宽度时，\r\n 可能触发自动换行，
      // 在 pty 里表现为每行之间多一个空行。用 move 定位就完全绕开这个问题。
      let frame = term.home
      for (let row = 0; row < lines.length; row += 1) {
        frame += `${term.move(row, 0)}${paint(lines[row] ?? [])}\x1b[K`
      }
      stdout.write(frame)
    }

    function onSplashResize(): void {
      drawSplash()
    }

    function onSplashData(chunk: string | Buffer): void {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      for (const key of parseKeys(text)) {
        if (key.name === 'ctrl-c') {
          finish('aborted')
          return
        }
        if (key.name === 'enter' || key.name === 'escape') {
          finish('started')
          return
        }
      }
    }

    stdin.setRawMode(true)
    stdin.resume()
    stdout.write(`${term.altOn}${term.clearDisplay}${term.home}${term.hideCursor}`)
    drawSplash()
    // 首帧就可能因为窗口太小而 finish；不要再挂一个永远关不掉的 timer。
    if (done) return await splashPromise
    splashTimer = setInterval(() => {
      if (done) return
      splashTick += 1
      if (splashBurst !== null && splashTick - splashBurst >= BURST_TICKS) splashBurst = null
      if (splashBurst === null && splashTick % 24 === 0) splashBurst = splashTick
      drawSplash()
    }, 90)
    process.on('SIGWINCH', onSplashResize)
    stdin.on('data', onSplashData)
    return await splashPromise
  }

  const onResize = (): void => {
    touch()
  }

  // 启动态：先在全屏街机厅里等回车，再落到工作区指挥舱。
  const splashResult = await showSplash(makeStatusInfo())
  if (splashResult === 'aborted') {
    stdin.setRawMode(false)
    stdin.pause()
    return 0
  }
  // 首帧与后续重绘都锚定第 1 行，避免启动日志后的首帧留下错位残片。
  if (splashResult === 'skipped') stdout.write(term.home)
  stdout.write(`${cardRows(cardMode).map(line => paint(line)).join('\r\n')}\r\n\r\n`)
  // 先把输入框放到卡片下方；启动提示会像普通历史一样把输入框往下推。
  drawLive(true)
  // 紧凑卡的空间小，保留原来那条会话提示；大卡已经把 session/目录放进信息区。
  if (cardMode === 'compact') {
    pushNotice(
      [`${BRAND} TUI · 会话 ${agent.id.slice(0, 8)} · 目录 ${process.cwd()}`, '滚轮 / Shift-PgUp 回看历史；/help 查看命令。'].join(
        '\n',
      ),
    )
  }
  timer = setInterval(() => {
    pollEvents()
    if (dirty || busy) drawLive()
  }, 60)
  // 顶栏动画独立推进；底部输入行由 60ms 循环重绘。
  animTimer = setInterval(() => {
    animTick += 1
    if (burstAtTick !== null && animTick - burstAtTick >= BURST_TICKS) burstAtTick = null
    drawStatus()
  }, 100)
  process.on('SIGWINCH', onResize)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.on('data', onData)
  drawLive()

  return await exitPromise
}
