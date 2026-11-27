import test from 'node:test'
import assert from 'node:assert/strict'

import { paint, paintPlain, segmentWidth, setTheme, themeNames } from '../src/tui/ansi.ts'
import { renderComposer, renderComposerInitial, renderComposerScript, type ComposerState } from '../src/tui/composer.ts'
import { BRAND } from '../src/tui/welcome.ts'

const base: ComposerState = {
  input: '',
  caret: 0,
  preset: 'standard',
  model: 'deepseek-chat',
  busy: false,
  note: '就绪',
  tool: null,
  thinkingText: '',
  thinkingStartedAt: 0,
  queueLength: 0,
  usage: { inputTokens: 0, outputTokens: 0 },
  frame: 0,
}

test('renderComposer：3 行称号、品牌、占位符与队列', () => {
  const frame = renderComposer(80, base)
  for (const row of [frame.top, frame.input, frame.bottom]) assert.equal(segmentWidth(row), 80)
  assert.equal(frame.caretColumn, 4)

  const raw = [frame.top, frame.input, frame.bottom].map(row => paintPlain(row)).join('\n')
  for (const text of [BRAND, 'standard', 'deepseek-chat', '就绪', '输入问题', '0 待处理']) {
    assert.ok(raw.includes(text), `输入框缺少 ${text}`)
  }
  assert.match(paintPlain(frame.top), /^╭─/u)
  assert.match(paintPlain(frame.bottom), /^╰─/u)
})

test('renderComposer：长输入以光标为中心滚动，光标始终在框内', () => {
  const input = '甲乙丙丁戊己庚辛壬癸'.repeat(8)
  const frame = renderComposer(40, { ...base, input, caret: [...input].length })
  assert.equal(segmentWidth(frame.input), 40)
  assert.ok(frame.caretColumn < 40)
  const raw = paintPlain(frame.input)
  assert.ok(raw.includes('…'), '长输入应出现左侧省略')
  assert.ok(raw.includes('癸'), '光标附近的尾部字符应可见')
})

test('renderComposer：思考中把思考流摘要放进底栏', () => {
  const frame = renderComposer(80, {
    ...base,
    busy: true,
    thinkingText: '先确认模型版本，再查发布日期',
    thinkingStartedAt: Date.now() - 1200,
    frame: 3,
  })
  const top = paintPlain(frame.top)
  const bottom = paintPlain(frame.bottom)
  assert.ok(top.includes('思考中'))
  assert.ok(bottom.includes('思考'))
  assert.ok(bottom.includes('先确认模型版本'))
})

test('renderComposer：usage 出现在顶栏，工具调用显示工具名', () => {
  const frame = renderComposer(80, {
    ...base,
    busy: true,
    tool: 'web-search',
    usage: { inputTokens: 1280, outputTokens: 320 },
  })
  const raw = paintPlain(frame.top)
  assert.ok(raw.includes('web-search'))
  assert.ok(raw.includes('↑1280 ↓320'))
})

test('renderComposer：换主题不改宽度，mono 无颜色码', () => {
  try {
    for (const name of themeNames) {
      setTheme(name)
      const frame = renderComposer(72, base)
      for (const row of [frame.top, frame.input, frame.bottom]) assert.equal(segmentWidth(row), 72, name)
    }
    setTheme('mono')
    const frame = renderComposer(72, base)
    const painted = [frame.top, frame.input, frame.bottom].map(row => paint(row)).join('')
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(painted), false)
  } finally {
    setTheme('dark')
  }
})

test('renderComposerInitial / Script：先画 3 行再回到输入行', () => {
  const frame = renderComposer(60, { ...base, input: 'hi', caret: 2 })
  const initial = renderComposerInitial(frame, segments => paintPlain(segments))
  const update = renderComposerScript(frame, segments => paintPlain(segments))
  assert.ok(initial.includes('\x1b[1B'))
  assert.ok(initial.includes('\x1b[1A'))
  assert.ok(update.startsWith('\x1b7\x1b[1A'))
  assert.ok(update.endsWith(`\x1b[${frame.caretColumn}C`))
})
