/**
 * 启动欢迎卡里的小猫闯关动画：纯渲染，不持有计时器也不做 I/O。
 *
 * 相位由调用方以整数 tick 传入，因此同样的 (width, tick, burstTick) 永远产出
 * 同样的行，方便单测。障碍从右向左滚动，小猫在障碍逼近时起跳、越过再落地。
 * 所有样式取自 ansi.ts 的语义主题键，布局宽度只由 textWidth / segmentWidth
 * 决定，切换主题不改布局，mono 也不产生颜色码。
 */

import { clipSegments, padSegments, seg, textWidth, theme, type Segment } from './ansi.ts'
import { renderWelcome, type WelcomeInfo } from './welcome.ts'

/** 场景行数，刻意等于 WELCOME_LOGO 的行数：替换字标不改变欢迎卡高度。 */
export const SCENE_ROWS = 6
/** 一轮闯关的 tick 数；前端以 100ms/tick 驱动时一轮 2.4s。 */
export const SCENE_PERIOD = 24
/** 发送反馈持续的 tick 数。 */
export const BURST_TICKS = 5

/** 5 列 × 3 行的小猫：尖耳朵、脸与眼睛、腿；尾巴单独画在右侧。 */
const CAT_RUN_A: readonly string[] = ['█   █', '██●●█', ' █ █ ']
const CAT_RUN_B: readonly string[] = ['█   █', '██●●█', '  ██ ']
const CAT_JUMP: readonly string[] = ['█   █', '██●●█', '▀   ▀']

/** 小猫固定在左侧，障碍从右往左滚过来。 */
const CAT_X = 4
const OBSTACLE_SPACING = 13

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

/** 第 i 个障碍当前所在的列；从右向左移动，出界后从右侧重新出现。 */
function obstacleX(tick: number, index: number, width: number): number {
  const span = width + OBSTACLE_SPACING + 6
  return ((((index * OBSTACLE_SPACING - tick) % span) + span) % span) - 3
}

/** 6 行场景，每行恰好 width 显示列。 */
export function renderScene(width: number, tick: number, burstTick: number | null = null): Segment[][] {
  const w = Math.max(1, Math.floor(width))
  const grid = makeGrid(w)
  const level = sceneLevel(tick)
  const bursting = burstProgress(tick, burstTick) >= 0
  const catX = Math.min(CAT_X, Math.max(1, w - 10))

  // 稀疏星空与关卡标签；中文按显示宽度占位，超宽时从左截断。
  for (let i = 0; i < 3; i += 1) put(grid, w, 0, (tick + i * 11) % w, '·', theme.meta)
  let label = `关卡 ${level} ★${level * 3}`
  if (bursting) label += ' CLEAR!'
  while (textWidth(label) > w) label = label.slice(1)
  put(grid, w, 0, w - textWidth(label), label, bursting ? theme.success : theme.accent)

  // 地面与障碍。
  putRun(grid, w, 5, 0, w, '▀', theme.border)
  const obstacles: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const x = obstacleX(tick, i, w)
    obstacles.push(x)
    if (x >= 0 && x + 1 < w) put(grid, w, 5, x, '▄▄', theme.toolRun)
  }

  // 小猫只在障碍逼近时起跳：距离 6→0→-1 对应起跳、越过与落地。
  let nearest: number | null = null
  for (const x of obstacles) {
    const distance = x - catX
    if (distance >= -1 && distance <= 6 && (nearest === null || distance < nearest)) nearest = distance
  }
  let y = 2
  if (nearest !== null) {
    const progress = (6 - nearest) / 7
    y = 2 - Math.round(2 * Math.sin(Math.PI * progress))
  }
  if (bursting) y = 0
  const sprite = bursting || y < 2 ? CAT_JUMP : tick % 2 === 0 ? CAT_RUN_A : CAT_RUN_B
  for (let r = 0; r < sprite.length; r += 1) {
    const line = sprite[r] ?? ''
    for (let c = 0; c < line.length; c += 1) {
      put(grid, w, y + r, catX + c, line[c] ?? '', theme.accent)
    }
  }
  // 尾巴：跑动时下垂，跳起时上扬。
  put(grid, w, y + 2, catX + 5, bursting || y < 2 ? '▀' : '▄', theme.accent)

  // 发送反馈：火花与地面高亮。
  if (bursting) {
    for (const [dx, dy] of [[-2, 3], [6, 3], [-1, 4], [7, 4], [2, 1]] as const) {
      put(grid, w, y + dy, catX + dx, '✦', theme.success)
    }
    putRun(grid, w, 5, Math.max(0, catX - 3), 12, '▀', theme.success)
  }

  return grid.map(rowSegments)
}

/** 压缩模式用的单行标题。 */
export function renderSceneTitle(width: number, tick: number, level: number): Segment[] {
  const cat = tick % 2 === 0 ? '=^..^=' : '=-..-='
  const text = `◆ agent-harness  关卡 ${level} ${cat}`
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
