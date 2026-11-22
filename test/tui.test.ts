import test from 'node:test'
import assert from 'node:assert/strict'

import type { SessionEvent } from '../src/index.ts'
import { clipSegments, paint, seg, segmentWidth, textWidth, wrapSegments, theme } from '../src/tui/ansi.ts'
import { parseInline, renderMarkdown } from '../src/tui/markdown.ts'
import { entryLines, formatMs, parseKeys } from '../src/tui/app.ts'
import { TranscriptProjector } from '../src/tui/transcript.ts'

test('textWidth：东亚字符占两格，组合符号不占格', () => {
  assert.equal(textWidth('abc'), 3)
  assert.equal(textWidth('中文'), 4)
  assert.equal(textWidth('a中b'), 4)
  assert.equal(textWidth('é'), 1)
  assert.equal(textWidth('，。'), 4)
})

test('wrapSegments：中文按字折行，英文按词折行且不丢颜色', () => {
  const lines = wrapSegments([seg('深度求索发布新模型', theme.bold)], 8)
  assert.equal(lines.length, 3)
  assert.equal(paint(lines[0] ?? []).includes(theme.bold), true)
  assert.equal(segmentWidth(lines[0] ?? []), 8)

  const words = wrapSegments([seg('hello world again')], 12)
  assert.deepEqual(
    words.map(line => paint(line).trimEnd()),
    ['hello world', 'again'],
  )
})

test('wrapSegments：超长不可断字符串硬切，不越界', () => {
  const url = 'https://example.com/a/very/long/path/that/keeps/going'
  const lines = wrapSegments([seg(url)], 20)
  for (const line of lines) assert.ok(segmentWidth(line) <= 20)
  assert.equal(lines.map(line => paint(line)).join(''), url)
})

test('clipSegments：超宽截断加省略号，总宽不越界', () => {
  const clipped = clipSegments([seg('一段很长的中文回答内容', theme.meta)], 10)
  // 东亚字占两格，留不满最后一格时宁可少一格也不能超宽。
  assert.ok(segmentWidth(clipped) <= 10)
  assert.equal(segmentWidth(clipped), 9)
  assert.equal(paint(clipped).endsWith(`${theme.meta}…${theme.reset}`), true)
  assert.equal(segmentWidth(clipSegments([seg('短')], 10)), 2)
})

test('parseInline：加粗、行内代码、链接与裸链接分别上色', () => {
  const bold = parseInline('这是 **重点** 内容')
  assert.deepEqual(
    bold.map(s => [s.text, s.style] as const),
    [
      ['这是 ', ''],
      ['重点', theme.bold],
      [' 内容', ''],
    ],
  )

  const link = parseInline('[官方文档](https://api-docs.deepseek.com)')
  assert.equal(link[0]?.text, '官方文档')
  assert.equal(link[0]?.style, theme.link)
  assert.equal(link[1]?.text, ' https://api-docs.deepseek.com')
  assert.equal(link[1]?.style, theme.meta)

  const bare = parseInline('见 https://a.cn/x 页面')
  assert.equal(bare[1]?.text, 'https://a.cn/x')
  assert.equal(parseInline('`code`')[0]?.style, theme.code)
})

test('renderMarkdown：标题、列表、代码围栏、引用都带样式', () => {
  const source = [
    '## 结论',
    '',
    '- 第一项',
    '1. 有序项',
    '',
    '> 引用一句',
    '',
    '```json',
    '{"ok": true}',
    '```',
  ].join('\n')
  const lines = renderMarkdown(source, 60)
  const painted = lines.map(line => paint(line))

  assert.ok(painted.some(line => line.includes(theme.heading) && line.includes('结论')))
  assert.ok(painted.some(line => line.includes('•')))
  assert.ok(painted.some(line => line.includes('1.')))
  assert.ok(painted.some(line => line.includes('│')))
  assert.ok(painted.some(line => line.includes(theme.code) && line.includes('"ok"')))
  for (const line of lines) assert.ok(segmentWidth(line) <= 60)
})

test('parseKeys：控制键、转义序列与普通文本各自成键', () => {
  assert.deepEqual(parseKeys('\r'), [{ name: 'enter' }])
  assert.deepEqual(parseKeys('\x7f'), [{ name: 'backspace' }])
  assert.deepEqual(parseKeys('\x03'), [{ name: 'ctrl-c' }])
  assert.deepEqual(parseKeys('\x04'), [{ name: 'ctrl-d' }])
  assert.deepEqual(parseKeys('\x1b'), [{ name: 'escape' }])
  assert.deepEqual(parseKeys('\x1b[A'), [{ name: 'up' }])
  assert.deepEqual(parseKeys('\x1b[5~'), [{ name: 'pageup' }])
  assert.deepEqual(parseKeys('\x1bOA'), [{ name: 'home' }])
  assert.deepEqual(parseKeys('\x1b[999X'), [{ name: 'ignore' }])
  assert.deepEqual(parseKeys('中a'), [{ name: 'text', chars: '中a' }])
  assert.deepEqual(parseKeys('a\rb\x1b[C'), [
    { name: 'text', chars: 'a' },
    { name: 'enter' },
    { name: 'text', chars: 'b' },
    { name: 'right' },
  ])
})

test('formatMs：毫秒与秒两档', () => {
  assert.equal(formatMs(388), '388 ms')
  assert.equal(formatMs(1500), '1.5 s')
  assert.equal(formatMs(-5), '0 ms')
})

/** 造一条事件：TUI 只认 {type, seq, time, data} 这个最小形状。 */
function fakeEvent(type: string, seq: number, time: number, data: unknown): SessionEvent {
  return { type, seq, time, data } as unknown as SessionEvent
}

test('TranscriptProjector：tool/call 先行成运行中，tool/result 补齐耗时', () => {
  const projector = new TranscriptProjector()
  projector.apply([
    fakeEvent('user/message', 0, 1000, {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: '查一下 DeepSeek 最新模型' }],
      source: { kind: 'user' },
    }),
    fakeEvent('assistant/message', 1, 1100, {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'web-search', arguments: '{"query":"DeepSeek"}' }],
      },
    }),
    fakeEvent('tool/call', 2, 1150, { turn: 1, step: 1, callId: 'c1', name: 'web-search', arguments: '{"query":"DeepSeek"}' }),
  ])

  const running = projector.entries().filter(entry => entry.kind === 'tool')
  assert.equal(running.length, 1)
  assert.equal(projector.runningTools(), 1)
  const before = entryLines(projector.entries(), 80, 1400).join('\n')
  assert.ok(before.includes('●'))
  assert.ok(before.includes('web-search'))
  assert.equal(before.includes('ms'), false)

  projector.apply([
    fakeEvent('tool/result', 3, 1538, {
      turn: 1,
      step: 1,
      message: {
        id: 't1',
        role: 'tool',
        toolCallId: 'c1',
        isError: false,
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: '来源=bing，命中 3 条：\n1. DeepSeek-V4.1-Flash' }],
      },
    }),
  ])

  assert.equal(projector.runningTools(), 0)
  const after = entryLines(projector.entries(), 80, 1600).join('\n')
  assert.ok(after.includes('▶'))
  assert.ok(after.includes('388 ms'), after)
  assert.ok(after.includes('命中 3 条'))

  // 消息投影只应看到文本块，工具调用不产出回答条目。
  const answers = projector.entries().filter(entry => entry.kind === 'answer')
  assert.equal(answers.length, 0)
})

test('TranscriptProjector：失败结果标红，纯文本回复成 answer', () => {
  const projector = new TranscriptProjector()
  projector.apply([
    fakeEvent('tool/call', 0, 100, { turn: 1, step: 1, callId: 'c9', name: 'fetch_page', arguments: '{"url":"x"}' }),
    fakeEvent('tool/result', 1, 250, {
      turn: 1,
      step: 1,
      message: {
        id: 't9',
        role: 'tool',
        toolCallId: 'c9',
        isError: true,
        source: { kind: 'tool', callId: 'c9' },
        content: [{ type: 'text', text: '工具执行失败：ENOTFOUND' }],
      },
    }),
    fakeEvent('assistant/message', 2, 300, {
      turn: 1,
      step: 2,
      message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '来源抓不到。' }] },
    }),
  ])

  const rows = entryLines(projector.entries(), 80, 400)
  assert.ok(rows.some(row => row.includes('▶') && row.includes(theme.toolError)))
  assert.ok(rows.some(row => row.includes('ENOTFOUND')))
  assert.ok(rows.some(row => row.includes('来源抓不到')))
  assert.equal(projector.runningTools(), 0)
})

test('TranscriptProjector：clear 后重新投影，不会留下旧会话的行', () => {
  const projector = new TranscriptProjector()
  projector.apply([
    fakeEvent('user/message', 0, 1, { id: 'u', role: 'user', content: [{ type: 'text', text: '旧问题' }], source: { kind: 'user' } }),
  ])
  projector.pushNotice('提示')
  assert.equal(projector.entries().length, 2)
  projector.clear()
  assert.equal(projector.entries().length, 0)
  assert.equal(entryLines(projector.entries(), 40, 1).length, 0)
})
