import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  DeepSeekChatClient,
  LlmError,
  MockChatClient,
  newMessageId,
  runTurn,
  ToolRegistry,
  applyStreamFrame,
  finalizeStream,
  newStreamState,
  parseSseData,
  readEventStream,
  textBlock,
  type AssistantContent,
  type AssistantMessage,
  type ChatClient,
} from '../src/index.ts'

const encoder = new TextEncoder()

type FakeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

function sseResponse(chunks: readonly string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

function assistant(content: AssistantContent[]): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

const request = {
  config: { provider: 'deepseek', model: 'deepseek-chat' },
  messages: [] as const,
}

test('parseSseData：识别 JSON 帧与 DONE，忽略注释和坏 JSON', () => {
  assert.deepEqual(parseSseData('data: {"a":1}'), { done: false, value: { a: 1 } })
  assert.deepEqual(parseSseData('data: [DONE]'), { done: true })
  assert.equal(parseSseData('event: ping'), undefined)
  assert.equal(parseSseData(': heartbeat'), undefined)
  assert.equal(parseSseData('not json: x'), undefined)
  assert.equal(parseSseData('data: {bad json}'), undefined)
})

test('applyStreamFrame：文本增量触发回调，工具调用帧不触发', () => {
  const state = newStreamState()
  const deltas: string[] = []
  applyStreamFrame(state, { choices: [{ delta: { content: '你好' } }] }, text => deltas.push(text))
  applyStreamFrame(state, { choices: [{ delta: { content: '世界' } }] }, text => deltas.push(text))
  applyStreamFrame(
    state,
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: 'c1', function: { name: 'echo', arguments: '{"a":' } }],
          },
        },
      ],
    },
    text => deltas.push(text),
  )

  assert.equal(state.content, '你好世界')
  assert.deepEqual(deltas, ['你好', '世界'])
})

test('applyStreamFrame：多个工具调用按 index 累积，参数跨帧拼接', () => {
  const state = newStreamState()
  applyStreamFrame(state, {
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, id: 'c1', function: { name: 'echo', arguments: '{"a":' } },
            { index: 1, id: 'c2', function: { name: 'read', arguments: '{"p":' } },
          ],
        },
      },
    ],
  })
  applyStreamFrame(state, {
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: '1}' } },
            { index: 1, function: { arguments: '"x"}' } },
          ],
        },
      },
    ],
  })
  applyStreamFrame(state, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })

  const result = finalizeStream(state)
  assert.equal(result.finishReason, 'tool-calls')
  assert.deepEqual(
    result.message.content.map(block =>
      block.type === 'tool-call' ? [block.id, block.name, block.arguments] : ['text', block.text],
    ),
    [
      ['c1', 'echo', '{"a":1}'],
      ['c2', 'read', '{"p":"x"}'],
    ],
  )
})

test('readEventStream：跨 chunk 半帧、CRLF、心跳、usage-only 尾帧', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"逐"}}]}\r\n\r\n',
    ': heartbeat\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"字"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"输出"},"finish_reason":"stop"}]}\r\n\r\n',
    'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ].join('')
  // 故意不对齐帧边界地切块。
  const pieces: string[] = []
  for (let at = 0; at < sse.length; at += 7) pieces.push(sse.slice(at, at + 7))

  const deltas: string[] = []
  const result = await readEventStream(sseResponse(pieces).body!, text => deltas.push(text))

  assert.deepEqual(deltas, ['逐', '字', '输出'])
  assert.equal(finalizeText(result.message), '逐字输出')
  assert.equal(result.finishReason, 'stop')
  assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2 })
})

test('DeepSeekChatClient：有 onDelta 走 SSE，无 onDelta 保持非流式请求体', async () => {
  const bodies: Record<string, unknown>[] = []
  const fakeFetch: FakeFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    bodies.push(body)
    if (body['stream'] === true) {
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"流式"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: '普通回答' }, finish_reason: 'stop' }] }),
      { status: 200 },
    )
  }
  const client = new DeepSeekChatClient({ apiKey: 'test-key', fetchImpl: fakeFetch })

  const deltas: string[] = []
  const streamed = await client.chat({ ...request, onDelta: text => deltas.push(text) })
  const plain = await client.chat(request)

  assert.deepEqual(deltas, ['流式', '回答'])
  assert.equal(finalizeText(streamed.message), '流式回答')
  assert.equal(plain.finishReason, 'stop')
  assert.equal(bodies[0]?.['stream'], true)
  assert.deepEqual(bodies[0]?.['stream_options'], { include_usage: true })
  assert.equal(bodies[1]?.['stream'], false)
  assert.equal('stream_options' in (bodies[1] ?? {}), false)
})

test('DeepSeekChatClient：非 200 与缺失 body 映射成稳定失败码', async () => {
  for (const [status, code] of [[401, 'AUTH'], [429, 'RATE_LIMIT'], [500, 'HTTP']] as const) {
    const client = new DeepSeekChatClient({
      apiKey: 'test-key',
      fetchImpl: async () => new Response(`error ${status}`, { status }),
    })
    await assert.rejects(
      client.chat({ ...request, onDelta: () => {} }),
      (error: unknown) => error instanceof LlmError && error.code === code && error.status === status,
    )
  }

  const empty = new DeepSeekChatClient({
    apiKey: 'test-key',
    fetchImpl: async () => new Response(null, { status: 200 }),
  })
  await assert.rejects(
    empty.chat({ ...request, onDelta: () => {} }),
    (error: unknown) => error instanceof LlmError && error.code === 'MALFORMED',
  )
})

test('DeepSeekChatClient：预取消的请求不会产出增量', async () => {
  let called = false
  const client = new DeepSeekChatClient({
    apiKey: 'test-key',
    fetchImpl: async (_input, init) => {
      if (init?.signal?.aborted === true) throw new Error('aborted')
      called = true
      return sseResponse([])
    },
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    client.chat({ ...request, signal: controller.signal, onDelta: () => {} }),
    (error: unknown) => error instanceof LlmError && error.code === 'ABORTED',
  )
  assert.equal(called, false, '预取消时不应真正读取响应')
})

test('MockChatClient：只在有 onDelta 时发文本增量，工具参数不外泄', async () => {
  const llm = new MockChatClient([
    () => assistant([
      { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"secret":"x"}' },
      textBlock('最终回答'),
    ]),
  ])
  const deltas: string[] = []
  const result = await llm.chat({ ...request, onDelta: text => deltas.push(text) })

  assert.deepEqual(deltas, ['最终回答'])
  assert.equal(deltas.join('').includes('secret'), false)
  assert.equal(result.finishReason, 'tool-calls')
})

test('runTurn 透传 onDelta：不新增事件，增量只含最终回答', async () => {
  const registry = new ToolRegistry()
  registry.registerTool({
    name: 'echo',
    description: '原样返回文本',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    permission: 'none',
    execute: args => String(args['text'] ?? ''),
  })
  const agent = new Agent({
    systemPrompt: '测试流式',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry,
    policy: { allow: ['none'] },
  })
  const llm = new MockChatClient([
    () => assistant([{ type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' }]),
    () => assistant([textBlock('最终回答')]),
  ])
  const deltas: string[] = []
  const result = await runTurn(agent, '问题', llm, { onDelta: text => deltas.push(text) })

  assert.equal(result.status, 'completed')
  assert.equal(deltas.join(''), '最终回答')
  assert.equal(deltas.join('').includes('echo'), false)
  const events = agent.session.events()
  assert.equal(events.filter(event => event.type === 'assistant/message').length, 2)
  assert.equal(events.some(event => event.type.startsWith('stream/')), false)
})

test('runTurn 流式中断：已吐出的增量落成一条 partial 回答，不丢失', async () => {
  const agent = new Agent({
    systemPrompt: '测试流式中断',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry: new ToolRegistry(),
    policy: { allow: [] },
  })
  const llm: ChatClient = {
    async chat(chatRequest) {
      chatRequest.onDelta?.('部分')
      chatRequest.onDelta?.('回答')
      throw new Error('stream broken')
    },
  }
  const result = await runTurn(agent, '问题', llm, { onDelta: () => {} })

  assert.equal(result.status, 'error')
  assert.equal(result.finalText, '部分回答')
  const events = agent.session.events()
  const partials = events.filter(event => event.type === 'assistant/message' && event.data.partial === true)
  assert.equal(partials.length, 1)
  const partial = partials[0]
  if (partial?.type === 'assistant/message') {
    assert.equal(finalizeText(partial.data.message), '部分回答')
  }
  assert.equal(events.at(-1)?.type, 'turn/end')
  assert.equal(events.some(event => event.type.startsWith('stream/')), false)
})

test('runTurn 流式取消：中断的增量也落 partial，状态为 aborted', async () => {
  const agent = new Agent({
    systemPrompt: '测试流式取消',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry: new ToolRegistry(),
    policy: { allow: [] },
  })
  const controller = new AbortController()
  const llm: ChatClient = {
    async chat(chatRequest) {
      chatRequest.onDelta?.('半句')
      controller.abort()
      throw new Error('aborted')
    },
  }
  const result = await runTurn(agent, '问题', llm, { signal: controller.signal, onDelta: () => {} })
  assert.equal(result.status, 'aborted')
  assert.equal(result.finalText, '半句')
  assert.equal(
    agent.session.events().filter(event => event.type === 'assistant/message' && event.data.partial === true).length,
    1,
  )
})

test('runTurn 零增量抛错：不落 partial 回答', async () => {
  const agent = new Agent({
    systemPrompt: '测试零增量',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry: new ToolRegistry(),
    policy: { allow: [] },
  })
  const llm: ChatClient = {
    async chat() {
      throw new Error('failed before any delta')
    },
  }
  const result = await runTurn(agent, '问题', llm)
  assert.equal(result.status, 'error')
  assert.equal(result.finalText, '')
  assert.equal(agent.session.events().filter(event => event.type === 'assistant/message').length, 0)
})

function finalizeText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}
