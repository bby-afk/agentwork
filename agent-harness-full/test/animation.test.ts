import test from 'node:test'
import assert from 'node:assert/strict'

import { paint, segmentWidth, setTheme, themeNames } from '../src/tui/ansi.ts'
import { renderWelcome, type WelcomeInfo } from '../src/tui/welcome.ts'
import {
  BURST_TICKS,
  SCENE_PERIOD,
  SCENE_ROWS,
  burstProgress,
  renderCompactWelcome,
  renderDynamicWelcome,
  renderScene,
  renderCardScript,
  renderSceneTitle,
  sceneLevel,
} from '../src/tui/animation.ts'

const raw = (rows: readonly (readonly { readonly text: string }[])[]): string =>
  rows.map(row => row.map(part => part.text).join('')).join('\n')

const info: WelcomeInfo = {
  preset: 'standard',
  model: 'deepseek/deepseek-chat',
  tools: 4,
  themeName: 'dark',
  hints: '↵ 提问 · Ctrl+C 退出',
}

test('renderScene：固定 6 行，每行宽度恰好等于给定宽度', () => {
  for (const width of [16, 24, 40, 80]) {
    const rows = renderScene(width, 7)
    assert.equal(rows.length, SCENE_ROWS)
    for (const row of rows) assert.equal(segmentWidth(row), width)
  }
})

test('renderScene：同样的输入结果相同，tick 推进时画面变化', () => {
  assert.deepEqual(renderScene(40, 7), renderScene(40, 7))
  assert.notDeepEqual(renderScene(40, 7), renderScene(40, 8))
  assert.notDeepEqual(raw(renderScene(40, 7)), raw(renderScene(40, 7 + SCENE_PERIOD)))
})

test('机器人只在障碍逼近时起跳，障碍远离时落地', () => {
  const lines = (tick: number): string[] =>
    renderScene(40, tick).map(row => row.map(part => part.text).join(''))
  const face = 'o o'
  const ticks = Array.from({ length: SCENE_PERIOD }, (_, i) => i)
  // 脸在 y+2 行：跳起时在行 2，落地时在行 3。
  const airborne = ticks.find(tick => (lines(tick)[2] ?? '').includes(face))
  const grounded = ticks.find(tick => (lines(tick)[3] ?? '').includes(face))
  assert.ok(airborne !== undefined, '障碍逼近时机器人应该跳到顶部')
  const ground = lines(airborne)[6] ?? ''
  assert.ok(['▄▄', '▄▄▄', '▄█▄', '▄▀▄', '▲▲▲'].some(shape => ground.includes(shape)), '起跳时地面应有障碍')
  assert.ok(grounded !== undefined, '障碍远离时机器人应该落地')
  assert.ok((lines(grounded)[5] ?? '').split('█').length - 1 >= 2, '落地时应该看得到两条腿')
})

test('障碍形状轮转，画面上不只有一种障碍', () => {
  const shapes = ['▄▄', '▄▄▄', '▄█▄', '▄▀▄', '▲▲▲']
  const seen = new Set<string>()
  for (let tick = 0; tick < SCENE_PERIOD; tick += 1) {
    const ground = renderScene(40, tick).map(row => row.map(part => part.text).join(''))[6] ?? ''
    for (const shape of shapes) if (ground.includes(shape)) seen.add(shape)
  }
  assert.ok(seen.size >= 3, `障碍种类太少：${[...seen].join(',')}`)
})

test('高处横梁逼近时机器人下蹲，冲突区不再出现地面障碍', () => {
  const ticks = Array.from({ length: SCENE_PERIOD * 4 }, (_, i) => i)
  let crouchRows: string[] | undefined
  for (const tick of ticks) {
    const rows = renderScene(40, tick).map(row => row.map(part => part.text).join(''))
    if (
      (rows[1] ?? '').includes('▀▀▀')
      && (rows[3] ?? '').includes('▄███▄') // 整个人下移一行
      && (rows[4] ?? '').includes('o o')
      && (rows[5] ?? '').includes('▀███▀')
    ) {
      crouchRows = rows
      break
    }
  }
  assert.ok(crouchRows !== undefined, '横梁逼近时应该出现下蹲姿态')
  // 下蹲冲突区内不应该同时画地面障碍，避免跳/蹲两套判定打架。
  const nearGround = (crouchRows[6] ?? '').slice(3, 13)
  assert.equal(/[▄█▲]/.test(nearGround), false, `下蹲时脚下仍有障碍：${nearGround}`)
})

test('同一帧不会同时出现跳跃障碍与下蹲障碍', () => {
  for (let tick = 0; tick < SCENE_PERIOD * 4; tick += 1) {
    const rows = renderScene(40, tick).map(row => row.map(part => part.text).join(''))
    const overheadNear = (rows[1] ?? '').slice(0, 13).includes('▀▀▀')
    const groundNear = /[▄█▲]/.test((rows[6] ?? '').slice(3, 13))
    assert.ok(!(overheadNear && groundNear), `tick ${tick} 两种障碍同时出现`)
  }
})

test('sceneLevel：每个周期进一关', () => {
  assert.equal(sceneLevel(0), 1)
  assert.equal(sceneLevel(SCENE_PERIOD - 1), 1)
  assert.equal(sceneLevel(SCENE_PERIOD), 2)
  assert.ok(raw(renderScene(40, SCENE_PERIOD)).includes('LV 2'))
})

test('burst：发送反馈可见且到期后回到普通循环', () => {
  const idle = raw(renderScene(40, 2, null))
  const burst = raw(renderScene(40, 2, 0))
  assert.notEqual(idle, burst)
  assert.ok(burst.includes('✦'))
  assert.ok(burst.includes('CLEAR!'))
  assert.equal(burstProgress(0, 0), 0)
  assert.equal(burstProgress(BURST_TICKS - 1, 0), BURST_TICKS - 1)
  assert.equal(burstProgress(BURST_TICKS, 0), -1)
  assert.equal(burstProgress(0, null), -1)
  assert.deepEqual(renderScene(40, BURST_TICKS, 0), renderScene(40, BURST_TICKS, null))
})

test('renderWelcome 可选 scene：替换字标但不改变卡片行数', () => {
  const plain = renderWelcome(60, info)
  const dynamic = renderWelcome(60, info, renderScene(56, 0))
  assert.equal(plain.length, 16)
  assert.equal(dynamic.length, plain.length)
  assert.ok(raw(plain).includes('██████╔╝'))
  assert.equal(raw(dynamic).includes('██████╔╝'), false)
  assert.ok(raw(dynamic).includes('LV 1'))
  for (const row of dynamic) assert.ok(segmentWidth(row) <= 60)
})

test('renderDynamicWelcome：直接产出带动画的整卡', () => {
  const rows = renderDynamicWelcome(60, info, 3, null)
  assert.equal(rows.length, 16)
  for (const row of rows) assert.ok(segmentWidth(row) <= 60)
})

test('换主题不动动画布局，mono 不产生颜色码', () => {
  const widths = renderScene(40, 5).map(row => segmentWidth(row)).join(',')
  try {
    for (const name of themeNames) {
      setTheme(name)
      assert.equal(renderScene(40, 5).map(row => segmentWidth(row)).join(','), widths, name)
    }
    setTheme('mono')
    const painted = renderScene(40, 5).map(row => paint(row)).join('')
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(painted), false)
  } finally {
    setTheme('dark')
  }
})

test('renderCardScript：保存当前游标、绝对定位重绘整卡、不写换行', () => {
  const rows = renderWelcome(40, info, renderScene(36, 3))
  const script = renderCardScript(rows, paint)
  assert.ok(script.startsWith('\x1b7\x1b[H'))
  assert.equal(script.split('\x1b[2K').length - 1, rows.length)
  assert.ok(script.endsWith('\x1b8'))
  assert.equal(script.includes('\r\n'), false)
})

test('renderSceneTitle：压缩模式只占一行且不越界', () => {
  const row = renderSceneTitle(24, 0, 1)
  assert.ok(row.length > 0)
  assert.ok(segmentWidth(row) <= 24)
})

/** 紧凑卡里的 3 行场景；跳起时底行无身体，下蹲时顶行无头。 */
function compactScene(tick: number): string[] {
  return renderCompactWelcome(60, info, tick, null)
    .slice(1, 4)
    .map(row => row.map(part => part.text).join(''))
}

test('renderCompactWelcome：固定 6 行、宽度不越界，任何姿态都看得到眼睛', () => {
  for (const width of [20, 24, 40, 80]) {
    const rows = renderCompactWelcome(width, info, 0, null)
    assert.equal(rows.length, 6, `width=${width}`)
    for (const row of rows) assert.equal(segmentWidth(row), width)
  }
  for (let tick = 0; tick < SCENE_PERIOD; tick += 1) {
    assert.ok(compactScene(tick).some(row => row.includes('o o')), `tick ${tick} 应看得到机器人眼睛`)
  }
})

test('renderCompactWelcome：地面障碍逼近才跳，横梁逼近才蹲且不画冲突障碍', () => {
  const jumping: number[] = []
  const crouching: number[] = []
  for (let tick = 0; tick < SCENE_PERIOD * 3; tick += 1) {
    const scene = compactScene(tick)
    const top = scene[0] ?? ''
    const bottom = scene[2] ?? ''
    // 跳起时只有头脸、底行没有身体；下蹲时顶行没有头。
    if (!bottom.includes('███████') && !bottom.includes('▀█████▀')) jumping.push(tick)
    if (!top.includes('▀▄▄███▄')) crouching.push(tick)
    const groundNear = /[▄▲]/.test(bottom.slice(1, 13))
    const beamNear = /▀▀|▀█/.test(top.slice(1, 13))
    if (jumping.includes(tick)) assert.ok(groundNear, `tick ${tick} 跳起时身前应有地面障碍`)
    if (crouching.includes(tick)) {
      assert.ok(beamNear, `tick ${tick} 下蹲时身前应有横梁`)
      assert.equal(groundNear, false, `tick ${tick} 横梁逼近时不应同时画地面障碍`)
    }
  }
  assert.ok(jumping.length > 0, '应有地面障碍触发的跳跃')
  assert.ok(crouching.length > 0, '应有横梁触发的下蹲')
  // 姿态不是按 24 tick 固定轮转：同一相位在不同周期里看到的障碍不同，姿态也应不同。
  const poseOf = (tick: number): string => compactScene(tick).join('|')
  const phaseVaries = Array.from({ length: SCENE_PERIOD }, (_, phase) => phase).some(
    phase => poseOf(phase) !== poseOf(phase + SCENE_PERIOD),
  )
  assert.ok(phaseVaries, '同一相位在不同周期不应固定出同一姿态')
})

test('renderCompactWelcome：关卡、发送反馈、换主题宽度不变且 mono 无色', () => {
  assert.ok(raw(renderCompactWelcome(60, info, 0, null)).includes('LV 1'))
  assert.ok(raw(renderCompactWelcome(60, info, SCENE_PERIOD, null)).includes('LV 2'))
  assert.ok(raw(renderCompactWelcome(60, info, 2, 0)).includes('CLEAR!'))

  const widths = themeNames.map(() =>
    renderCompactWelcome(56, info, 3, null).map(row => segmentWidth(row)).join(','),
  )
  try {
    for (const name of themeNames) {
      setTheme(name)
      const got = renderCompactWelcome(56, info, 3, null).map(row => segmentWidth(row)).join(',')
      assert.equal(got, widths[themeNames.indexOf(name)])
    }
    setTheme('mono')
    const painted = renderCompactWelcome(56, info, 3, null).map(row => paint(row)).join('')
    assert.equal(/3[0-7]m|4[0-7]m|9[0-7]m|38;2|48;2/.test(painted), false)
  } finally {
    setTheme('dark')
  }
})
