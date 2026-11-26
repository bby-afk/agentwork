import test from 'node:test'
import assert from 'node:assert/strict'

import { MockChatClient, newMessageId, runTurn, textBlock, type AssistantMessage } from '../src/index.ts'
import {
  MODEL,
  configureAppModel,
  createAppAgent,
  modelOptionsFromFlags,
} from '../src/app/setup.ts'

function assistant(text: string): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content: [textBlock(text)] }
}

function reset(): void {
  configureAppModel({ model: MODEL })
}

test('modelOptionsFromFlags：解析三个参数并校验范围', () => {
  assert.deepEqual(
    modelOptionsFromFlags(['--model', 'deepseek-reasoner', '--temperature', '0.3', '--max-tokens', '2048']),
    { model: 'deepseek-reasoner', temperature: 0.3, maxTokens: 2048 },
  )
  assert.deepEqual(modelOptionsFromFlags([]), {})
  assert.throws(() => modelOptionsFromFlags(['--temperature', '3']), /0 到 2/)
  assert.throws(() => modelOptionsFromFlags(['--temperature', 'abc']), /0 到 2/)
  assert.throws(() => modelOptionsFromFlags(['--max-tokens', '0']), /正整数/)
  assert.throws(() => modelOptionsFromFlags(['--max-tokens', '1.5']), /正整数/)
})

test('configureAppModel：模型与采样参数进入 Agent 配置和请求体', async () => {
  try {
    configureAppModel({ model: 'deepseek-reasoner', temperature: 0.2, maxTokens: 4096 })
    const agent = createAppAgent({ preset: 'research' })
    assert.equal(agent.config.model, 'deepseek-reasoner')
    assert.equal(agent.config.temperature, 0.2)
    assert.equal(agent.config.maxTokens, 4096)
    assert.ok(agent.systemPrompt.includes('deepseek-reasoner'))

    const llm = new MockChatClient([() => assistant('完成')])
    const result = await runTurn(agent, '问题', llm)
    assert.equal(result.status, 'completed')
    const sent = llm.requests[0]?.config
    assert.equal(sent?.model, 'deepseek-reasoner')
    assert.equal(sent?.temperature, 0.2)
    assert.equal(sent?.maxTokens, 4096)
  } finally {
    reset()
  }
})

test('deepseek-web preset：强制 deepseek-flash 并携带服务端工具', async () => {
  try {
    // 即使命令行指定了别的模型，内置联网 preset 仍然强制 flash。
    configureAppModel({ model: 'deepseek-reasoner', temperature: 0.4 })
    const agent = createAppAgent({ preset: 'deepseek-web' })
    assert.equal(agent.config.model, 'deepseek-flash')
    assert.equal(agent.config.temperature, 0.4)
    assert.deepEqual(agent.config.serverTools?.map(tool => tool.type), [
      'deepseek_web_search',
      'deepseek_read_url',
    ])
    assert.deepEqual(agent.registry.listTools(), [])
    assert.equal(agent.systemPrompt.includes('deepseek-reasoner'), false)

    const llm = new MockChatClient([() => assistant('完成')])
    await runTurn(agent, '问题', llm)
    const sent = llm.requests[0]?.config
    assert.equal(sent?.model, 'deepseek-flash')
    assert.deepEqual(sent?.serverTools?.map(tool => tool.type), [
      'deepseek_web_search',
      'deepseek_read_url',
    ])
  } finally {
    reset()
  }
})

test('configureAppModel：空模型名被拒绝，不影响已有配置', () => {
  configureAppModel({ model: 'kept-model' })
  assert.throws(() => configureAppModel({ model: '   ' }), /模型名不能为空/)
  assert.equal(createAppAgent().config.model, 'kept-model')
  reset()
})
