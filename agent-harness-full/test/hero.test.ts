import test from 'node:test'
import assert from 'node:assert/strict'

import { paint, segmentWidth, setTheme, theme, themeNames } from '../src/tui/ansi.ts'
import {
  COCKPIT_ROWS,
  renderArcadeSplash,
  renderCockpitWelcome,
} from '../src/tui/hero.ts'
import type { WelcomeInfo } from '../src/tui/welcome.ts'

const info: WelcomeInfo = {
  preset: 'standard',
  model: 'deepseek/deepseek-chat',
  tools: 8,
  themeName: 'dark',
  cwd: '~/agent-harness',
  session: 'a1b2c3d4',
  hints: '↵ 提问 · /help 命令',
}

test('renderCockpitWelcome：18 行双栏，宽 100 每行恰好 100 列', () => {
  const rows = renderCockpitWelcome(100, info, 3, null)
  assert.equal(rows.length, COCKPIT_ROWS)
  for (const row of rows) assert.equal(segmentWidth(row), 100)

  const raw = rows.map(row => row.map(part => part.text).join('')).join('\n')
  for (const text of ['C H I C K E N   F R A M E', 'PRESET', 'MODEL', 'TOOLS', 'THEME', 'SESSION', 'DIR', 'STATUS', 'a1b2c3d4']) {
    assert.ok(raw.includes(text), `指挥舱缺少 ${text}`)
  }
  assert.ok(rows.some(row => paint(row).includes(theme.accent)))
})

test('renderCockpitWelcome：宽 84 也不越界，长模型名被裁剪', () => {
  const long = { ...info, model: 'deepseek/' + 'x'.repeat(120) }
  const rows = renderCockpitWelcome(84, long, 0, null)
  assert.equal(rows.length, COCKPIT_ROWS)
  for (const row of rows) assert.ok(segmentWidth(row) <= 84)
  assert.ok(rows.map(row => row.map(part => part.text).join('')).join('\n').includes('…'))
})

test('renderCockpitWelcome：换主题不改布局，mono 不产生颜色码', () => {
  const widths = renderCockpitWelcome(100, info, 1, null).map(row => segmentWidth(row)).join(',')
  try {
    for (const name of themeNames) {
      setTheme(name)
      assert.equal(
        renderCockpitWelcome(100, info, 1, null).map(row => segmentWidth(row)).join(','),
        widths,
        name,
      )
    }
    setTheme('mono')
    const painted = renderCockpitWelcome(90, info, 1, null).map(row => paint(row)).join('')
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(painted), false)
  } finally {
    setTheme('dark')
  }
})

test('renderArcadeSplash：指定宽高被填满，内容包含标题与入口提示', () => {
  const rows = renderArcadeSplash(100, 30, info, 6, 2)
  assert.equal(rows.length, 30)
  for (const row of rows) assert.equal(segmentWidth(row), 100)

  const raw = rows.map(row => row.map(part => part.text).join('')).join('\n')
  for (const text of ['C H I C K E N   F R A M E', '1UP', 'SCORE', 'PRESET', 'ENTER', 'ESC']) {
    assert.ok(raw.includes(text), `启动页缺少 ${text}`)
  }
  assert.ok(rows.some(row => paint(row).includes(theme.border)))
})

test('renderArcadeSplash：64×20 的最小画布也恰好填满', () => {
  const rows = renderArcadeSplash(64, 20, info, 0, null)
  assert.equal(rows.length, 20)
  for (const row of rows) assert.equal(segmentWidth(row), 64)
})
