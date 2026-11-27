/**
 * 大画板欢迎界面：启动全屏街机厅 + 进入工作区后的指挥舱。
 *
 * 两个渲染器都只产出 Segment[][]，不碰 I/O，方便单测和主题切换。
 * - `renderArcadeSplash`：备用屏里的全屏启动页，按回车进入工作区。
 * - `renderCockpitWelcome`：分层工作区顶部的双栏大卡，第一次提交后由 app.ts 折叠成紧凑卡。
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
import { renderScene, SCENE_ROWS, sceneLevel } from './animation.ts'
import { BRAND_UPPER, type WelcomeInfo } from './welcome.ts'

/** 指挥舱固定 18 行：上边框 + 6 行字标 + 分隔 + 7 行场景/信息 + 分隔 + 提示 + 下边框。 */
export const COCKPIT_ROWS = 18
/** 低于这个宽度时用单栏完整卡或紧凑卡，不启用双栏指挥舱。 */
export const COCKPIT_MIN_WIDTH = 80
/** 低于这个高度时不启用指挥舱，避免把输入行挤出屏幕。 */
export const COCKPIT_MIN_HEIGHT = 24

/** 街机启动页最低尺寸；太小的终端直接跳过 splash。 */
export const ARCADE_MIN_WIDTH = 64
export const ARCADE_MIN_HEIGHT = 20

/** HONEYDEW 的 5 行方块字；每行都是 54 列，不依赖字体。 */
const DEW_MARK: readonly string[] = [
  '█   █  █████  █   █  █████  █   █  ████   █████  █   █',
  '█   █  █   █  ██  █  █      █   █  █   █  █      █   █',
  '█████  █   █  █ █ █  ████    ███   █   █  ████   █ █ █',
  '█   █  █   █  █  ██  █        █    █   █  █      ██ ██',
  '█   █  █████  █   █  █████    █    ████   █████  █   █',
]

/** 字标宽度；更窄时退化成单行品牌名。 */
const DEW_MARK_WIDTH = textWidth(DEW_MARK[0] ?? '')

/** 单格画布；只用于颜色分组，所有字符都按 1 列处理。 */
interface SkyCell {
  readonly ch: string
  readonly style: string
}

function mergeCells(cells: readonly SkyCell[]): Segment[] {
  const out: Segment[] = []
  let buffer = ''
  let style = ''
  for (const cell of cells) {
    if (cell.style !== style) {
      if (buffer.length > 0) out.push(seg(buffer, style))
      buffer = ''
      style = cell.style
    }
    buffer += cell.ch
  }
  if (buffer.length > 0) out.push(seg(buffer, style))
  return out
}

/** 顶部大卡里右栏的运行信息；固定 7 行，和左侧场景逐行对齐。 */
function infoRows(info: WelcomeInfo): readonly (readonly [string, string, string])[] {
  return [
    ['PRESET', info.preset, theme.success],
    ['MODEL', info.model, theme.statusFg],
    ['TOOLS', `${info.tools} 个`, theme.meta],
    ['THEME', info.themeName, theme.meta],
    ['SESSION', info.session ?? '—', theme.meta],
    ['DIR', info.cwd ?? process.cwd(), theme.meta],
    ['STATUS', '● 就绪', theme.success],
  ]
}

/** 在文字上扫过一条 honeydew 高光带，效果 D。 */
function shimmer(text: string, tick: number, offset = 0): Segment[] {
  const total = textWidth(text)
  const period = 30
  const sweep = ((tick % period) / period) * (total + 16) - 8 + offset
  const out: Segment[] = []
  let buffer = ''
  let style = ''
  let column = 0
  for (const ch of text) {
    const width = textWidth(ch)
    const hot = column + width > sweep && column < sweep + 7
    const next = hot ? theme.brandGlow : theme.brand
    if (next !== style) {
      if (buffer.length > 0) out.push(seg(buffer, style))
      buffer = ''
      style = next
    }
    buffer += ch
    column += width
  }
  if (buffer.length > 0) out.push(seg(buffer, style))
  return out
}

/** 6 行品牌区：5 行 HONEYDEW 方块字 + 1 行 CHICKEN FRAME。 */
function wordmarkRows(width: number, tick: number): Segment[][] {
  if (width < DEW_MARK_WIDTH) {
    const rows: Segment[][] = [[], [], [], [], [], []]
    const line = BRAND_UPPER
    const left = Math.max(0, Math.floor((width - textWidth(line)) / 2))
    rows[2] = [seg(' '.repeat(left), ''), ...shimmer(line, tick)]
    return rows
  }
  const rows: Segment[][] = DEW_MARK.map((line, index) => {
    const left = Math.max(0, Math.floor((width - textWidth(line)) / 2))
    return [seg(' '.repeat(left), ''), ...shimmer(line, tick, index * 2)]
  })
  const sub = '  ———  C H I C K E N   F R A M E  ———'
  const left = Math.max(0, Math.floor((width - textWidth(sub)) / 2))
  rows.push([seg(' '.repeat(left), ''), seg(sub, theme.brandSoft)])
  return rows
}

/**
 * 分层工作区顶部的指挥舱大卡。
 * @param width - 终端宽度。
 * @param info - preset / 模型 / 工具数等运行信息。
 * @param tick - 100ms 动画相位。
 * @param burstTick - 发送反馈起始 tick；null 表示没有反馈。
 * @returns 恰好 {@link COCKPIT_ROWS} 行，每行宽度不超过 width。
 */
export function renderCockpitWelcome(
  width: number,
  info: WelcomeInfo,
  tick: number,
  burstTick: number | null = null,
): Segment[][] {
  const w = Math.max(24, Math.floor(width))
  const inner = Math.max(8, w - 2)
  const leftW = Math.max(12, Math.floor(inner * 0.58))
  const rightW = Math.max(8, inner - leftW - 1)
  const border = (left: string, right: string): Segment[] => [
    seg(`${left}${'─'.repeat(inner)}${right}`, theme.brandSoft),
  ]
  const bodyRow = (content: readonly Segment[]): Segment[] => [
    seg('│', theme.brandSoft),
    ...padSegments(clipSegments(content, inner), inner),
    seg('│', theme.border),
  ]
  const splitRow = (left: readonly Segment[], right: readonly Segment[]): Segment[] => [
    seg('│', theme.brandSoft),
    ...padSegments(clipSegments(left, leftW), leftW),
    seg('│', theme.brandSoft),
    ...padSegments(clipSegments(right, rightW), rightW),
    seg('│', theme.brandSoft),
  ]
  const splitBorder = (left: string, mid: string, right: string): Segment[] => [
    seg(`${left}${'─'.repeat(leftW)}${mid}${'─'.repeat(rightW)}${right}`, theme.brandSoft),
  ]

  const out: Segment[][] = [border('╭', '╮')]
  const mark = wordmarkRows(inner, tick)
  for (let i = 0; i < 6; i += 1) out.push(bodyRow(mark[i] ?? []))

  out.push(splitBorder('├', '┬', '┤'))
  // 场景右侧留给 LV 标签，左侧留两列空白，避免地面线贴着边框。
  const scene = renderScene(Math.max(1, leftW - 3), tick, burstTick)
  const fields = infoRows(info)
  for (let row = 0; row < 7; row += 1) {
    const field = fields[row] ?? ['', '', theme.meta]
    const right: Segment[] = [
      seg(' ', ''),
      seg(field[0].padEnd(8), theme.meta),
      seg(field[1], field[2]),
    ]
    out.push(splitRow([seg('  ', ''), ...(scene[row] ?? [])], right))
  }

  out.push(splitBorder('├', '┴', '┤'))
  const prompt = '  ❯ 输入问题，或 /help 查看命令'
  const keys = '↵ 发送   ↑↓ 历史   ^C 退出'
  const gap = Math.max(1, inner - textWidth(prompt) - textWidth(keys) - 1)
  out.push(bodyRow([seg(prompt, theme.meta), seg(' '.repeat(gap), ''), seg(keys, theme.meta)]))
  out.push(border('╰', '╯'))
  return out
}

/** 启动页天空：星星、月亮、缓慢移动的云和远处天际线。 */
function skyLine(width: number, index: number, total: number, tick: number): Segment[] {
  const cells: SkyCell[] = Array.from({ length: width }, () => ({ ch: ' ', style: '' }))
  const put = (x: number, ch: string, style: string): void => {
    if (x < 0 || x >= width) return
    cells[x] = { ch, style }
  }

  if (index === 0) put(Math.max(0, width - 10), '✦', theme.accent)
  for (let i = 0; i < 6; i += 1) {
    const speed = 1 + (i % 2)
    const x = (((tick * speed + i * 17 + index * 11) % width) + width) % width
    put(x, i % 3 === 0 ? '✦' : '·', theme.meta)
  }

  if (total > 2 && index === Math.floor(total / 2)) {
    const x = (tick * 2 + index * 13) % width
    for (let i = 0; i < 5; i += 1) put((x + i) % width, '▄', theme.border)
  }

  if (index === total - 1) {
    // 最近的一层楼群：连续起伏，给地面场景一点纵深。
    const pattern = '▄▄▄ ▄▄▄▄▄  ▄▄ ▄▄▄▄▄▄ ▄▄▄ '
    for (let x = 0; x < width; x += 1) {
      if (pattern[x % pattern.length] !== ' ') put(x, '▄', theme.border)
    }
  } else if (index === total - 2) {
    // 更远的一层：稀疏屋顶，和楼群错开。
    for (let x = 3; x < width; x += 11) {
      put(x, '▄', theme.border)
      put(x + 1, '▄', theme.border)
    }
  }
  return mergeCells(cells)
}

/**
 * 备用屏里的全屏街机启动页。
 * @param width - 终端列数，必须 ≥ {@link ARCADE_MIN_WIDTH}。
 * @param height - 终端行数，必须 ≥ {@link ARCADE_MIN_HEIGHT}。
 * @param info - 运行信息。
 * @param tick - 90ms 动画相位。
 * @param burstTick - 发送反馈起始 tick；null 表示没有反馈。
 * @returns 恰好 height 行、每行宽度恰好 width。
 */
export function renderArcadeSplash(
  width: number,
  height: number,
  info: WelcomeInfo,
  tick: number,
  burstTick: number | null = null,
): Segment[][] {
  const w = Math.max(ARCADE_MIN_WIDTH, Math.floor(width))
  const h = Math.max(ARCADE_MIN_HEIGHT, Math.floor(height))
  const cabW = Math.min(88, w - 4)
  const cabH = Math.min(24, h - 2)
  const inner = cabW - 2
  // 高度够时用 5 行 HONEYDEW 方块字；太矮时退回单行标题，避免把赛道压没。
  const useWordmark = cabH >= 22
  const sceneRows = useWordmark ? cabH - 14 : cabH - 8
  const skyRows = Math.max(1, sceneRows - SCENE_ROWS)
  const leftPad = Math.max(0, Math.floor((w - cabW) / 2))
  const topPad = Math.max(0, Math.floor((h - cabH) / 2))
  const rightPad = Math.max(0, w - leftPad - cabW)
  const bottomPad = Math.max(0, h - cabH - topPad)

  const frameRow = (left: string, right: string): Segment[] => [
    seg(`${left}${'═'.repeat(inner)}${right}`, theme.brandSoft),
  ]
  const cabRow = (content: readonly Segment[]): Segment[] => [
    seg('║', theme.brandSoft),
    ...padSegments(clipSegments(content, inner), inner),
    seg('║', theme.border),
  ]

  const level = sceneLevel(tick)
  const hud = `1UP   LV ${String(level).padStart(2, '0')}   SCORE ${String(level * 137).padStart(6, '0')}  `
  const cab: Segment[][] = [frameRow('╔', '╗')]
  if (useWordmark) {
    const hudPad = Math.max(0, inner - textWidth(hud) - 2)
    cab.push(cabRow([seg(' '.repeat(hudPad), ''), seg(hud, theme.success), seg('  ', '')]))
    for (const row of wordmarkRows(inner, tick)) cab.push(cabRow(row))
    cab.push(frameRow('╠', '╣'))
  } else {
    const titleSegments: Segment[] = [
      seg('  ★   ', theme.success),
      ...shimmer(BRAND_UPPER, tick),
      seg('   ★', theme.success),
    ]
    const headerGap = inner - segmentWidth(titleSegments) - textWidth(hud)
    // 太窄时宁可不显示 HUD，也不要让标题被截断。
    cab.push(cabRow(headerGap >= 1
      ? [...titleSegments, seg(' '.repeat(headerGap), ''), seg(hud, theme.success)]
      : titleSegments))
    cab.push(frameRow('╠', '╣'))
  }

  const sceneWidth = Math.max(1, inner - 2)
  // 左右各留一列，星星、地面线和 LV 标签都不会贴着边框。
  for (let row = 0; row < skyRows; row += 1) {
    cab.push(cabRow([seg(' ', ''), ...skyLine(sceneWidth, row, skyRows, tick)]))
  }
  for (const row of renderScene(sceneWidth, tick, burstTick)) {
    cab.push(cabRow([seg(' ', ''), ...row]))
  }

  const infoLine = inner >= 70
    ? `  PRESET ${info.preset}   MODEL ${info.model}   TOOLS ${info.tools}   THEME ${info.themeName}`
    : inner >= 44
      ? `  ${info.preset} · ${info.model}`
      : `  ${info.preset}`
  cab.push(frameRow('╠', '╣'))
  cab.push(cabRow([seg(infoLine, theme.meta)]))
  const start = tick % 4 < 2 ? '[ ↵ ENTER 进入工作区 ]' : '  ↵ ENTER 进入工作区  '
  cab.push(cabRow([
    seg('  ', ''),
    seg(start, theme.success),
    seg('     [ ESC 跳过 ]     [ ^C 退出 ]', theme.meta),
  ]))
  cab.push(cabRow([]))
  cab.push(frameRow('╚', '╝'))

  const blank: Segment[] = [seg(' '.repeat(w), '')]
  const out: Segment[][] = []
  for (let i = 0; i < topPad; i += 1) out.push(blank)
  for (const row of cab) {
    out.push([seg(' '.repeat(leftPad), ''), ...row, seg(' '.repeat(rightPad), '')])
  }
  for (let i = 0; i < bottomPad; i += 1) out.push(blank)
  return out
}
