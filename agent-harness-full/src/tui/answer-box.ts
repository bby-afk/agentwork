/**
 * 回答卡片：把一条 assistant 消息装进带标题的边框，和用户输入、提示块区分开。
 */

import { seg, segmentWidth, textWidth, theme, type Segment } from './ansi.ts'
import { renderMarkdown } from './markdown.ts'

/**
 * @param text - 模型回答的全文。
 * @param width - 终端宽度。
 * @param label - 标题栏文字，默认 `agent`。
 */
export function renderAnswerBox(text: string, width: number, label = 'agent'): Segment[][] {
  const inner = Math.max(4, width - 4)
  const left = `╭─ ${label} `
  const head = left + '─'.repeat(Math.max(0, width - textWidth(left) - 1)) + '╮'
  const rows: Segment[][] = [[seg(head, theme.border)]]
  for (const line of renderMarkdown(text, inner)) {
    const pad = Math.max(0, inner - segmentWidth(line))
    rows.push([seg('│ ', theme.border), ...line, seg(' '.repeat(pad), ''), seg(' │', theme.border)])
  }
  rows.push([seg(`╰${'─'.repeat(Math.max(0, width - 2))}╯`, theme.border)])
  return rows
}
