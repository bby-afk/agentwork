/**
 * 启动横幅：宽度自适应的品牌框，只在进入界面时显示一帧。
 */

import { seg, textWidth, theme, type Segment } from './ansi.ts'

/** 生成启动横幅的样式行。 */
export function renderBanner(width: number): Segment[][] {
  const inner = Math.max(4, width - 2)
  const line = (text: string, style: string): Segment[] => {
    const pad = Math.max(0, inner - 2 - textWidth(text))
    return [seg('│ ', theme.border), seg(text, style), seg(' '.repeat(pad), ''), seg(' │', theme.border)]
  }
  return [
    [seg(`╭${'─'.repeat(inner)}╮`, theme.border)],
    line('◆  agent-harness', theme.accent),
    line('   事件溯源 agent · /help 查看命令', theme.meta),
    [seg(`╰${'─'.repeat(inner)}╯`, theme.border)],
  ]
}
