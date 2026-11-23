/**
 * 极简 Markdown → 终端样式行渲染。
 *
 * 只覆盖模型实际会写出来的那几样：标题、围栏代码、列表、有序列表、引用、
 * 分割线、加粗/斜体/行内代码/链接与裸链接。渲染结果是"样式段行"，由
 * 上层拼接成终端输出；不产生任何 ANSI 之外的副作用，因此可以离线单测。
 */

import { clipSegments, padSegments, seg, textWidth, theme, wrapSegments, type Segment } from './ansi.ts'

/** 行内标记；命名分组方便按类型取内容。 */
const INLINE =
  /(\*\*(?<bold>.+?)\*\*)|(__(?<bold2>.+?)__)|(\*(?<em>[^*\n]+?)\*)|(_(?<em2>[^_\n]+?)_)|(`(?<code>[^`\n]+?)`)|(\[(?<linkText>[^\]]*?)\]\((?<linkUrl>[^)\s]*?)\))|(?<url>https?:\/\/[^\s<>"']+)/g

/** 多余的 HTML 标签（模型偶尔会从网页里抄一段）。 */
const STRAY_TAG = /<\/?[a-z][a-z0-9]*(?:\s[^>]*)?>/gi

/**
 * 把一行行内 Markdown 解析成样式段。
 * @param input - 原始文本（不含块级标记）。
 * @returns 样式段序列。
 */
export function parseInline(input: string): Segment[] {
  const text = input.replace(STRAY_TAG, '')
  const out: Segment[] = []
  let cursor = 0
  INLINE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE.exec(text)) !== null) {
    const whole = match[0] ?? ''
    if (match.index > cursor) out.push(seg(text.slice(cursor, match.index)))
    const groups = match.groups ?? {}
    if (groups['bold'] !== undefined) {
      out.push(seg(groups['bold'], theme.bold))
    } else if (groups['bold2'] !== undefined) {
      out.push(seg(groups['bold2'], theme.bold))
    } else if (groups['em'] !== undefined) {
      out.push(seg(groups['em'], theme.italic))
    } else if (groups['em2'] !== undefined) {
      out.push(seg(groups['em2'], theme.italic))
    } else if (groups['code'] !== undefined) {
      out.push(seg(groups['code'], theme.code))
    } else if (groups['linkText'] !== undefined) {
      const url = groups['linkUrl'] ?? ''
      const label = groups['linkText']
      out.push(seg(label.length > 0 ? label : url, theme.link))
      if (url.length > 0 && label.length > 0 && label !== url) out.push(seg(` ${url}`, theme.meta))
    } else if (groups['url'] !== undefined) {
      out.push(seg(groups['url'], theme.link))
    }
    cursor = match.index + whole.length
  }
  if (cursor < text.length) out.push(seg(text.slice(cursor)))
  return out
}

/** 列表项标记：无序用 •，有序保留原编号。 */
const BULLET = /^(?<indent>\s*)(?:[-*+]|\d+[.)])\s+/
const HEADING = /^(?<level>#{1,6})\s+/
const QUOTE = /^>\s?/
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/

/**
 * 按最小公共缩进整体左移，保留代码块内部的相对缩进。
 * 逐行砍前导空格会把 `if` 里的嵌套抹平，所以只能砍公共部分。
 */
function dedent(block: readonly string[]): string[] {
  let common = Number.POSITIVE_INFINITY
  for (const line of block) {
    if (line.trim().length === 0) continue
    common = Math.min(common, /^ */.exec(line)?.[0].length ?? 0)
  }
  if (!Number.isFinite(common) || common === 0) return [...block]
  return block.map(line => line.slice(common))
}

/**
 * 渲染一段 Markdown 为样式行。
 * @param source - 模型回复原文。
 * @param width - 可用列数。
 * @returns 每行的样式段；空行用空数组表示。
 */
export function renderMarkdown(source: string, width: number): Segment[][] {
  const lines: Segment[][] = []
  const body = source.replace(/\r\n?/g, '\n')
  let fence: { readonly marker: string; readonly lang: string } | null = null
  const fenceBody: string[] = []

  /** 收尾代码块：整块缓冲后一次加框，比原来裸写 ``` 两行好认，也不会漏掉未闭合的块。 */
  const flushFence = (): void => {
    if (fence === null) return
    const { lang } = fence
    const title = lang.length === 0 ? '代码' : lang
    const head = `╭─ ${title} `
    lines.push([seg(`${head}${'─'.repeat(Math.max(0, width - textWidth(head) - 1))}╮`, theme.meta)])
    // 左边界 `│ ` 占 2 格、右边界 `│` 占 1 格，正文段要留 width-1 才凑满整宽。
    for (const code of dedent(fenceBody)) {
      const row = padSegments(clipSegments([seg('│ ', theme.meta), seg(code, theme.code)], width - 1), width - 1)
      lines.push([...row, seg('│', theme.meta)])
    }
    lines.push([seg(`╰${'─'.repeat(Math.max(0, width - 2))}╯`, theme.meta)])
    fenceBody.length = 0
    fence = null
  }

  const push = (segments: readonly Segment[], indent: number): void => {
    const padded: Segment[] = indent === 0 ? [] : [seg(' '.repeat(indent), theme.meta)]
    for (const row of wrapSegments([...padded, ...segments], width)) lines.push(row)
  }

  for (const raw of body.split('\n')) {
    const line = raw.trimEnd()

    if (fence !== null) {
      if (line.trimStart().startsWith(fence.marker)) {
        flushFence()
        continue
      }
      fenceBody.push(line)
      continue
    }
    const fenceOpen = /^(\s*)(```|~~~)[ \t]*(.*)$/.exec(line)
    if (fenceOpen !== null) {
      fence = { marker: fenceOpen[2] ?? '```', lang: (fenceOpen[3] ?? '').trim() }
      continue
    }

    if (line.trim().length === 0) {
      lines.push([])
      continue
    }
    if (RULE.test(line)) {
      lines.push([seg('─'.repeat(Math.max(1, Math.min(width, 60))), theme.meta)])
      continue
    }

    const heading = HEADING.exec(line)
    if (heading !== null) {
      const level = (heading[1] ?? '#').length
      const marker = heading[0] ?? '#'
      const indent = ' '.repeat(Math.max(0, level - 1))
      push([seg(`${indent}${line.slice(marker.length)}`, theme.heading)], 0)
      continue
    }

    const quote = QUOTE.exec(line)
    if (quote !== null) {
      const inner = parseInline(line.slice((quote[0] ?? '> ').length)).map(
        part => seg(part.text, part.style.length === 0 ? theme.quote : part.style),
      )
      push([seg('▎ ', theme.quote), ...inner], 0)
      continue
    }

    const bullet = BULLET.exec(line)
    if (bullet !== null) {
      const consumed = bullet[0] ?? ''
      const indent = (bullet[1] ?? '').length
      const isOrdered = /^\d+[.)]/.test(consumed.slice(indent))
      const marker = isOrdered ? consumed.slice(indent).trim() : '•'
      push([seg(`${marker} `, theme.user), ...parseInline(line.slice(consumed.length))], indent)
      continue
    }

    push(parseInline(line), 0)
  }

  // 正文里未闭合的围栏也要收尾，否则整块会被吞掉。
  flushFence()
  // 尾部多余空行去掉，保证回答块之间只留一行空隙。
  while (lines.length > 0 && lines[lines.length - 1]?.length === 0) lines.pop()
  return lines
}
