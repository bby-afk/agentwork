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

/** 场景行数。比字标多一行，但欢迎卡在有 scene 时省掉标语行，总高度仍是 16 行。 */
export const SCENE_ROWS = 7
/** 一轮闯关的 tick 数；前端以 100ms/tick 驱动时一轮 2.4s。 */
export const SCENE_PERIOD = 24
/** 发送反馈持续的 tick 数。 */
export const BURST_TICKS = 5

/**
 * 7 列 × 4 行的小猫，参照胖猫像素图：尖耳朵、眼睛与腮红、四条腿；
 * 右侧竖起的条纹尾巴单独画。
 * 脸行里的 `+` 是腮红，`●` 是眼睛，两种字形在无颜色的 mono 主题下也能分辨。
 */
const CAT_RUN_A: readonly string[] = [
  ' ▄▀   ▀▄ ',
  '█▓▓▓▓▓▓▓█',
  '█+● ▽ ●+█',
  '█▓▓▓▓▓▓▓█',
  ' █ █ █ █ ',
]
const CAT_RUN_B: readonly string[] = [
  ' ▄▀   ▀▄ ',
  '█▓▓▓▓▓▓▓█',
  '█+● ▽ ●+█',
  '█▓▓▓▓▓▓▓█',
  '█ █ █  █ ',
]
const CAT_JUMP: readonly string[] = [
  ' ▄▀   ▀▄ ',
  '█▓▓▓▓▓▓▓█',
  '█+● ▽ ●+█',
  '█▓▓▓▓▓▓▓█',
  ' ▀▀▀▀▀▀▀ ',
]

/** 小猫固定在左侧，障碍从右往左滚过来；尾巴占右侧一列。 */
const CAT_X = 3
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

/** 7 行场景，每行恰好 width 显示列。 */
export function renderScene(width: number, tick: number, burstTick: number | null = null): Segment[][] {
  const w = Math.max(1, Math.floor(width))
  const grid = makeGrid(w)
  const level = sceneLevel(tick)
  const bursting = burstProgress(tick, burstTick) >= 0
  const catX = Math.min(CAT_X, Math.max(1, w - 14))

  // 稀疏星空与关卡标签；中文按显示宽度占位，超宽时从左截断。
  for (let i = 0; i < 3; i += 1) put(grid, w, 0, (tick + i * 11) % w, '·', theme.meta)
  let label = `LV ${level} ★${level * 3}`
  if (bursting) label += ' CLEAR!'
  while (label.length > w) label = label.slice(1)
  // 逐格写入：标签全为单宽字符，和小人重叠时不会留下零宽格子破坏行宽。
  const labelStart = w - label.length
  for (let i = 0; i < label.length; i += 1) {
    put(grid, w, 0, labelStart + i, label[i] ?? '', bursting ? theme.success : theme.accent)
  }

  // 地面与障碍。
  putRun(grid, w, 6, 0, w, '▀', theme.border)
  const obstacles: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const x = obstacleX(tick, i, w)
    obstacles.push(x)
    if (x >= 0 && x + 1 < w) put(grid, w, 6, x, '▄▄', theme.toolRun)
  }

  // 小猫只在障碍逼近时起跳：距离 6→0→-1 对应起跳、越过与落地。
  let nearest: number | null = null
  for (const x of obstacles) {
    const distance = x - catX
    if (distance >= -1 && distance <= 6 && (nearest === null || distance < nearest)) nearest = distance
  }
  let y = 1
  if (nearest !== null) {
    const progress = (6 - nearest) / 7
    y = 1 - Math.round(Math.sin(Math.PI * progress))
  }
  if (bursting) y = 0
  const sprite = bursting || y < 1 ? CAT_JUMP : tick % 2 === 0 ? CAT_RUN_A : CAT_RUN_B
  for (let r = 0; r < sprite.length; r += 1) {
    const line = sprite[r] ?? ''
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c] ?? ''
      const style =
        ch === '●' ? theme.statusFg
        : ch === '+' || ch === '▽' ? theme.success
        : ch === '▓' ? theme.meta
        : theme.accent
      put(grid, w, y + r, catX + c, ch, style)
    }
  }
  // 尾巴：右侧竖起的条纹，跳起时尾尖向后甩。
  const tailCol = catX + 9
  put(grid, w, y + 1, tailCol, bursting || y < 1 ? '▀' : '▄', theme.accent)
  put(grid, w, y + 2, tailCol, '█', theme.accent)
  put(grid, w, y + 3, tailCol, '▀', theme.accent)

  // 发送反馈：火花与地面高亮。
  if (bursting) {
    for (const [dx, dy] of [[-2, 3], [10, 3], [-1, 4], [11, 4], [4, 1]] as const) {
      put(grid, w, y + dy, catX + dx, '✦', theme.success)
    }
    putRun(grid, w, 6, Math.max(0, catX - 3), 14, '▀', theme.success)
  }

  return grid.map(rowSegments)
}

/** 压缩模式用的单行标题。 */
export function renderSceneTitle(width: number, tick: number, level: number): Segment[] {
  const cat = tick % 2 === 0 ? '=^..^=' : '=-..-='
  const text = `◆ agent-harness  LV ${level} ${cat}`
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
