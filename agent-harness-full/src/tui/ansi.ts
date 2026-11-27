/**
 * TUI 的终端原语：SGR 样式、屏幕控制、显示宽度与自动换行。
 *
 * 不引第三方终端库：本项目坚持运行时零依赖，而且这里需要的只有
 * "算宽度、按宽度折行、摆颜色"三件事。
 */

/** 一段带样式的文本；style 是可直接拼接的 SGR 前缀，空串表示默认色。 */
export interface Segment {
  readonly text: string
  readonly style: string
}

/** 主题里可以换色的语义位。渲染代码只按这些名字取样式，不直接写 ANSI。 */
export interface Theme {
  readonly reset: string
  readonly user: string
  readonly heading: string
  readonly bold: string
  readonly italic: string
  readonly code: string
  readonly link: string
  readonly quote: string
  readonly toolRun: string
  readonly toolDone: string
  readonly toolError: string
  readonly meta: string
  readonly status: string
  readonly statusFg: string
  readonly error: string
  /** 品牌与焦点元素（banner、提示符、选中项）。 */
  readonly accent: string
  /** 品牌字标与启动页标题；深色主题用 honeydew，浅色主题用深薄荷。 */
  readonly brand: string
  /** 流光扫过字标时的高亮色。 */
  readonly brandGlow: string
  /** 品牌外框与次级品牌文字用的薄荷色。 */
  readonly brandSoft: string
  /** 卡片、分隔线与边框。 */
  readonly border: string
  /** 思考动画的旋转指示。 */
  readonly thinking: string
  /** 成功/完成状态。 */
  readonly success: string
}

const RESET = '\x1b[0m'

/**
 * 出厂主题：深底有 dark / nord / dracula / solarized，浅底有 light / github，
 * 另有只靠粗细与下划线的 mono（NO_COLOR、单色终端与打印场景）。
 *
 * 每套主题必须提供同一组语义位；`mono` 之外都用真彩色精确取色，
 * 终端不支持真彩色时会由终端自己降级。
 */
export const themes = {
  dark: {
    reset: RESET,
    user: '\x1b[1;36m',
    heading: '\x1b[1;35m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[33m',
    link: '\x1b[4;34m',
    quote: '\x1b[2;37m',
    toolRun: '\x1b[33m',
    toolDone: '\x1b[32m',
    toolError: '\x1b[31m',
    meta: '\x1b[2m',
    status: '\x1b[48;2;38;38;38m',
    statusFg: '\x1b[37m',
    error: '\x1b[31m',
    accent: '\x1b[1;36m',
    brand: '\x1b[1;38;2;240;255;240m',
    brandGlow: '\x1b[1;38;2;255;255;255m',
    brandSoft: '\x1b[38;2;111;174;149m',
    border: '\x1b[38;2;90;100;120m',
    thinking: '\x1b[1;33m',
    success: '\x1b[32m',
  },
  light: {
    reset: RESET,
    user: '\x1b[1;34m',
    heading: '\x1b[1;35m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[0;36m',
    link: '\x1b[4;34m',
    quote: '\x1b[38;2;86;86;86m',
    toolRun: '\x1b[1;33m',
    toolDone: '\x1b[0;32m',
    toolError: '\x1b[1;31m',
    meta: '\x1b[38;2;110;110;110m',
    status: '\x1b[48;2;232;232;232m',
    statusFg: '\x1b[38;2;40;40;40m',
    error: '\x1b[1;31m',
    accent: '\x1b[1;34m',
    brand: '\x1b[1;38;2;30;90;70m',
    brandGlow: '\x1b[1;38;2;70;190;140m',
    brandSoft: '\x1b[38;2;70;130;105m',
    border: '\x1b[38;2;140;140;150m',
    thinking: '\x1b[38;2;150;100;0m',
    success: '\x1b[0;32m',
  },
  mono: {
    reset: RESET,
    user: '\x1b[1m',
    heading: '\x1b[1;4m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[7m',
    link: '\x1b[4m',
    quote: '\x1b[2m',
    toolRun: '\x1b[1m',
    toolDone: '\x1b[2m',
    toolError: '\x1b[1;4m',
    meta: '\x1b[2m',
    status: '\x1b[7m',
    statusFg: '',
    error: '\x1b[1;4m',
    accent: '\x1b[1m',
    brand: '\x1b[1m',
    brandGlow: '\x1b[1;7m',
    brandSoft: '\x1b[2m',
    border: '\x1b[2m',
    thinking: '\x1b[3m',
    success: '\x1b[1m',
  },
  nord: {
    reset: RESET,
    user: '\x1b[1;38;2;136;192;208m',
    heading: '\x1b[1;38;2;180;142;173m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[38;2;235;203;139m',
    link: '\x1b[4;38;2;129;161;193m',
    quote: '\x1b[2;38;2;143;188;187m',
    toolRun: '\x1b[38;2;235;203;139m',
    toolDone: '\x1b[38;2;163;190;140m',
    toolError: '\x1b[38;2;191;97;106m',
    meta: '\x1b[38;2;143;151;168m',
    status: '\x1b[48;2;46;52;64m',
    statusFg: '\x1b[38;2;216;222;233m',
    error: '\x1b[1;38;2;191;97;106m',
    accent: '\x1b[1;38;2;136;192;208m',
    brand: '\x1b[1;38;2;240;255;240m',
    brandGlow: '\x1b[1;38;2;255;255;255m',
    brandSoft: '\x1b[38;2;111;174;149m',
    border: '\x1b[38;2;76;86;106m',
    thinking: '\x1b[38;2;208;135;112m',
    success: '\x1b[38;2;163;190;140m',
  },
  dracula: {
    reset: RESET,
    user: '\x1b[1;38;2;139;233;253m',
    heading: '\x1b[1;38;2;189;147;249m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[38;2;241;250;140m',
    link: '\x1b[4;38;2;139;233;253m',
    quote: '\x1b[38;2;98;114;164m',
    toolRun: '\x1b[38;2;255;184;108m',
    toolDone: '\x1b[38;2;80;250;123m',
    toolError: '\x1b[38;2;255;85;85m',
    meta: '\x1b[38;2;98;114;164m',
    status: '\x1b[48;2;40;42;54m',
    statusFg: '\x1b[38;2;248;248;242m',
    error: '\x1b[1;38;2;255;85;85m',
    accent: '\x1b[1;38;2;255;121;198m',
    brand: '\x1b[1;38;2;240;255;240m',
    brandGlow: '\x1b[1;38;2;255;255;255m',
    brandSoft: '\x1b[38;2;111;174;149m',
    border: '\x1b[38;2;98;114;164m',
    thinking: '\x1b[38;2;189;147;249m',
    success: '\x1b[38;2;80;250;123m',
  },
  solarized: {
    reset: RESET,
    user: '\x1b[1;38;2;42;161;152m',
    heading: '\x1b[1;38;2;108;113;196m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[38;2;181;137;0m',
    link: '\x1b[4;38;2;38;139;210m',
    quote: '\x1b[38;2;88;110;117m',
    toolRun: '\x1b[38;2;203;75;22m',
    toolDone: '\x1b[38;2;133;153;0m',
    toolError: '\x1b[38;2;220;50;47m',
    meta: '\x1b[38;2;101;123;131m',
    status: '\x1b[48;2;7;54;66m',
    statusFg: '\x1b[38;2;147;161;161m',
    error: '\x1b[1;38;2;220;50;47m',
    accent: '\x1b[1;38;2;42;161;152m',
    brand: '\x1b[1;38;2;240;255;240m',
    brandGlow: '\x1b[1;38;2;255;255;255m',
    brandSoft: '\x1b[38;2;111;174;149m',
    border: '\x1b[38;2;88;110;117m',
    thinking: '\x1b[38;2;211;54;130m',
    success: '\x1b[38;2;133;153;0m',
  },
  github: {
    reset: RESET,
    user: '\x1b[1;38;2;9;105;218m',
    heading: '\x1b[1;38;2;102;51;171m',
    bold: '\x1b[1m',
    italic: '\x1b[3m',
    code: '\x1b[38;2;153;58;6m',
    link: '\x1b[4;38;2;9;105;218m',
    quote: '\x1b[38;2;101;108;118m',
    toolRun: '\x1b[38;2;180;83;9m',
    toolDone: '\x1b[38;2;26;127;55m',
    toolError: '\x1b[38;2;207;34;46m',
    meta: '\x1b[38;2;87;96;106m',
    status: '\x1b[48;2;246;248;250m',
    statusFg: '\x1b[38;2;31;35;40m',
    error: '\x1b[1;38;2;207;34;46m',
    accent: '\x1b[1;38;2;9;105;218m',
    brand: '\x1b[1;38;2;25;80;60m',
    brandGlow: '\x1b[1;38;2;70;190;140m',
    brandSoft: '\x1b[38;2;70;130;105m',
    border: '\x1b[38;2;175;184;193m',
    thinking: '\x1b[38;2;154;70;20m',
    success: '\x1b[38;2;26;127;55m',
  },
} satisfies Record<string, Theme>

/** 出厂主题名。 */
export type ThemeName = keyof typeof themes

/** 可用的主题名，供 `/theme` 与 `--theme` 校验。 */
export const themeNames = Object.keys(themes) as readonly ThemeName[]

/**
 * 当前生效的主题。
 * 各渲染模块 import 的是这个对象本身，`setTheme()` 就地改写字段，
 * 因此不需要把 `theme.xxx` 改成函数调用就能全局换色。
 */
export const theme: Record<keyof Theme, string> = { ...themes.dark }

let activeTheme: ThemeName = 'dark'

/** 切到某个主题：下一帧起全局生效。 */
export function setTheme(name: ThemeName): void {
  Object.assign(theme, themes[name])
  activeTheme = name
}

/** 当前主题名。 */
export function currentTheme(): ThemeName {
  return activeTheme
}

/** 主题说明，供 `/theme` 列名册。 */
const THEME_HINT: Record<ThemeName, string> = {
  dark: '默认，深底',
  light: '白底终端',
  mono: '只有粗细/斜体/下划线/反白，无色',
  nord: '冷蓝灰，低饱和深底',
  dracula: '紫粉霓虹深底',
  solarized: '暖色调经典深底',
  github: 'GitHub 风格浅底',
}

/** 把主题名列成几行文本，标出当前用的那个。 */
export function themeRoster(): string {
  return themeNames
    .map(name => `  ${name === activeTheme ? '*' : ' '} ${name.padEnd(10)} ${THEME_HINT[name]}`)
    .join('\n')
}

/** 屏幕与光标控制序列。 */
export const term = {
  altOn: '\x1b[?1049h',
  altOff: '\x1b[?1049l',
  home: '\x1b[H',
  clearDisplay: '\x1b[2J',
  eraseBelow: '\x1b[J',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  /** 0 基行列，输出 1 基定位。 */
  move: (row: number, col: number): string => `\x1b[${row + 1};${col + 1}H`,
}

/** 组合一段带样式的文本；空文本不产生转义序列，避免污染换行计算。 */
export function seg(text: string, style: string = ''): Segment {
  return { text, style }
}

/** 把若干段拼成一行可写出的字符串。 */
export function paint(segments: readonly Segment[]): string {
  let out = ''
  for (const part of segments) {
    if (part.text.length === 0) continue
    out += part.style.length === 0 ? part.text : `${part.style}${part.text}${theme.reset}`
  }
  return out
}

/** 完全不取样式的写出：非 TTY / NO_COLOR 时用，保证 stdout 没有任何 SGR。 */
export function paintPlain(segments: readonly Segment[]): string {
  return segments.map(part => part.text).join('')
}

/** 码点是否属于终端里占两格的东亚文字/全角符号。 */
function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x2fffd)
  )
}

/** 组合符号（声调、变音）不占格。 */
function isZeroWidthCodePoint(cp: number): boolean {
  return (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x20d0 && cp <= 0x20ff)
}

/** 单个码点的显示宽度。 */
export function codePointWidth(cp: number): number {
  if (cp < 32) return 0
  if (isZeroWidthCodePoint(cp)) return 0
  return isWideCodePoint(cp) ? 2 : 1
}

/** 字符串的显示宽度（不含任何 SGR 转义）。 */
export function textWidth(text: string): number {
  let width = 0
  for (const ch of text) width += codePointWidth(ch.codePointAt(0) ?? 0)
  return width
}

/** 若干段的显示总宽度。 */
export function segmentWidth(segments: readonly Segment[]): number {
  let width = 0
  for (const part of segments) width += textWidth(part.text)
  return width
}

/**
 * 把文本切成可断行的单元：西文按词、东亚按字、空白跟随前一个单元。
 * 这样中文没有空格也能折行，英文单词不会被从中间劈开。
 */
function splitUnits(text: string): string[] {
  const units: string[] = []
  for (const chunk of text.split(/(\s+)/)) {
    if (chunk.length === 0) {
      continue
    }
    if (/^\s+$/.test(chunk)) {
      const last = units[units.length - 1]
      // 行首空白直接丢掉，其余跟随前一个单元，避免折行后缩进漂移。
      if (last !== undefined) units[units.length - 1] = last + chunk
      continue
    }
    let buffer = ''
    for (const ch of chunk) {
      if (codePointWidth(ch.codePointAt(0) ?? 0) === 2) {
        if (buffer.length > 0) units.push(buffer)
        buffer = ''
        units.push(ch)
      } else {
        buffer += ch
      }
    }
    if (buffer.length > 0) units.push(buffer)
  }
  return units
}

/** 单元装不进当前行时的硬切：按码点累加到宽度上限。 */
function hardSplit(unit: string, width: number): string[] {
  const pieces: string[] = []
  let current = ''
  let columns = 0
  for (const ch of unit) {
    const w = codePointWidth(ch.codePointAt(0) ?? 0)
    if (columns + w > width && current.length > 0) {
      pieces.push(current)
      current = ''
      columns = 0
    }
    current += ch
    columns += w
  }
  if (current.length > 0) pieces.push(current)
  return pieces
}

/** 把一行样式段按宽度折成多行，保留每段颜色。 */
export function wrapSegments(segments: readonly Segment[], width: number): Segment[][] {
  if (width <= 0) return [[...segments]]
  const lines: Segment[][] = []
  let current: Segment[] = []
  let columns = 0

  const breakLine = (): void => {
    lines.push(current)
    current = []
    columns = 0
  }
  const append = (text: string, style: string): void => {
    // 相邻同风格的段合并，避免每个汉字都发一遍 SGR，也让上层能整段匹配文本。
    const last = current[current.length - 1]
    if (last !== undefined && last.style === style) {
      current[current.length - 1] = seg(last.text + text, style)
    } else {
      current.push(seg(text, style))
    }
    columns += textWidth(text)
  }

  for (const part of segments) {
    if (part.text.length === 0) continue
    for (const unit of splitUnits(part.text)) {
      const w = textWidth(unit)
      if (columns > 0 && columns + w > width) breakLine()
      if (w > width) {
        const pieces = hardSplit(unit, width)
        for (const piece of pieces) {
          if (textWidth(piece) + columns > width && columns > 0) breakLine()
          append(piece, part.style)
        }
        continue
      }
      append(unit, part.style)
    }
  }
  if (current.length > 0 || lines.length === 0) lines.push(current)
  return lines
}

/** 单行裁剪到给定宽度，超出部分用省略号结尾（用于工具行、状态栏）。 */
export function clipSegments(segments: readonly Segment[], width: number): Segment[] {
  if (segmentWidth(segments) <= width) return [...segments]
  const out: Segment[] = []
  let columns = 0
  let buffer = ''
  let bufferStyle = ''
  const flush = (): void => {
    if (buffer.length > 0) out.push(seg(buffer, bufferStyle))
    buffer = ''
  }
  for (const part of segments) {
    for (const ch of part.text) {
      const w = codePointWidth(ch.codePointAt(0) ?? 0)
      if (columns + w > width - 1) {
        flush()
        out.push(seg('…', part.style))
        return out
      }
      if (part.style !== bufferStyle) {
        flush()
        bufferStyle = part.style
      }
      buffer += ch
      columns += w
    }
  }
  flush()
  return out
}

/** 右侧补白到指定宽度，用于状态栏整行反色/底色。 */
export function padSegments(segments: readonly Segment[], width: number): Segment[] {
  const fill = Math.max(0, width - segmentWidth(segments))
  return fill === 0 ? [...segments] : [...segments, seg(' '.repeat(fill), '')]
}
