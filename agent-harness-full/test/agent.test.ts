import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  MockChatClient,
  messageText,
  newMessageId,
  runTurn,
  Session,
  ToolRegistry,
  TOOL_NOT_STARTED,
  type AssistantContent,
  type AssistantMessage,
  type SessionEvent,
} from '../src/index.ts'
import { textBlock } from '../src/app/core/llm/index.ts'

function assistant(content: AssistantContent[]): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}): AssistantContent {
  return { type: 'tool-call', id, name, arguments: JSON.stringify(args) }
}

function makeRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'echo',
    description: '原样返回文本',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    permission: 'none',
    execute: args => `echo:${String(args['text'] ?? '')}`,
  })
  return registry
}

function makeAgent(registry: ToolRegistry, maxRounds?: number): Agent {
  return new Agent({
    systemPrompt: '你是一个爬虫助手',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry,
    policy: { allow: ['none'] },
    ...(maxRounds === undefined ? {} : { maxRounds }),
  })
}

test('ReAct 循环执行工具并把结果回灌给模型', async () => {
  const registry = makeRegistry()
  const llm = new MockChatClient([
    () => assistant([toolCall('call-1', 'echo', { text: 'hi' })]),
    () => assistant([textBlock('完成')]),
  ])
  const agent = makeAgent(registry)

  const result = await runTurn(agent, '抓取 example.com', llm)

  assert.equal(result.status, 'completed')
  assert.equal(result.finalText, '完成')
  assert.equal(result.rounds, 2)

  const messages = agent.session.deriveMessages()
  assert.deepEqual(messages.map(message => message.role), [
    'system',
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
  const toolMessage = messages[3]
  assert.ok(toolMessage !== undefined)
  assert.equal(messageText(toolMessage), 'echo:hi')

  // 第二次请求确实看到了第一次的工具结果。
  const secondRequest = llm.requests[1]
  assert.ok(secondRequest !== undefined)
  assert.ok(secondRequest.messages.some(message => message.role === 'tool'))

  // 工具结果只出现在 tool/call 之后。
  const types = agent.session.events().map(event => event.type)
  assert.ok(types.indexOf('tool/call') < types.indexOf('tool/result'))
  assert.equal(types.filter(type => type === 'request/header').length, 1)
  assert.equal(types.at(-1), 'turn/end')
})

test('生成历史与日志保持一致：模型可见即已记录', async () => {
  const registry = makeRegistry()
  const llm = new MockChatClient([() => assistant([textBlock('直接回答')])])
  const agent = makeAgent(registry)

  await runTurn(agent, '你好', llm)

  const messages = agent.session.deriveMessages()
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'assistant'])
  assert.deepEqual(
    messages.map(message => messageText(message)),
    ['你是一个爬虫助手', '你好', '直接回答'],
  )
})

test('权限拒绝变成错误结果回灌，而不是中断循环', async () => {
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'fetch_url',
    description: '抓取网页',
    parameters: { type: 'object' },
    permission: 'network',
    execute: () => 'should not run',
  })
  const llm = new MockChatClient([
    () => assistant([toolCall('call-1', 'fetch_url')]),
    () => assistant([textBlock('我无法执行')]),
  ])
  const agent = new Agent({
    systemPrompt: 'sys',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry,
    policy: { allow: ['none'] },
  })

  const result = await runTurn(agent, '抓取', llm)

  assert.equal(result.status, 'completed')
  const toolResults = agent.session.events().filter(
    (event): event is SessionEvent<'tool/result'> => event.type === 'tool/result',
  )
  assert.equal(toolResults.length, 1)
  assert.equal(toolResults[0]?.data.message.isError, true)
  assert.match(messageText(toolResults[0]?.data.message ?? assistant([])), /权限拒绝/)
})

test('非法 JSON 参数与未注册工具都作为错误结果回灌', async () => {
  const registry = makeRegistry()
  const llm = new MockChatClient([
    () => assistant([
      { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{bad' },
      toolCall('call-2', 'missing_tool'),
    ]),
    () => assistant([textBlock('收到错误')]),
  ])
  const agent = makeAgent(registry)

  const result = await runTurn(agent, 'x', llm)
  assert.equal(result.status, 'completed')

  const toolResults = agent.session.events().filter(
    (event): event is SessionEvent<'tool/result'> => event.type === 'tool/result',
  )
  assert.equal(toolResults.length, 2)
  assert.equal(toolResults[0]?.data.error?.code, 'TOOL_ARGUMENTS_INVALID')
  assert.equal(toolResults[1]?.data.error?.code, 'TOOL_NOT_REGISTERED')
})

test('达到最大轮次时以 max-rounds 结束', async () => {
  const registry = makeRegistry()
  const responders = [
    () => assistant([toolCall('call-1', 'echo')]),
    () => assistant([toolCall('call-2', 'echo')]),
    () => assistant([toolCall('call-3', 'echo')]),
  ]
  const llm = new MockChatClient(responders)
  const agent = makeAgent(registry, 2)

  const result = await runTurn(agent, 'x', llm)

  assert.equal(result.status, 'max-rounds')
  assert.equal(result.rounds, 2)
  const turnEnd = agent.session.events().at(-1)
  assert.equal(turnEnd?.type, 'turn/end')
  if (turnEnd?.type !== 'turn/end') throw new Error('unreachable')
  assert.equal(turnEnd.data.reason.kind, 'max-rounds')
})

test('取消后为未执行的工具调用补写 TOOL_NOT_STARTED 结果', async () => {
  const controller = new AbortController()
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'stop',
    description: '执行后取消',
    parameters: { type: 'object' },
    permission: 'none',
    execute: () => {
      controller.abort()
      return 'stopped'
    },
  })
  const llm = new MockChatClient([
    () => assistant([toolCall('call-1', 'stop'), toolCall('call-2', 'stop')]),
  ])
  const agent = makeAgent(registry)

  const result = await runTurn(agent, 'x', llm, { signal: controller.signal })

  assert.equal(result.status, 'aborted')
  const results = agent.session.events().filter(
    (event): event is SessionEvent<'tool/result'> => event.type === 'tool/result',
  )
  assert.equal(results.length, 2)
  assert.equal(results[0]?.data.message.isError, false)
  assert.equal(results[1]?.data.error?.code, TOOL_NOT_STARTED)
})

test('缺少 API Key 时 DeepSeek 客户端在构造期失败', async () => {
  const { DeepSeekChatClient } = await import('../src/app/core/llm/index.ts')
  const previous = process.env['DEEPSEEK_API_KEY']
  delete process.env['DEEPSEEK_API_KEY']
  try {
    assert.throws(() => new DeepSeekChatClient(), /DEEPSEEK_API_KEY/)
  } finally {
    if (previous !== undefined) process.env['DEEPSEEK_API_KEY'] = previous
  }
})

test('runTurn 开始前闭合恢复日志中的开放轮次', async () => {
  const crashed = Session.create({ id: 'crashed', createdAt: 1 })
  crashed.append('turn/start', { turn: 1 })
  crashed.append('step/start', { turn: 1, step: 1 })
  crashed.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistant([toolCall('call-1', 'echo', { text: 'x' })]),
    },
    { surfaceOp: 'append' },
  )
  crashed.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'echo', arguments: '{}' })

  const restored = Session.restore(crashed.snapshot())
  const registry = makeRegistry()
  const agent = new Agent({
    systemPrompt: '你是一个爬虫助手',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry,
    policy: { allow: ['none'] },
    session: restored,
  })
  const llm = new MockChatClient([() => assistant([textBlock('完成')])])

  const result = await runTurn(agent, '继续抓取', llm)

  assert.equal(result.status, 'completed')
  const events = restored.events()
  const interruptedAt = events.findIndex(
    event => event.type === 'turn/end' && event.data.reason.kind === 'interrupted',
  )
  const nextTurnAt = events.findIndex(
    event => event.type === 'turn/start' && event.data.turn === 2,
  )
  assert.ok(interruptedAt >= 0, '应补写 interrupted 的 turn/end')
  assert.ok(nextTurnAt > interruptedAt, '新轮次必须在旧轮次闭合之后')
  assert.deepEqual(
    events.filter(event => event.type === 'turn/start').map(event => event.data.turn),
    [1, 2],
  )
})
