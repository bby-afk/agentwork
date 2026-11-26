/**
 * 回答区：一条 assistant 消息渲染成强调行 + 裸 Markdown 正文 + 可选元信息页脚。
 *
 * 不再给回答套外层方框：代码块自己的框由 markdown.ts 画，那是内容的层次；
 * 再套一层只会让屏幕全是框线。这里只用一条 `── agent ──` 做分界。
 */

import { seg, textWidth, theme, type Segment } from './ansi.ts'
import { renderMarkdown } from './markdown.ts'

/**
 * @param text - 模型回答的全文。
 * @param width - 终端宽度。
 * @param label - 标题栏文字，默认 `agent`。
 * @param meta - 可选的元信息页脚，例如 `500 ms · ↑10 ↓3 tok`。
 */
export function renderAnswerBox(text: string, width: number, label = 'agent', meta = ''): Segment[][] {
  const w = Math.max(4, Math.floor(width))
  const head = `── ${label} `
  const rows: Segment[][] = [[seg(head + '─'.repeat(Math.max(0, w - textWidth(head))), theme.accent)]]
  for (const line of renderMarkdown(text, w)) rows.push(line)
  if (meta.length > 0) {
    const foot = `── ${meta} `
    rows.push([seg(foot + '─'.repeat(Math.max(0, w - textWidth(foot))), theme.meta)])
  }
  return rows
}
