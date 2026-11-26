import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'

import { runTui } from '../src/tui/app.ts'
import { createAppAgent, createMockClient, presets, restartAppAgent, switchAppPreset } from '../src/app/setup.ts'

/** 每个 draw() 都以 term.home 开头，用它统计帧数。 */
const countFrames = (output: string): number => output.split('\x1b[H').length - 1

test(
  'TUI 循环：空闲时持续重绘，发送后继续循环并切到紧凑卡片',
  { timeout: 10000 },
  async () => {
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (v: boolean) => void }
    stdin.isTTY = true
    stdin.setRawMode = () => {}

    let output = ''
    const stdout = new Writable({
      write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error) => void): void {
        output += chunk.toString()
        callback()
      },
    }) as Writable & { columns: number; rows: number }
    stdout.columns = 80
    stdout.rows = 24

    const done = runTui({
      stdin: stdin as unknown as NodeJS.ReadStream & { isTTY: boolean },
      stdout: stdout as unknown as NodeJS.WriteStream,
      makeClient: input => createMockClient(input),
      presets: { registry: presets(), switchTo: switchAppPreset, restart: restartAppAgent },
      agent: createAppAgent({ preset: 'minimal' }),
    })

    // 100ms 动画 ticker 标脏、60ms 轮询循环重绘；空闲时也应持续出帧。
    await new Promise(resolve => setTimeout(resolve, 500))
    const before = countFrames(output)
    assert.ok(before >= 2, `空闲时应该持续重绘，实际只画了 ${before} 帧`)
    assert.match(output, /运行信息/, '首屏应是完整卡片')

    // 发送一条消息（\r = 回车），burst 后必须回到普通循环。
    stdin.write('hi\r')
    await new Promise(resolve => setTimeout(resolve, 500))
    const after = countFrames(output)
    assert.ok(after > before, `发送后应继续循环，before=${before} after=${after}`)
    assert.match(output, /CLEAR!/, '发送时应播放一次反馈动画')
    assert.match(output, /\[o_o\]|\[-_-\]/, '发送后应切成带机器人表情的紧凑标题')

    stdin.write('/quit\r')
    assert.equal(await done, 0)
  },
)
