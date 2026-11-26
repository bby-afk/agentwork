import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'

import { runTui } from '../src/tui/app.ts'
import { createAppAgent, createMockClient, presets, restartAppAgent, switchAppPreset } from '../src/app/setup.ts'
import { newMessageId, textBlock, type ChatClient } from '../src/index.ts'

/** 去掉 SGR/光标序列，只留可见文本，便于断言跨样式的连续文字。 */
const visible = (text: string): string =>
  text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b[78]/g, '')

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

    try {
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(output.includes('\x1b[?1049'), false, '分层模式不应进入备用屏')
      assert.match(output, /agent-harness/, '应打印紧凑卡标题')
      assert.match(output, /LV 1/, '紧凑卡应含关卡')
      assert.equal(output.includes('运行信息'), false, '紧凑卡不应再有 16 行卡的运行信息分区')
      assert.equal(output.split('agent-harness TUI').length - 1, 1, '启动提示只应追加一次')

      stdin.write('hi\r')
      await new Promise(resolve => setTimeout(resolve, 500))
      const plain = visible(output)
      assert.equal(plain.split('针对「hi」').length - 1, 1, '同一条回答不应被每帧重复写入')
      assert.equal(plain.split('▶ list_dir').length - 1, 1, '工具摘要只应追加一次，且无参数行')

      // ↑ 调回上一条输入，回车后应重新提问同一句。
      stdin.write('\x1b[A\r')
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(visible(output).split('针对「hi」').length - 1, 2, '↑ 应能调回并重新提交上一条输入')
    } finally {
      // 任何断言失败都要退出，否则动画/轮询定时器会让测试进程一直挂着。
      stdin.write('/quit\r')
      assert.equal(await done, 0)
    }
  },
)

test(
  'TUI 思考流：onReasoning 显示在底部行，轮次结束后清除',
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

    const reasoningClient: ChatClient = {
      async chat(request) {
        request.onReasoning?.('先想想第一步')
        await new Promise(resolve => setTimeout(resolve, 150))
        request.onReasoning?.('再想想第二步')
        return {
          message: { id: newMessageId('assistant'), role: 'assistant', content: [textBlock('思考完的答案')] },
          finishReason: 'stop',
        }
      },
    }
    const done = runTui({
      stdin: stdin as unknown as NodeJS.ReadStream & { isTTY: boolean },
      stdout: stdout as unknown as NodeJS.WriteStream,
      makeClient: () => reasoningClient,
      presets: { registry: presets(), switchTo: switchAppPreset, restart: restartAppAgent },
      agent: createAppAgent({ preset: 'minimal' }),
    })

    try {
      stdin.write('hi\r')
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.ok(output.includes('思考'), '底部行应显示思考中指示')
      assert.ok(output.includes('字'), '思考指示应带字数')
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.ok(output.includes('思考完的答案'))
    } finally {
      stdin.write('/quit\r')
      assert.equal(await done, 0)
    }
  },
)
