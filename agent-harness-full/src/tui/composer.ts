/**
 * 底部输入框（composer）：3 行薄荷指挥台。
 *
 * 顶栏：品牌 + preset + 模型 + 状态/用量
 * 中行：提示符 + 输入文本/占位符，光标过长时横向滚动
 * 底栏：按键提示（思考中换成思考流摘要）+ 待处理队列
 *
 * 只做纯渲染；光标定位与清屏由 app.ts 负责。
 */

import {
  clipSegments,
  padSegments,
  seg,
  segmentWidth,
  textWidth,
  theme,
  type Segment,
} from './ansi.ts'
import { renderThinkingLine } from './thinking.ts'
import { BRAND } from './welcome.ts'

/** 输入框固定 3 行。 */
export const COMPOSER_ROWS = 3

/** 输入框顶栏的 token 用量。 */
export interface ComposerUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 渲染一帧输入框所需的状态。 */
export interface ComposerState {
  /** 当前输入文本。 */
  readonly input: string
  /** 光标在输入文本中的码点下标。 */
  readonly caret: number
  readonly preset: string
  readonly model: string
  readonly busy: boolean
  /** 空闲时的状态说明，通常是“就绪”或错误信息。 */
  readonly note: string
  /** 当前正在执行的工具名。 */
  readonly tool: string | null
  /** 模型思考流（最近 400 字）。 */
  readonly thinkingText: string
  readonly thinkingStartedAt: number
  /** 回答的流式增量；本轮定稿前在底栏实时预览，定稿后清空。 */
  readonly streamingText?: string
  readonly queueLength: number
  readonly usage: ComposerUsage
  /** 动画帧，用于思考旋转指示。 */
  readonly frame: number
}

/** 一帧输入框的三行内容与光标列。 */
export interface ComposerFrame {
  readonly top: Segment[]
  readonly input: Segment[]
  readonly bottom: Segment[]
  /** 相对输入行行首的 0 基列。 */
  readonly caretColumn: number
}

/** 按显示宽度截断字符串，超出时加省略号。 */
function shorten(text: string, max: number): string {
  if (max <= 0) return ''
  if (textWidth(text) <= max) return text
  let out = ''
  for (const ch of text) {
    if (textWidth(out + ch) > max - 1) break
    out += ch
  }
  return `${out}…`
}

/**
 * 画一条带左右标签的边框。
 * 总宽度严格等于 width；标签过长时优先保左边，再裁右边。
 */
function ruleLine(
  left: readonly Segment[],
  right: readonly Segment[],
  width: number,
  leftCorner: string,
  rightCorner: string,
): Segment[] {
  const inner = Math.max(2, width - 2)
  const budget = Math.max(0, inner - 2)
  let l = [...left]
  let r = [...right]
  let lw = segmentWidth(l)
  let rw = segmentWidth(r)
  if (lw + rw > budget) {
    const maxLeft = Math.max(0, budget - rw)
    if (lw > maxLeft) {
      l = clipSegments(l, maxLeft)
      lw = segmentWidth(l)
    }
    rw = segmentWidth(r)
    if (lw + rw > budget) {
      r = clipSegments(r, Math.max(0, budget - lw))
      rw = segmentWidth(r)
    }
  }
  const fill = Math.max(0, budget - lw - rw)
  return [
    seg(`${leftCorner}─`, theme.brandSoft),
    ...l,
    seg('─'.repeat(fill), theme.brandSoft),
    ...r,
    seg(`─${rightCorner}`, theme.brandSoft),
  ]
}

/** 输入行：提示符、占位符与横向滚动的输入窗口。 */
function inputLine(width: number, state: ComposerState): { line: Segment[]; caretColumn: number } {
  const inner = Math.max(2, width - 2)
  const maxText = Math.max(0, inner - 4)
  const chars = [...state.input]
  const caret = Math.min(Math.max(0, state.caret), chars.length)

  // 光标在长文本中间时，以光标为右边界从左侧裁掉一部分，保证正在输入的位置可见。
  let start = 0
  if (textWidth(state.input) > maxText) {
    while (start < caret && textWidth(chars.slice(start, caret).join('')) > Math.max(0, maxText - 2)) {
      start += 1
    }
  }
  const prefix = start > 0 ? '…' : ''
  const shown = `${prefix}${chars.slice(start).join('')}`
  const body: Segment[] = state.input.length === 0
    ? [seg('❯ ', theme.brand), seg(shorten('输入问题，或 /help 查看命令', maxText), theme.meta)]
    : [seg('❯ ', theme.brand), ...clipSegments([seg(shown, theme.user)], maxText)]
  const content: Segment[] = [seg(' ', ''), ...body]
  const line = [seg('│', theme.brandSoft), ...padSegments(content, inner), seg('│', theme.brandSoft)]
  const caretColumn = Math.min(
    Math.max(0, inner - 1),
    (state.input.length === 0 ? 4 : 4 + (start > 0 ? 1 : 0) + textWidth(chars.slice(start, caret).join(''))),
  )
  return { line, caretColumn }
}

/**
 * 渲染一帧 3 行输入框。
 * @param width - 终端宽度。
 * @param state - 输入、光标与运行状态。
 */
export function renderComposer(width: number, state: ComposerState): ComposerFrame {
  const w = Math.max(12, Math.floor(width))

  const usage = state.usage.inputTokens + state.usage.outputTokens > 0
    ? `  ↑${state.usage.inputTokens} ↓${state.usage.outputTokens}`
    : ''
  const errored = state.note.startsWith('错误')
  const toolBusy = state.busy && state.tool !== null
  const status = state.busy
    ? `${toolBusy ? '▶' : '◐'} ${shorten(toolBusy ? `调用 ${state.tool}` : '思考中', 22)}${usage}`
    : `${errored ? '✕' : '●'} ${shorten(state.note, 22)}${usage}`
  const statusStyle = state.busy
    ? toolBusy
      ? theme.toolRun
      : theme.thinking
    : errored
      ? theme.error
      : theme.success

  let left: Segment[]
  if (w >= 78) {
    left = [seg(' ', ''), seg(BRAND, theme.brand), seg(`  ·  ${state.preset}  ·  ${state.model}`, theme.meta), seg(' ', '')]
  } else if (w >= 56) {
    left = [seg(' ', ''), seg(BRAND, theme.brand), seg(`  ·  ${state.preset}`, theme.meta), seg(' ', '')]
  } else {
    left = [seg(' ', ''), seg(BRAND, theme.brand), seg(' ', '')]
  }
  const top = ruleLine(left, [seg(' ', ''), seg(status, statusStyle), seg(' ', '')], w, '╭', '╮')

  const inputFrame = inputLine(w, state)
  const input = inputFrame.line
  const caretColumn = inputFrame.caretColumn

  const streaming = (state.streamingText ?? '').replace(/\s+/g, ' ')
  let bottomLeft: Segment[]
  if (state.busy && streaming.length > 0) {
    // 回答流式预览：只显示最近一段，回答定稿后清空、正式回答进回滚。
    const tail = streaming.length > 48 ? streaming.slice(-48) : streaming
    bottomLeft = [
      seg(' ', ''),
      seg('▍ ', theme.accent),
      ...clipSegments([seg(tail, theme.quote)], Math.max(8, w - 20)),
      seg(' ', ''),
    ]
  } else if (state.busy && state.thinkingText.length > 0) {
    bottomLeft = [...renderThinkingLine(
      { text: state.thinkingText, startedAt: state.thinkingStartedAt, tools: 0, active: true },
      state.frame,
      Math.max(8, w - 20),
    ), seg(' ', '')]
  } else if (state.busy) {
    bottomLeft = [seg(' ', ''), seg(toolBusy ? `▶ 调用中 ${state.tool ?? '工具'}` : '◐ 思考中', statusStyle), seg(' ', '')]
  } else {
    const hints = w >= 70
      ? '↵ 发送   ↑↓ 历史   /help 命令   ^C 退出'
      : w >= 48
        ? '↵ 发送   /help   ^C 退出'
        : '↵ 发送 · /help'
    bottomLeft = [seg(' ', ''), seg(hints, theme.meta), seg(' ', '')]
  }
  const queue = `${state.queueLength} 待处理`
  const bottomRight = w >= 60
    ? [seg(' ', ''), seg(queue, state.queueLength > 0 ? theme.thinking : theme.meta), seg(' ', '')]
    : []
  const bottom = ruleLine(bottomLeft, bottomRight, w, '╰', '╯')

  return { top, input, bottom, caretColumn }
}

/** 在当前位置画出一整只输入框，结束时光标落在输入行行首。 */
export function renderComposerInitial(
  frame: ComposerFrame,
  emit: (segments: readonly Segment[]) => string,
): string {
  let out = `\r\x1b[2K${emit(frame.top)}`
  out += `\x1b[1B\r\x1b[2K${emit(frame.input)}`
  out += `\x1b[1B\r\x1b[2K${emit(frame.bottom)}`
  out += '\x1b[1A\r'
  if (frame.caretColumn > 0) out += `\x1b[${frame.caretColumn}C`
  return out
}

/** 光标已在输入行时，原地重画整只输入框并回到输入位置。 */
export function renderComposerScript(
  frame: ComposerFrame,
  emit: (segments: readonly Segment[]) => string,
): string {
  let out = `\x1b7\x1b[1A\r\x1b[2K${emit(frame.top)}`
  out += `\x1b[1B\r\x1b[2K${emit(frame.input)}`
  out += `\x1b[1B\r\x1b[2K${emit(frame.bottom)}`
  out += '\x1b8\r'
  if (frame.caretColumn > 0) out += `\x1b[${frame.caretColumn}C`
  return out
}
