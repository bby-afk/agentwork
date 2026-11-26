import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'

import { runTui } from '../src/tui/app.ts'
import { createAppAgent, createMockClient, presets, restartAppAgent, switchAppPreset } from '../src/app/setup.ts'

test(
  'TUI 分层模式：无备用屏，问答只追加一次，发送后仍可继续',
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

    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(output.includes('\x1b[?1049'), false, '分层模式不应进入备用屏')
    assert.match(output, /╭─/, '应打印欢迎卡边框')
    assert.match(output, /运行信息/, '欢迎卡应包含运行信息')
    assert.equal(output.split('agent-harness TUI').length - 1, 1, '启动提示只应追加一次')

    stdin.write('hi\r')
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(output.split('针对「hi」').length - 1, 1, '同一条回答不应被每帧重复写入')

    stdin.write('/quit\r')
    assert.equal(await done, 0)
  },
)
