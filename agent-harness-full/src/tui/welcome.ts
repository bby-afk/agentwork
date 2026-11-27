/**
 * 启动欢迎卡：CLI 与 TUI 共用的一帧视觉入口。
 *
 * 所有样式都取自 ansi.ts 的语义主题键，宽度计算只用 textWidth / segmentWidth，
 * 因此主题切换只换颜色不改布局，mono 主题也不会产生颜色码。
 */

import { clipSegments, seg, segmentWidth, textWidth, theme, type Segment } from './ansi.ts'

/** 启动时展示的运行信息；两个前端各自填好，交给同一个渲染器。 */
export interface WelcomeInfo {
  readonly preset: string
  readonly model: string
  readonly tools: number
  readonly themeName: string
  readonly hints: string
  /** 工作目录；TUI 的指挥舱和完整卡会展示，紧凑卡省略。 */
  readonly cwd?: string
  /** 会话短 id；TUI 展示，CLI 省略。 */
  readonly session?: string
}

/** 界面品牌名；包名和命令仍然是 `agent-harness`。 */
export const BRAND = 'honeydew chicken frame'
/** 需要大写展示时的品牌名。 */
export const BRAND_UPPER = 'HONEYDEW CHICKEN FRAME'
/** 6 行方块字标（█/╗/╔/╝，显示宽度均为 1）。 */
export const WELCOME_LOGO: readonly string[] = [
  ' █████╗  ██╗   ██╗',
  '██╔══██╗ ██║   ██║',
  '██████╔╝ ██║   ██║',
  '██╔══██╗ ██║   ██║',
  '██║  ██║ ╚██████╔╝',
  '╚═╝  ╚═╝  ╚═════╝',
]

/** 窄于此宽度时字标退回单行纯文字。 */
export const LOGO_MIN_WIDTH = 36

/** 窄屏退回单行标题，否则返回居中用的字标行。 */
export function renderLogo(width: number): string[] {
  if (width < LOGO_MIN_WIDTH) return [width < 28 ? '◆  honeydew' : `◆  ${BRAND}`]
  return [...WELCOME_LOGO]
}

/** 生成欢迎卡的所有样式行；每行宽度都不超过 width。传入 scene 时替换字标行，行数不变。 */
export function renderWelcome(width: number, info: WelcomeInfo, scene?: readonly Segment[][]): Segment[][] {
  const contentWidth = Math.max(0, width - 4)
  const labelWidth = 8

  /** 上下边框：两角之间正好 width - 2 个横线。 */
  const frame = (left: string, right: string): Segment[] => [
    seg(`${left}${'─'.repeat(Math.max(0, width - 2))}${right}`, theme.brandSoft),
  ]

  /** 内容行：左右各一字符边框 + 一个空格，总宽恰好 width。 */
  const row = (content: readonly Segment[]): Segment[] => {
    const clipped = clipSegments(content, contentWidth)
    const pad = Math.max(0, contentWidth - segmentWidth(clipped))
    return [seg('│ ', theme.brandSoft), ...clipped, seg(' '.repeat(pad), ''), seg(' │', theme.brandSoft)]
  }

  /** 带小标题的虚线分隔，宽度超限时由 row 负责裁剪。 */
  const divider = (label: string): Segment[] => {
    const head = `── ${label} `
    return row([seg(head + '─'.repeat(Math.max(0, contentWidth - textWidth(head))), theme.border)])
  }

  const out: Segment[][] = [frame('╭', '╮')]

  if (scene === undefined) {
    for (const line of renderLogo(width)) {
      const left = Math.max(0, Math.floor((contentWidth - textWidth(line)) / 2))
      out.push(row([seg(' '.repeat(left), ''), seg(line, theme.brand)]))
    }
  } else {
    for (const line of scene) out.push(row(line))
  }

  // 有 scene 时用场景替换字标区，省掉标语行；最终高度由字段数量决定。
  if (scene === undefined) {
    out.push(row([seg(`${BRAND} · 事件溯源 agent · 日志是唯一事实源`, theme.meta)]))
  }
  out.push(divider('运行信息'))

  const fields: readonly (readonly [string, string, string])[] = [
    ['Preset', info.preset, theme.success],
    ['Model', info.model, theme.statusFg],
    ['Tools', `${info.tools} 个`, theme.meta],
    ['Theme', info.themeName, theme.meta],
    ...(info.session === undefined ? [] : [['Session', info.session, theme.meta] as const]),
    ...(info.cwd === undefined ? [] : [['Dir', info.cwd, theme.meta] as const]),
  ]
  for (const [label, value, style] of fields) {
    out.push(row([seg(label.padEnd(labelWidth), theme.meta), seg(value, style)]))
  }

  out.push(divider('按键'))
  out.push(row([seg(info.hints, theme.meta)]))
  out.push(frame('╰', '╯'))
  return out
}
