import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

import { ROOT } from '../scripts/run-with-node22.mjs'

/** 用管道启动 --mock 的 CLI；管道不是 TTY，欢迎卡应退化为无任何 ANSI 的纯文本。 */
function runChat(env: NodeJS.ProcessEnv, input = 'exit\n'): string {
  const script = path.join(ROOT, 'scripts', 'run-with-node22.mjs')
  const result = spawnSync(
    process.execPath,
    [script, '--disable-warning=ExperimentalWarning', '--import', './src/preflight.mjs', 'src/cli.ts', '--mock'],
    { cwd: ROOT, input, encoding: 'utf8', timeout: 30000, env },
  )
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

/** 管道路径必须完全是静态卡：没有动画字形，也没有光标控制序列。 */
function assertStaticCard(stdout: string): void {
  assert.equal(stdout.includes('\x1b['), false)
  assert.equal(stdout.includes('\x1b7'), false)
  assert.equal(stdout.includes('\x1b8'), false)
  assert.equal(stdout.includes('\x1b[2K'), false)
  for (const glyph of ['✦', '★', '关卡']) assert.equal(stdout.includes(glyph), false)
  assert.equal(stdout.split('╭─').length - 1, 1)
}

test('chat --mock 在管道下打印欢迎卡且没有任何 ANSI 转义', () => {
  const stdout = runChat({ ...process.env, NO_COLOR: '1' })
  assert.match(stdout, /honeydew chicken frame/)
  assert.match(stdout, /MockChatClient/)
  assert.match(stdout, /standard/)
  assert.match(stdout, /╭─/)
  assertStaticCard(stdout)
})

test('chat --mock 未设 NO_COLOR 但输出是管道时，同样不产生 ANSI 转义', () => {
  const env = { ...process.env }
  delete env['NO_COLOR']
  const stdout = runChat(env)
  assert.match(stdout, /honeydew chicken frame/)
  assertStaticCard(stdout)
})

test('chat --mock 连续两轮问答按追加顺序输出', () => {
  const stdout = runChat({ ...process.env, NO_COLOR: '1' }, 'q1\nq2\nexit\n')
  const prompts = [...stdout.matchAll(/你 > /g)].map(match => match.index ?? -1)
  const answers = [...stdout.matchAll(/（Mock）/g)].map(match => match.index ?? -1)
  assert.equal(prompts.length, 3)
  assert.equal(answers.length, 2)
  assert.ok(prompts[0]! < answers[0]! && answers[0]! < prompts[1]!)
  assert.ok(prompts[1]! < answers[1]! && answers[1]! < prompts[2]!)
})
