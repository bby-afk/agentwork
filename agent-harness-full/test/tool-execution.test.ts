import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  MockChatClient,
  ToolRegistry,
  newMessageId,
  runTurn,
  textBlock,
  type AssistantMessage,
  type SessionEvent,
} from '../src/index.ts'

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

function toolCall(id: string, name: string): AssistantMessage['content'][number] {
  return { type: 'tool-call', id, name, arguments: '{}' }
}

function makeAgent(registry: ToolRegistry): Agent {
  return new Agent({
    systemPrompt: '测试工具执行',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry,
    policy: { allow: ['none'] },
  })
}

test('工具超时：不返回的调用被回灌 TOOL_TIMEOUT，循环继续到最终回答', async () => {
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'hang',
    description: '永不返回',
    parameters: { type: 'object' },
    permission: 'none',
    execute: () => new Promise(() => {}),
  })
  const llm = new MockChatClient([
    () => assistant([toolCall('c1', 'hang')]),
    () => assistant([textBlock('最终回答')]),
  ])
  const agent = makeAgent(registry)

  const result = await runTurn(agent, '问题', llm, { toolTimeoutMs: 20 })

  assert.equal(result.status, 'completed')
  assert.equal(result.finalText, '最终回答')
  const failed = agent.session.events().filter(
    (event): event is SessionEvent<'tool/result'> => event.type === 'tool/result',
  )
  assert.equal(failed.length, 1)
  assert.equal(failed[0]?.data.error?.code, 'TOOL_TIMEOUT')
  assert.ok(failed[0]?.data.message.content[0]?.text.includes('超时'))
})

test('工具超时设为 0 时不启用超时', async () => {
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'slow',
    description: '稍慢但会返回',
    parameters: { type: 'object' },
    permission: 'none',
    execute: async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return 'done'
    },
  })
  const llm = new MockChatClient([
    () => assistant([toolCall('c1', 'slow')]),
    () => assistant([textBlock('完成')]),
  ])
  const agent = makeAgent(registry)
  const result = await runTurn(agent, '问题', llm, { toolTimeoutMs: 0 })
  assert.equal(result.status, 'completed')
  const toolResult = agent.session.events().find(event => event.type === 'tool/result')
  assert.ok(toolResult !== undefined && toolResult.type === 'tool/result')
  assert.equal(toolResult.data.message.isError, false)
})

test('parallelTools：同一消息里的调用并行执行，结果仍按模型顺序写入', async () => {
  const registry = new ToolRegistry()
  let started = 0
  const resolvers: Array<() => void> = []
  for (const name of ['first', 'second']) {
    registry.registerTool({
      name,
      description: '等待闸门',
      parameters: { type: 'object' },
      permission: 'none',
      execute: () => {
        started += 1
        return new Promise<string>(resolve => {
          resolvers.push(() => resolve(name))
        })
      },
    })
  }
  const llm = new MockChatClient([
    () => assistant([toolCall('c1', 'first'), toolCall('c2', 'second')]),
    () => assistant([textBlock('都完成了')]),
  ])
  const agent = makeAgent(registry)

  const running = runTurn(agent, '问题', llm, { parallelTools: true })
  // 两个工具都进入执行后才放行，证明它们没有互相等待。
  for (let attempt = 0; attempt < 50 && started < 2; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(started, 2, '两个工具应同时在执行')
  for (const resolve of resolvers) resolve()

  const result = await running
  assert.equal(result.status, 'completed')
  const events = agent.session.events()
  assert.deepEqual(
    events.filter(event => event.type === 'tool/call').map(event => event.data.callId),
    ['c1', 'c2'],
  )
  assert.deepEqual(
    events.filter(event => event.type === 'tool/result').map(event => event.data.message.toolCallId),
    ['c1', 'c2'],
  )
})
