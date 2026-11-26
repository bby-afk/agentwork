/**
 * 启动欢迎卡里的像素闯关动画：纯渲染，不持有计时器也不做 I/O。
 *
 * 相位由调用方以整数 tick 传入，因此同样的 (width, tick, burstTick) 永远产出
 * 同样的行，方便单测。所有样式取自 ansi.ts 的语义主题键，布局宽度只由
 * textWidth / segmentWidth 决定，切换主题不改布局，mono 也不产生颜色码。
 */

import { clipSegments, padSegments, seg, textWidth, theme, type Segment } from './ansi.ts'
import { renderWelcome, type WelcomeInfo } from './welcome.ts'

/** 场景行数，刻意等于 WELCOME_LOGO 的行数：替换字标不改变欢迎卡高度。 */
export const SCENE_ROWS = 6
/** 一轮闯关的 tick 数；前端以 100ms/tick 驱动时一轮 2.4s。 */
export const SCENE_PERIOD = 24
/** 发送反馈持续的 tick 数。 */
export const BURST_TICKS = 5

const RUN_A: readonly string[] = [' ▄▀', '███', '▀ ▀']
const RUN_B: readonly string[] = [' ▄▀', '███', ' ▀▀']
const JUMP: readonly string[] = [' ▄▄ ', '████', '▀  ▀']

interface Cell {
  readonly text: string
  readonly style: string
  readonly width: number
}

function makeGrid(width: number): Cell[][] {
  return Array.from({ length: SCENE_ROWS }, () =>
    Array.from({ length: width }, () => ({ text: ' ', style: '', width: 1 })),
  )
}

/** 在网格上放一段文本；被覆盖的格子置零宽，保证整行宽度不变。 */
function put(grid: Cell[][], width: number, row: number, col: number, text: string, style: string): void {
  if (row < 0 || row >= SCENE_ROWS) return
  const w = textWidth(text)
  if (col < 0 || col + w > width) return
  for (let c = col; c < col + w; c += 1) grid[row]![c] = { text: '', style: '', width: 0 }
  grid[row]![col] = { text, style, width: w }
}

function putRun(grid: Cell[][], width: number, row: number, col: number, length: number, ch: string, style: string): void {
  for (let i = 0; i < length; i += 1) put(grid, width, row, col + i, ch, style)
}

/** 把网格的一行合并成相邻同样式段。 */
function rowSegments(cells: readonly Cell[]): Segment[] {
  const out: Segment[] = []
  let buffer = ''
  let style = ''
  for (const cell of cells) {
    if (cell.width === 0) continue
    if (cell.style !== style) {
      if (buffer.length > 0) out.push(seg(buffer, style))
      buffer = ''
      style = cell.style
    }
    buffer += cell.text
  }
  if (buffer.length > 0) out.push(seg(buffer, style))
  return out
}

/** 当前关卡：每完成一个周期进一关。 */
export function sceneLevel(tick: number): number {
  return Math.floor(Math.max(0, tick) / SCENE_PERIOD) + 1
}

/** burst 内的相位（0..BURST_TICKS-1），未激活返回 -1。 */
export function burstProgress(tick: number, burstTick: number | null): number {
  if (burstTick === null) return -1
  const progress = tick - burstTick
  return progress >= 0 && progress < BURST_TICKS ? progress : -1
}

/** 6 行场景，每行恰好 width 显示列。 */
export function renderScene(width: number, tick: number, burstTick: number | null = null): Segment[][] {
  const w = Math.max(1, Math.floor(width))
  const grid = makeGrid(w)
  const phase = ((tick % SCENE_PERIOD) + SCENE_PERIOD) % SCENE_PERIOD
  const level = sceneLevel(tick)
  const bursting = burstProgress(tick, burstTick) >= 0

  // 星空。
  for (let i = 0; i < 4; i += 1) put(grid, w, 0, (tick + i * 7) % w, '·', theme.meta)

  // 关卡标签；中文按显示宽度占位，超宽时从左截断。
  let label = `关卡 ${level} ★${level * 3}`
  if (bursting) label += ' CLEAR!'
  while (textWidth(label) > w) label = label.slice(1)
  put(grid, w, 0, w - textWidth(label), label, bursting ? theme.success : theme.accent)

  // 浮空平台与地面。
  const drift = (tick * 2) % (w + 6)
  putRun(grid, w, 1, w - drift, 6, '▀', theme.border)
  putRun(grid, w, 3, (w - Math.floor(drift / 2)) % w, 8, '▀', theme.border)
  putRun(grid, w, 5, 0, w, '▀', theme.border)
  for (let i = 0; i < 3; i += 1) {
    const spike = (w - ((tick * 2 + i * 9) % (w + 9))) | 0
    if (spike >= 0 && spike < w) put(grid, w, 5, spike, '▲', theme.toolRun)
  }

  // 小人：8–18 tick 之间按正弦弧线跃起，burst 期间固定在空中姿态。
  const x = Math.floor(tick * 0.5) % Math.max(1, w - 4)
  const airborne = phase >= 8 && phase < 18
  const y = bursting ? 2 : airborne ? 4 - Math.round(3 * Math.sin(((phase - 8) / 10) * Math.PI)) : 4
  const sprite = bursting || airborne ? JUMP : Math.floor(tick / 2) % 2 === 0 ? RUN_A : RUN_B
  for (let r = 0; r < sprite.length; r += 1) {
    const line = sprite[r] ?? ''
    for (let c = 0; c < line.length; c += 1) {
      put(grid, w, y + r, x + c, line[c] ?? '', theme.accent)
    }
  }

  // 发送反馈：火花、地面高亮。
  if (bursting) {
    for (const [dx, dy] of [[-2, -1], [3, -1], [-1, -2], [4, -2], [0, -3]] as const) {
      put(grid, w, y + dy, x + dx, '✦', theme.success)
    }
    putRun(grid, w, 5, Math.max(0, x - 3), 7, '▀', theme.success)
  }

  return grid.map(rowSegments)
}

/** 压缩模式用的单行标题。 */
export function renderSceneTitle(width: number, tick: number, level: number): Segment[] {
  const walker = tick % 2 === 0 ? '▶' : '▶▶'
  const text = `◆ agent-harness  关卡 ${level} ${walker}`
  return padSegments(clipSegments([seg(text, theme.accent)], Math.floor(width)), Math.floor(width))
}

/** 用场景替换字标，生成一张仍是 16 行的动态欢迎卡。 */
export function renderDynamicWelcome(
  width: number,
  info: WelcomeInfo,
  tick: number,
  burstTick: number | null,
): Segment[][] {
  return renderWelcome(width, info, renderScene(Math.max(0, width - 4), tick, burstTick))
}

/**
 * CLI 用来只重绘卡片内场景的转义脚本：DECRC 回到提示符锚点，上移 offset 行，
 * 逐行清行重画，再 DECRC 回锚点。不触碰 readline 正在编辑的输入行。
 */
export function renderSceneRepaintScript(
  width: number,
  tick: number,
  burstTick: number | null,
  offsetFromPrompt: number,
  emit: (segments: readonly Segment[]) => string,
): string {
  const rows = renderScene(width, tick, burstTick)
  let out = '\x1b8'
  out += `\x1b[${Math.max(1, Math.floor(offsetFromPrompt))}A`
  for (let i = 0; i < rows.length; i += 1) {
    out += `\r\x1b[2K${emit(rows[i] ?? [])}`
    if (i < rows.length - 1) out += '\x1b[1B'
  }
  out += '\x1b8'
  return out
}
