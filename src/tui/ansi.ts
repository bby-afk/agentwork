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

/** 终端颜色与字形样式。 */
export const theme = {
  reset: '\x1b[0m',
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
} as const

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
