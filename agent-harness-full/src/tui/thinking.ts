/**
 * 思考动画：旋转指示 + 字数 + 耗时 + 最近一段思考，临时显示不进会话日志。
 */

import { clipSegments, seg, theme, type Segment } from './ansi.ts'

/** 旋转帧。 */
export const THINKING_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

/** 当前轮次思考状态的快照。 */
export interface ThinkingSnapshot {
  readonly text: string
  readonly startedAt: number
  readonly tools: number
  /** 轮次是否还在运行；结束后显示静态勾号，不再旋转。 */
  readonly active?: boolean
}

/** 毫秒耗时的紧凑写法。 */
function duration(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  return safe < 1000 ? `${safe}ms` : `${(safe / 1000).toFixed(1)}s`
}

/** 生成一帧思考动画。 */
export function renderThinkingLine(snapshot: ThinkingSnapshot, frame: number, width: number): Segment[] {
  const running = snapshot.active !== false
  const icon = running ? THINKING_FRAMES[frame % THINKING_FRAMES.length] ?? '⠋' : '✓'
  const markerStyle = running ? theme.thinking : theme.success
  const parts: Segment[] = [
    seg(` ${icon} `, markerStyle),
    seg('思考', markerStyle),
    seg(` ${snapshot.text.length} 字`, theme.meta),
    seg(` · ${duration(Date.now() - snapshot.startedAt)}`, theme.meta),
  ]
  if (snapshot.tools > 0) parts.push(seg(` · ${snapshot.tools} 个工具`, theme.meta))
  const tail = snapshot.text.replace(/\s+/g, ' ').slice(-60)
  if (tail.length > 0) parts.push(seg(` · ${tail}`, theme.quote))
  return clipSegments(parts, width)
}
