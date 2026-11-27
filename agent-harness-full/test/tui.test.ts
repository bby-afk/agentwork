import test from 'node:test'
import assert from 'node:assert/strict'

import type { SessionEvent } from '../src/index.ts'
import {
  clipSegments,
  currentTheme,
  paint,
  paintPlain,
  seg,
  segmentWidth,
  setTheme,
  textWidth,
  theme,
  themeNames,
  themeRoster,
  themes,
  wrapSegments,
} from '../src/tui/ansi.ts'
import { parseInline, renderMarkdown } from '../src/tui/markdown.ts'
import { renderAnswerBox } from '../src/tui/answer-box.ts'
import {
  LOGO_MIN_WIDTH,
  WELCOME_LOGO,
  renderLogo,
  renderWelcome,
  type WelcomeInfo,
} from '../src/tui/welcome.ts'
import { THINKING_FRAMES, renderThinkingLine } from '../src/tui/thinking.ts'
import { entryLines, formatMs, parseKeys, thinkingPanelRow, toolRow } from '../src/tui/app.ts'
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

test('renderMarkdown：标题、列表、代码块加框、引用都带样式', () => {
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
  // 引用块用 ▎ 竖线，正文字色走 quote（无样式的段被换成 quote 样式）。
  const quote = painted.find(line => line.includes('引用一句')) ?? ''
  assert.ok(quote.includes('▎') && quote.includes(theme.quote), quote)
  // 代码块整块加框：顶栏带语言名，正文左右竖线，底栏封口。
  assert.ok(painted.some(line => line.includes('╭─ json') && line.includes('╮')), painted.join('\n'))
  assert.ok(painted.some(line => line.includes(theme.code) && line.includes('"ok"')))
  assert.ok(painted.some(line => line.includes('╰') && line.includes('╯')), painted.join('\n'))
  assert.equal(painted.some(line => line.includes('```')), false, '围栏符号不该再出现在屏幕上')
  for (const line of lines) assert.ok(segmentWidth(line) <= 60)
})

test('renderMarkdown：代码块未闭合也照常成框，不吞掉内容', () => {
  const lines = renderMarkdown('前文\n```sh\nnpm test', 24).map(line => paint(line))
  assert.ok(lines.some(line => line.includes('╭─ sh')))
  assert.ok(lines.some(line => line.includes('npm test')))
  assert.ok(lines.some(line => line.includes('╯')))
})

test('renderMarkdown：框的每一行都占满整宽，缩进只砍公共部分', () => {
  const width = 50
  const source = [
    '```java',
    '    public class Hello {',
    '        if (a) {',
    '            b()',
    '        }',
    '    }',
    '```',
  ].join('\n')
  const rows = renderMarkdown(source, width)
  const text = (line: (typeof rows)[number]): string => line.map(s => s.text).join('')
  const boxed = rows.filter(line => /^[╭│╰]/.test(text(line)))

  // 顶栏、正文、底栏必须同宽，否则右边界参差一列。
  assert.equal(boxed.length, 7)
  for (const line of boxed) assert.equal(segmentWidth(line), width, JSON.stringify(text(line)))

  const inner = boxed
    .filter(line => text(line).startsWith('│'))
    .map(line => text(line).replace(/^│ /, '').replace(/│$/, '').trimEnd())
  assert.equal(inner[0], 'public class Hello {')
  assert.equal(inner[2], '        b()', '相对缩进要保留，只能砍掉 4 空格公共缩进')
  assert.equal(inner[4], '}')
})

test('parseKeys：控制键、转义序列与普通文本各自成键', () => {
  assert.deepEqual(parseKeys('\r'), [{ name: 'enter' }])
  assert.deepEqual(parseKeys('\x7f'), [{ name: 'backspace' }])
  assert.deepEqual(parseKeys('\x03'), [{ name: 'ctrl-c' }])
  assert.deepEqual(parseKeys('\x04'), [{ name: 'ctrl-d' }])
  assert.deepEqual(parseKeys('\x1b'), [{ name: 'escape' }])
  assert.deepEqual(parseKeys('\x1b[A'), [{ name: 'up' }])
  assert.deepEqual(parseKeys('\x1b[5~'), [{ name: 'pageup' }])
  assert.deepEqual(parseKeys('\x1bOA'), [{ name: 'up' }])
  assert.deepEqual(parseKeys('\x1bOB'), [{ name: 'down' }])
  assert.deepEqual(parseKeys('\x1bOC'), [{ name: 'right' }])
  assert.deepEqual(parseKeys('\x1bOD'), [{ name: 'left' }])
  assert.deepEqual(parseKeys('\x1b[999X'), [{ name: 'ignore' }])
  assert.deepEqual(parseKeys('中a'), [{ name: 'text', chars: '中a' }])
  assert.deepEqual(parseKeys('a\rb\x1b[C'), [
    { name: 'text', chars: 'a' },
    { name: 'enter' },
    { name: 'text', chars: 'b' },
    { name: 'right' },
  ])
})

test('thinkingPanelRow：思考面板一行显示，超宽裁剪且不换行', () => {
  const row = thinkingPanelRow('模型在想\n这个问题', 30)
  const raw = row.map(part => part.text).join('')
  assert.ok(raw.includes('[思考]'))
  assert.ok(raw.includes('模型在想 这个问题'))
  assert.ok(segmentWidth(row) <= 30)

  const clipped = thinkingPanelRow('很长很长很长很长很长很长的思考内容', 16)
  assert.ok(segmentWidth(clipped) <= 16)
})

const welcomeInfo: WelcomeInfo = {
  preset: 'standard',
  model: 'deepseek/deepseek-chat',
  tools: 24,
  themeName: 'dark',
  hints: '↵ 提问 · /help 命令 · Ctrl+C 退出',
}

test('renderWelcome：欢迎卡内容齐全，边框完整且宽度自适应', () => {
  const rows = renderWelcome(60, welcomeInfo)
  const lines = rows.map(row => row.map(part => part.text).join(''))
  const raw = lines.join('\n')
  for (const text of [
    'honeydew chicken frame', '事件溯源 agent', '运行信息', '按键',
    'standard', 'deepseek/deepseek-chat', '24 个', 'dark', 'Ctrl+C 退出',
  ]) {
    assert.ok(raw.includes(text), `欢迎卡缺少 ${text}`)
  }
  assert.ok(lines[0]?.startsWith('╭'))
  assert.ok(lines.at(-1)?.startsWith('╰'))
  for (const row of rows) assert.ok(segmentWidth(row) <= 60)
  assert.ok(rows.some(row => paint(row).includes(theme.brand)))
})

test('renderLogo：窄屏退回单行标题，宽屏返回艺术字', () => {
  assert.deepEqual(renderLogo(20), ['◆  honeydew'])
  assert.deepEqual(renderLogo(LOGO_MIN_WIDTH - 1), ['◆  honeydew chicken frame'])
  assert.deepEqual(renderLogo(LOGO_MIN_WIDTH), [...WELCOME_LOGO])
  assert.equal(renderLogo(60).length, WELCOME_LOGO.length)
  for (const line of WELCOME_LOGO) assert.ok(textWidth(line) <= LOGO_MIN_WIDTH - 4)
  const narrow = renderWelcome(24, welcomeInfo).map(row => row.map(part => part.text).join('')).join('\n')
  assert.ok(narrow.includes('◆  honeydew'))
})

test('renderWelcome：超长字段与窄终端绝不越界，超出部分用省略号', () => {
  const info: WelcomeInfo = { ...welcomeInfo, model: 'a'.repeat(200), cwd: '/very/long/path'.repeat(10) }
  const rows = renderWelcome(24, info)
  const raw = rows.map(row => row.map(part => part.text).join('')).join('\n')
  for (const row of rows) assert.ok(segmentWidth(row) <= 24)
  assert.ok(raw.includes('…'))
})

test('换主题不动欢迎卡布局，mono 不产生颜色码', () => {
  const widths = renderWelcome(56, welcomeInfo).map(row => segmentWidth(row)).join(',')
  try {
    for (const name of themeNames) {
      setTheme(name)
      assert.equal(renderWelcome(56, welcomeInfo).map(row => segmentWidth(row)).join(','), widths, name)
    }
    setTheme('mono')
    const painted = renderWelcome(56, welcomeInfo).map(row => paint(row)).join('')
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(painted), false)
  } finally {
    setTheme('dark')
  }
})

test('paintPlain：完全不产生 SGR 转义', () => {
  assert.equal(paintPlain([seg('你好', theme.accent), seg('x')]), '你好x')
  assert.equal(paintPlain(renderWelcome(50, welcomeInfo)[0] ?? []).includes('\x1b['), false)
})

test('renderAnswerBox：回答用强调行分界，不再套外框，保留 markdown 与页脚', () => {
  const rows = renderAnswerBox('你好 **世界**\n- 第一项', 40, 'agent', '500 ms · ↑10 ↓3 tok')
  const raw = rows.map(row => row.map(part => part.text).join(''))
  assert.ok(raw[0]?.startsWith('── agent'))
  assert.ok(raw.at(-1)?.startsWith('── 500 ms · ↑10 ↓3 tok'))
  assert.ok(raw.some(line => line.includes('你好 世界')))
  for (const row of rows) assert.ok(segmentWidth(row) <= 40)
  assert.ok(!/[╭╮╰│]/.test(raw[0] ?? ''), '回答头部不应再有外框')
  // 代码块自己的框仍由 markdown 画，属于内容层次，不能一起去掉。
  const fenced = renderAnswerBox('```json\n{}\n```', 40).map(row => row.map(part => part.text).join(''))
  assert.ok(fenced.some(line => line.includes('╭─ json')))
})

test('renderThinkingLine：旋转帧、字数与耗时，超宽裁剪', () => {
  const line = renderThinkingLine(
    { text: '正在分析模型配置', startedAt: Date.now() - 1500, tools: 2 },
    2,
    50,
  )
  const raw = line.map(part => part.text).join('')
  assert.ok(raw.includes(THINKING_FRAMES[2] ?? ''))
  assert.ok(raw.includes('思考'))
  assert.ok(raw.includes('2 个工具'))
  assert.ok(segmentWidth(line) <= 50)

  const clipped = renderThinkingLine({ text: '很长的思考'.repeat(20), startedAt: Date.now(), tools: 0 }, 0, 24)
  assert.ok(segmentWidth(clipped) <= 24)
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
  const projector = new TranscriptProjector({ showTools: true })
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
        content: [{ type: 'text', text: '来源=deepseek，命中 3 条：\n1. DeepSeek-V4.1-Flash' }],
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
  const projector = new TranscriptProjector({ showTools: true })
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

test('TranscriptProjector：默认隐藏工具过程，只投影问答', () => {
  const projector = new TranscriptProjector()
  projector.apply([
    fakeEvent('user/message', 0, 1000, {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: '查一下 DeepSeek 最新模型' }],
      source: { kind: 'user' },
    }),
    fakeEvent('tool/call', 1, 1100, { turn: 1, step: 1, callId: 'c1', name: 'fetch_page', arguments: '{"url":"x"}' }),
    fakeEvent('tool/result', 2, 1500, {
      turn: 1,
      step: 1,
      message: {
        id: 't1',
        role: 'tool',
        toolCallId: 'c1',
        isError: false,
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: '抓到的正文' }],
      },
    }),
    fakeEvent('assistant/message', 3, 1600, {
      turn: 1,
      step: 2,
      message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '这是最终回答。' }] },
    }),
  ])

  const entries = projector.entries()
  assert.equal(entries.filter(entry => entry.kind === 'tool').length, 0)
  assert.equal(projector.runningTools(), 0)
  assert.deepEqual(
    entries.map(entry => entry.kind),
    ['user', 'answer'],
  )
  const rows = entryLines(entries, 80, 1700).join('\n')
  assert.ok(rows.includes('这是最终回答。'))
  assert.equal(rows.includes('fetch_page'), false)
  assert.equal(rows.includes('抓到的正文'), false)
  assert.equal(rows.includes('●'), false)
  assert.equal(rows.includes('▶'), false)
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

test('themes：全部主题的语义位对齐，mono 里不许出现颜色码', () => {
  const keys = Object.keys(themes.dark).sort()
  assert.deepEqual(themeNames, ['dark', 'light', 'mono', 'nord', 'dracula', 'solarized', 'github'])
  for (const name of themeNames) {
    assert.deepEqual(Object.keys(themes[name]).sort(), keys, `${name} 与 dark 的语义位不一致`)
  }
  for (const [key, style] of Object.entries(themes.mono)) {
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(style), false, `mono.${key} 出现了颜色：${style}`)
  }
})

test('themeRoster：名册按固定列宽对齐，并标出当前主题', () => {
  const lines = themeRoster().split('\n')
  assert.equal(lines.length, themeNames.length)
  for (const line of lines) {
    assert.equal(line.slice(0, 2), '  ')
    assert.ok(line[2] === '*' || line[2] === ' ')
    assert.equal(line[3], ' ')
    assert.equal(line[14], ' ', `说明列未对齐：${line}`)
    assert.ok((line[15] ?? '').length > 0)
  }
  assert.ok(lines.some(line => line.startsWith('  * dark')))
})

test('setTheme：就地改写 theme，导入过它的渲染代码下一帧跟着变', () => {
  assert.equal(currentTheme(), 'dark')
  const userStyle = theme.user
  try {
    setTheme('light')
    assert.equal(currentTheme(), 'light')
    assert.notEqual(theme.user, userStyle)
  } finally {
    setTheme('dark')
  }
  assert.equal(currentTheme(), 'dark')
  assert.equal(theme.user, userStyle)
})

test('换主题不动布局：同一段回答在所有主题下每行宽度一致', () => {
  const source = ['## 标题', '', '- 项目一', '```json', '{"ok": true}', '```'].join('\n')
  const widths = renderMarkdown(source, 40).map(line => segmentWidth(line)).join(',')
  try {
    for (const name of themeNames) {
      setTheme(name)
      assert.equal(renderMarkdown(source, 40).map(line => segmentWidth(line)).join(','), widths, name)
    }
  } finally {
    setTheme('dark')
  }
})

test('toolRow：完成行的耗时右对齐成列，超长名称也不会挤掉耗时', () => {
  const done = {
    kind: 'tool',
    callId: 'c1',
    name: 'web-search',
    args: '{"query":"x"}',
    startedAt: 1000,
    endedAt: 1388,
    isError: false,
    summary: '',
  } as const
  const row = toolRow(done, 1500, 40)
  assert.equal(segmentWidth(row), 40, paint(row))
  assert.equal(row.at(-1)?.text, '388 ms')
  assert.equal(row.at(-2)?.text.trim().length, 0, '耗时前面必须是补齐用的空格')

  const longName = { ...done, name: '一个非常长的工具名称用来验证裁剪不会把耗时挤掉' }
  const narrow = toolRow(longName, 1500, 24)
  assert.ok(segmentWidth(narrow) <= 24, paint(narrow))
  assert.equal(narrow.at(-1)?.text, '388 ms')

  const running = toolRow({ ...done, endedAt: null }, 1500, 40)
  assert.equal(running.some(part => part.text.includes('ms')), false, '运行中的行不该有耗时')
  assert.ok(paint(running).includes('●'))
})

test('entryLines：命令输出走提示块，失败的工具摘要整行标红', () => {
  const rows = entryLines(
    [
      { kind: 'notice', text: '第一行\n第二行' },
      {
        kind: 'tool',
        callId: 'c2',
        name: 'fetch_page',
        args: '',
        startedAt: 0,
        endedAt: 10,
        isError: true,
        summary: '工具执行失败：ENOTFOUND',
      },
    ],
    60,
    20,
  )
  assert.ok(rows.some(row => row.includes('▎') && row.includes('第一行')), rows.join('\n'))
  assert.ok(rows.some(row => row.includes('▎') && row.includes('第二行')), rows.join('\n'))
  const failed = rows.find(row => row.includes('ENOTFOUND')) ?? ''
  assert.ok(failed.includes('↳') && failed.includes(theme.error), failed)
})

test('TranscriptProjector：追加式工具活动只报告当前工具，完成后追加单行摘要', () => {
  const projector = new TranscriptProjector({ showToolActivity: true })
  projector.apply([
    fakeEvent('turn/start', 0, 1000, { turn: 1 }),
    fakeEvent('user/message', 1, 1001, { id: 'u', role: 'user', content: [{ type: 'text', text: '查一下' }] }),
    fakeEvent('tool/call', 2, 1150, {
      turn: 1, step: 1, callId: 'c1', name: 'web-search', arguments: '{"query":"热门短剧"}',
    }),
  ])
  assert.equal(projector.currentTool(), 'web-search')
  assert.equal(projector.entries().length, 1, '工具执行中不应写入任何条目')

  projector.apply([
    fakeEvent('tool/result', 3, 1538, {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '一堆结果正文' }] },
    }),
  ])
  assert.equal(projector.currentTool(), null)
  const entries = projector.entries()
  assert.equal(entries.length, 2)
  assert.equal(entries[1]?.kind, 'tool')
  const rows = entryLines(entries, 60, 2000)
  assert.ok(rows.some(row => row.includes('web-search') && row.includes('388 ms') && row.includes('▶')), rows.join('\n'))
  assert.equal(rows.some(row => row.includes('热门短剧') || row.includes('一堆结果正文')), false, '摘要不应含参数或结果正文')
})

test('TranscriptProjector：回答记录耗时与 token，元信息来自事件', () => {
  const projector = new TranscriptProjector()
  projector.apply([
    fakeEvent('turn/start', 0, 1000, { turn: 1 }),
    fakeEvent('assistant/message', 1, 1500, {
      turn: 1, step: 1,
      message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: '回答正文' }] },
      usage: { inputTokens: 10, outputTokens: 3 },
    }),
  ])
  const entry = projector.entries()[0]
  assert.equal(entry?.kind, 'answer')
  if (entry?.kind !== 'answer') return
  assert.equal(entry.elapsedMs, 500)
  assert.deepEqual(entry.usage, { inputTokens: 10, outputTokens: 3 })
  const rows = entryLines([entry], 60, 2000)
  assert.ok(rows.some(row => row.includes('500 ms') && row.includes('↑10 ↓3 tok')), rows.join('\n'))
})
