import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  resolveSystemPrompt,
  Scope,
  SystemPrompt,
} from '../src/index.ts'

test('SystemPrompt：按顺序组装段落并渲染标题', () => {
  const prompt = SystemPrompt.of('你是爬虫助手。')
    .add('只抓 robots 允许的页面。', { title: '规则' })
    .add('当前日期：2026-11-16。', { title: '环境', position: 'start' })

  assert.equal(
    prompt.render(),
    '## 环境\n当前日期：2026-11-16。\n\n你是爬虫助手。\n\n## 规则\n只抓 robots 允许的页面。',
  )
})

test('SystemPrompt：替换 {{变量}}，未定义变量直接报错', () => {
  const prompt = SystemPrompt.of('你是{{role}}，运行在 {{ platform }} 上。')
    .variable('role', '爬虫助手')
    .variable('platform', 'Linux')

  assert.equal(prompt.render(), '你是爬虫助手，运行在 Linux 上。')

  assert.throws(
    () => SystemPrompt.of('日期：{{today}}').render(),
    /系统提示词变量未定义：today/,
  )
  assert.throws(() => SystemPrompt.of('x').variable('1bad', 'v'), /变量名不合法/)
})

test('SystemPrompt：isEmpty 与 resolveSystemPrompt', () => {
  assert.equal(SystemPrompt.of('   ').isEmpty, true)
  assert.equal(SystemPrompt.of('内容').isEmpty, false)

  assert.equal(resolveSystemPrompt('原样字符串'), '原样字符串')
  assert.equal(resolveSystemPrompt(SystemPrompt.of('组装')), '组装')
})

test('Agent：接受 SystemPrompt 并记录渲染后的文本', () => {
  const agent = new Agent({
    systemPrompt: SystemPrompt.of('你是{{role}}。')
      .variable('role', '爬虫助手')
      .add('工具失败时继续尝试。', { title: '规则' }),
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    scope: Scope.create({ allow: [] }),
  })

  assert.equal(agent.systemPrompt, '你是爬虫助手。\n\n## 规则\n工具失败时继续尝试。')
})
