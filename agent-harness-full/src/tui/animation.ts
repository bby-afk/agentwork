/**
 * 启动欢迎卡里的小机器人闯关动画：纯渲染，不持有计时器也不做 I/O。
 *
 * 相位由调用方以整数 tick 传入，因此同样的 (width, tick, burstTick) 永远产出
 * 同样的行，方便单测。障碍从右向左滚动，机器人在障碍逼近时起跳、越过再落地。
 * 所有样式取自 ansi.ts 的语义主题键，布局宽度只由 textWidth / segmentWidth
 * 决定，切换主题不改布局，mono 也不产生颜色码。
 */

import { clipSegments, padSegments, seg, textWidth, theme, type Segment, type Theme } from './ansi.ts'
import { BRAND, renderWelcome, type WelcomeInfo } from './welcome.ts'

/** 场景行数。比字标多一行，但欢迎卡在有 scene 时省掉标语行，总高度仍是 16 行。 */
export const SCENE_ROWS = 7
/** 一轮闯关的 tick 数；前端以 100ms/tick 驱动时一轮 2.4s。 */
export const SCENE_PERIOD = 24
/** 发送反馈持续的 tick 数。 */
export const BURST_TICKS = 5

/**
 * 9 列 × 5 行的小机器人。头、身体、手臂与腿分开画：
 * `▄███▄` 圆头、`█o o█` 眼睛、`▀███▀` 身体，两侧 `▄/▀` 是手臂，
 * 底行 `█` 是腿。跑动两帧交替摆臂摆腿，跳起时收臂收腿。
 */
const ROBOT_RUN_A: readonly string[] = [
  '   ▀▄   ',
  '  ▄███▄  ',
  '▄ █o o█ ▀',
  '  ▀███▀  ',
  '  █   █  ',
]
const ROBOT_RUN_B: readonly string[] = [
  '   ▀▄   ',
  '  ▄███▄  ',
  '▀ █o o█ ▄',
  '  ▀███▀  ',
  '   █ █   ',
]
const ROBOT_JUMP: readonly string[] = [
  '   ▀▄   ',
  '  ▄███▄  ',
  '▄ █o o█ ▄',
  '  ▀███▀  ',
  '  ▀   ▀  ',
]
/** 下蹲：头压低一行、腿部收成一格底盘，明显区别于跑动/跳跃的两条腿。 */
const ROBOT_CROUCH: readonly string[] = [
  '        ',
  '  ▄███▄  ',
  '▄ █o o█ ▀',
  '  ▀███▀  ',
  '    ▀    ',
]

/** 机器人固定在左侧，障碍从右往左滚过来。 */
const HERO_X = 3
const OBSTACLE_SPACING = 13
/** 障碍形状轮转：矮墙、宽墙、带凸起的箱子、尖刺、起伏地形。 */
const OBSTACLE_SHAPES: readonly string[] = ['▄▄', '▄▄▄', '▄█▄', '▄▀▄', '▲▲▲']
/** 障碍配色轮转；mono 主题下这些语义键只有粗细/斜体，形状仍可区分。 */
const OBSTACLE_STYLES: readonly (keyof Theme)[] = ['toolRun', 'thinking', 'error']
/** 高处横梁：位置比地面障碍稀疏，逼近时机器人下蹲通过。 */
const OVERHEAD_SPACING = 27
const OVERHEAD_SHAPES: readonly string[] = ['▀▀▀▀', '▀█▀▀', '▀▀█▀']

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

/** 高处横梁所在的列；与地面障碍同样从右向左滚动。 */
function overheadX(tick: number, index: number, width: number): number {
  const span = width + OVERHEAD_SPACING + 6
  return ((((index * OVERHEAD_SPACING - tick) % span) + span) % span) - 3
}

/** 7 行场景，每行恰好 width 显示列。 */
export function renderScene(width: number, tick: number, burstTick: number | null = null): Segment[][] {
  const w = Math.max(1, Math.floor(width))
  const grid = makeGrid(w)
  const level = sceneLevel(tick)
  const bursting = burstProgress(tick, burstTick) >= 0
  const heroX = Math.min(HERO_X, Math.max(1, w - 12))

  // 稀疏星空与关卡标签；中文按显示宽度占位，超宽时从左截断。
  for (let i = 0; i < 3; i += 1) put(grid, w, 0, (tick + i * 11) % w, '·', theme.meta)
  let label = `LV ${level} ★${level * 3}`
  if (bursting) label += ' CLEAR!'
  while (label.length > w) label = label.slice(1)
  // 逐格写入：标签全为单宽字符，和主角重叠时不会留下零宽格子破坏行宽。
  const labelStart = w - label.length
  for (let i = 0; i < label.length; i += 1) {
    put(grid, w, 0, labelStart + i, label[i] ?? '', bursting ? theme.success : theme.accent)
  }

  // 先定位高处横梁：它逼近时改为下蹲，冲突区内的地面障碍就不画，避免两种障碍打架。
  const overheads: number[] = []
  for (let i = 0; i < 2; i += 1) overheads.push(overheadX(tick, i, w))
  const crouching = overheads.some(x => {
    const distance = x - heroX
    return distance >= -1 && distance <= 6
  })
  /** 横梁进入这段范围就清掉附近的地面障碍，避免跳/蹲两套障碍同帧出现。 */
  const overheadNear = overheads.some(x => {
    const distance = x - heroX
    return distance >= -4 && distance <= 12
  })

  // 地面与地面障碍。
  putRun(grid, w, 6, 0, w, '▀', theme.border)
  const obstacles: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const x = obstacleX(tick, i, w)
    obstacles.push(x)
    const distance = x - heroX
    // 下蹲时把更大的冲突区里的地面障碍藏掉，避免同一种子画面同时出现跳和蹲两套障碍。
    if (overheadNear && distance >= -4 && distance <= 12) continue
    const shape = OBSTACLE_SHAPES[i % OBSTACLE_SHAPES.length] ?? '▄▄'
    const style = theme[OBSTACLE_STYLES[i % OBSTACLE_STYLES.length] ?? 'toolRun']
    if (x < 0 || x + shape.length > w) continue
    for (let c = 0; c < shape.length; c += 1) put(grid, w, 6, x + c, shape[c] ?? '', style)
  }

  // 高处的横梁：压低身体从下面钻过去。
  for (let i = 0; i < overheads.length; i += 1) {
    const x = overheads[i] ?? 0
    const shape = OVERHEAD_SHAPES[i % OVERHEAD_SHAPES.length] ?? '▀▀▀▀'
    if (x < 0 || x + shape.length > w) continue
    for (let c = 0; c < shape.length; c += 1) put(grid, w, 1, x + c, shape[c] ?? '', theme.toolRun)
  }

  // 地面障碍逼近才起跳：距离 6→0→-1 对应起跳、越过与落地；横梁逼近则保持下蹲。
  let nearest: number | null = null
  for (const x of obstacles) {
    const distance = x - heroX
    if (distance >= -1 && distance <= 6 && (nearest === null || distance < nearest)) nearest = distance
  }
  let y = 1
  if (crouching) y = 2 // 整个人下移一行，坐到地面上
  else if (nearest !== null) {
    const progress = (6 - nearest) / 7
    y = 1 - Math.round(Math.sin(Math.PI * progress))
  }
  if (bursting) y = 0
  const sprite = bursting || y < 1 ? ROBOT_JUMP : crouching ? ROBOT_CROUCH : tick % 2 === 0 ? ROBOT_RUN_A : ROBOT_RUN_B
  for (let r = 0; r < sprite.length; r += 1) {
    const line = sprite[r] ?? ''
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c] ?? ''
      // 空格不写：精灵的留白要透出背景（尤其是高处的横梁），不能把背景擦掉。
      if (ch === ' ') continue
      // 眼睛用亮色，其余部件统一用强调色，mono 下靠字形区分。
      const style = ch === 'o' ? theme.statusFg : theme.accent
      put(grid, w, y + r, heroX + c, ch, style)
    }
  }

  // 发送反馈：火花与地面高亮。
  if (bursting) {
    for (const [dx, dy] of [[-2, 3], [10, 3], [-1, 4], [11, 4], [4, 1]] as const) {
      put(grid, w, y + dy, heroX + dx, '✦', theme.success)
    }
    putRun(grid, w, 6, Math.max(0, heroX - 3), 14, '▀', theme.success)
  }

  return grid.map(rowSegments)
}

/** 压缩模式用的单行标题。 */
export function renderSceneTitle(width: number, tick: number, level: number): Segment[] {
  const bot = tick % 2 === 0 ? '[o_o]' : '[-_-]'
  const text = `◆ ${BRAND}  LV ${level} ${bot}`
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
 * 紧凑卡用的 3 行机器人。完整的 9×5 精灵在跳/蹲时纵向跨 5 行，
 * 裁进 3 行会切掉头或腿；这里用三种 2~3 行姿态：
 * 跑动 3 行，跳起时只留头脸（身体抬离地面行，障碍从脚下穿过），
 * 下蹲时整体压低一行（空出顶行让横梁穿过）。是否跳/蹲由障碍距离决定，
 * 和主场景同一套判定，不做固定相位轮转。
 */
const COMPACT_RUN_A: readonly string[] = [' ▀▄▄███▄ ', '▄██o o██▀', ' ▀█████▀ ']
const COMPACT_RUN_B: readonly string[] = [' ▀▄▄███▄ ', '▀██o o██▄', ' ███████ ']
/** 跳起：只画头和脸，底行空出来给地面障碍通过。 */
const COMPACT_JUMP: readonly string[] = [' ▀▄▄███▄ ', '▄██o o██▄']
/** 下蹲：整体下移一行，顶行空出来给高处横梁通过。 */
const COMPACT_CROUCH: readonly string[] = ['▄██o o██▀', ' ▀█████▀ ']

/** 紧凑卡里场景占 3 行。 */
const COMPACT_SCENE_ROWS = 3
/** 机器人在场景左侧的固定列。 */
const COMPACT_HERO_X = 1

/** 3 行迷你场景：机器人遇地面障碍起跳、遇横梁下蹲，判定与主场景一致。 */
function renderCompactScene(width: number, tick: number, bursting: boolean): Segment[][] {
  const w = Math.max(1, Math.floor(width))
  const grid: Cell[][] = Array.from({ length: COMPACT_SCENE_ROWS }, () =>
    Array.from({ length: w }, () => ({ text: ' ', style: '', width: 1 })),
  )
  const heroX = Math.min(COMPACT_HERO_X, Math.max(0, w - 10))

  // 先算高处横梁：逼近则下蹲，并把它附近冲突区里的地面障碍藏掉。
  const overheads: number[] = []
  for (let i = 0; i < 2; i += 1) overheads.push(overheadX(tick, i, w))
  const crouching = overheads.some(x => {
    const distance = x - heroX
    return distance >= -1 && distance <= 6
  })
  const overheadNear = overheads.some(x => {
    const distance = x - heroX
    return distance >= -4 && distance <= 12
  })
  for (let i = 0; i < overheads.length; i += 1) {
    const x = overheads[i] ?? 0
    const shape = OVERHEAD_SHAPES[i % OVERHEAD_SHAPES.length] ?? '▀▀▀▀'
    if (x < 0 || x + shape.length > w) continue
    for (let c = 0; c < shape.length; c += 1) put(grid, w, 0, x + c, shape[c] ?? '', theme.toolRun)
  }

  // 地面障碍落在最下行；横梁逼近时冲突区内不画，避免跳/蹲两套障碍同帧出现。
  const obstacles: number[] = []
  for (let i = 0; i < 2; i += 1) {
    const x = obstacleX(tick, i, w)
    obstacles.push(x)
    const distance = x - heroX
    if (overheadNear && distance >= -4 && distance <= 12) continue
    const shape = OBSTACLE_SHAPES[i % OBSTACLE_SHAPES.length] ?? '▄▄'
    const style = theme[OBSTACLE_STYLES[i % OBSTACLE_STYLES.length] ?? 'toolRun']
    if (x < 0 || x + shape.length > w) continue
    for (let c = 0; c < shape.length; c += 1) put(grid, w, COMPACT_SCENE_ROWS - 1, x + c, shape[c] ?? '', style)
  }

  // 地面障碍逼近才起跳：距离 6→0→-1 对应起跳、越过与落地；横梁逼近则保持下蹲。
  let nearest: number | null = null
  for (const x of obstacles) {
    const distance = x - heroX
    if (distance >= -1 && distance <= 6 && (nearest === null || distance < nearest)) nearest = distance
  }
  const pose = bursting
    ? 'jump'
    : crouching
      ? 'crouch'
      : nearest !== null
        ? 'jump'
        : 'run'
  const sprite = pose === 'jump'
    ? COMPACT_JUMP
    : pose === 'crouch'
      ? COMPACT_CROUCH
      : tick % 2 === 0
        ? COMPACT_RUN_A
        : COMPACT_RUN_B
  const top = pose === 'crouch' ? 1 : 0
  for (let r = 0; r < sprite.length; r += 1) {
    const line = sprite[r] ?? ''
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c] ?? ''
      if (ch === ' ') continue
      const style = ch === 'o' ? theme.statusFg : theme.accent
      put(grid, w, top + r, heroX + c, ch, style)
    }
  }
  if (bursting) {
    for (const [row, col] of [[0, 9], [1, 10], [0, 1]] as const) {
      put(grid, w, row, col, '✦', theme.success)
    }
  }
  return grid.map(rowSegments)
}

/**
 * TUI 用的 6 行紧凑欢迎卡：标题 + 3 行机器人场景 + 运行信息 + 按键提示。
 * 每行恰好 width 显示列；只重绘这 6 行，给下方问答让出屏幕。
 * 启动页与指挥舱见 hero.ts；CLI 和窄终端的单栏回退仍用 renderDynamicWelcome。
 */
export function renderCompactWelcome(
  width: number,
  info: WelcomeInfo,
  tick: number,
  burstTick: number | null,
): Segment[][] {
  const w = Math.max(12, Math.floor(width))
  const inner = w - 2
  const level = sceneLevel(tick)
  const bursting = burstProgress(tick, burstTick) >= 0
  const bot = bursting ? '✦ CLEAR!' : tick % 2 === 0 ? '[o_o]' : '[-_-]'
  const frame = (left: string, right: string, content: readonly Segment[]): Segment[] => [
    seg(left, theme.brandSoft),
    ...padSegments(clipSegments(content, inner), inner),
    seg(right, theme.brandSoft),
  ]
  return [
    frame('╭', '╮', [seg(`─ ◆ ${BRAND} · LV ${level} ${bot} `, bursting ? theme.success : theme.brand)]),
    ...renderCompactScene(inner, tick, bursting).map(row => frame('│', '│', row)),
    frame('├', '┤', [
      seg(`─ ${info.preset} · ${info.model} · 工具 ${info.tools} · ${info.themeName}`, theme.meta),
    ]),
    frame('╰', '╯', [seg(` ${info.hints} `, theme.meta)]),
  ]
}

/**
 * 分层模式用来原地重绘顶部卡片的转义脚本：DECSC 保存当前游标，
 * 绝对定位到第 1 行逐行清行重画，再 DECRC 回到当前游标。
 * 不写任何换行，因此不会把卡片行重复写入终端回滚。
 */
export function renderCardScript(
  rows: readonly (readonly Segment[])[],
  emit: (segments: readonly Segment[]) => string,
): string {
  let out = '\x1b7\x1b[H'
  for (let i = 0; i < rows.length; i += 1) {
    out += `\r\x1b[2K${emit(rows[i] ?? [])}`
    if (i < rows.length - 1) out += '\x1b[1B'
  }
  out += '\x1b8'
  return out
}

/** 原地重绘底部输入/状态行，并把光标放回 caretColumn；不写任何换行。 */
export function renderLiveLineScript(
  line: readonly Segment[],
  caretColumn: number,
  emit: (segments: readonly Segment[]) => string,
): string {
  let out = '\x1b7'
  out += `\r\x1b[2K${emit(line)}\x1b8`
  out += '\r'
  const column = Math.max(0, Math.floor(caretColumn))
  if (column > 0) out += `\x1b[${column}C`
  return out
}
