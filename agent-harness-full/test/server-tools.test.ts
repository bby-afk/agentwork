import test from 'node:test'
import assert from 'node:assert/strict'

import {
  compactIfNeeded,
  DeepSeekChatClient,
  MockChatClient,
  newMessageId,
  runTurn,
  textBlock,
  type AssistantMessage,
} from '../src/index.ts'
import { createAppAgent } from '../src/app/setup.ts'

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

function makeClient(fetchImpl: FakeFetch): DeepSeekChatClient {
  return new DeepSeekChatClient({ apiKey: 'test-key', fetchImpl })
}

const annotation = {
  type: 'url_citation' as const,
  url_citation: { url: 'https://example.com/a', title: 'Example', start_index: 0, end_index: 4 },
}
const toolCall = {
  index: 0,
  id: 'srvtoolu_1',
  type: 'deepseek_read_url',
  status: 'completed',
  signature: 'encrypted-page-content',
  extraField: 'must survive verbatim',
}
const serverCall = { index: 0, calls: [toolCall] }

function jsonResponse(): Response {
  return new Response(JSON.stringify({
    choices: [{
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: '正文',
        annotations: [annotation],
        server_tool_calls: [serverCall],
      },
    }],
  }), { status: 200 })
}

test('请求体：内置工具与普通 function 工具并列，且不带 tool_choice', async () => {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl: FakeFetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return jsonResponse()
  }
  const client = makeClient(fetchImpl)
  await client.chat({
    config: {
      provider: 'deepseek',
      model: 'deepseek-flash',
      serverTools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }],
    },
    messages: [],
    tools: [{ name: 'local', description: 'd', parameters: { type: 'object' } }],
  })
  const body = bodies[0]
  assert.deepEqual(body?.['tools'], [
    { type: 'function', function: { name: 'local', description: 'd', parameters: { type: 'object' } } },
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ])
  assert.equal('tool_choice' in (body ?? {}), false)
  assert.equal('web_search_options' in (body ?? {}), false)
})

test('请求体：没有内置工具且没有本地工具时不发 tools', async () => {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl: FakeFetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return jsonResponse()
  }
  await makeClient(fetchImpl).chat({
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [],
  })
  assert.equal('tools' in (bodies[0] ?? {}), false)
})

test('非流式响应：引用与工具调用（含 signature）原样保留', async () => {
  const result = await makeClient(async () => jsonResponse()).chat({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    messages: [],
  })
  assert.deepEqual(result.message.annotations, [annotation])
  assert.deepEqual(result.message.serverToolCalls, [serverCall])
  assert.deepEqual(result.message.serverToolCalls?.[0]?.calls[0]?.extraField, 'must survive verbatim')
})

test('流式响应：最终 chunk 的 server_tool_calls 与 annotations 被捕获', async () => {
  const finalChunk = {
    choices: [{
      index: 0,
      finish_reason: 'stop',
      delta: {
        content: '正文',
        annotations: [annotation],
        server_tool_calls: [serverCall],
      },
    }],
  }
  const streamed = await makeClient(async () => sseResponse([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '正' } }] })}\n\n`,
    `data: ${JSON.stringify(finalChunk)}\n\ndata: [DONE]\n\n`,
  ])).chat({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    messages: [],
    onDelta: () => {},
  })
  assert.equal(streamed.message.content.length, 1)
  assert.deepEqual(streamed.message.annotations, [annotation])
  assert.deepEqual(streamed.message.serverToolCalls, [serverCall])
})

test('两轮请求：上一轮 assistant 的扩展字段原样回传', async () => {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl: FakeFetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return jsonResponse()
  }
  const client = makeClient(fetchImpl)
  const first = await client.chat({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    messages: [],
  })
  await client.chat({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    messages: [first.message],
  })
  const echoed = (bodies[1]?.['messages'] as readonly Record<string, unknown>[] | undefined)?.[0]
  assert.deepEqual(echoed?.['annotations'], [annotation])
  assert.deepEqual(echoed?.['server_tool_calls'], [serverCall])
})

test('runTurn 两轮：会话日志往返后扩展字段仍在请求里', async () => {
  const first: AssistantMessage = {
    ...{ id: newMessageId('assistant'), role: 'assistant' as const, content: [textBlock('第一轮')] },
    annotations: [annotation],
    serverToolCalls: [serverCall],
  }
  const llm = new MockChatClient([() => first, () => ({ ...first, id: newMessageId('assistant') })])
  // 用现成的装配入口造 Agent，避免手搓 scope/session。
  const ready = createAppAgent({ preset: 'deepseek-web' })
  await runTurn(ready, '第一轮', llm)
  await runTurn(ready, '第二轮', llm)
  const second = llm.requests[1]
  const assistantInHistory = second?.messages.find(message => message.role === 'assistant')
  assert.deepEqual(assistantInHistory && 'annotations' in assistantInHistory ? assistantInHistory.annotations : undefined, [annotation])
  assert.deepEqual(
    assistantInHistory && 'serverToolCalls' in assistantInHistory ? assistantInHistory.serverToolCalls : undefined,
    [serverCall],
  )
})

test('压缩后签名被抢救并插回请求，且只出现一次', async () => {
  const signed: AssistantMessage = {
    ...{ id: newMessageId('assistant'), role: 'assistant' as const, content: [textBlock('带签名回答')] },
    annotations: [annotation],
    serverToolCalls: [serverCall],
  }
  const plain: AssistantMessage = {
    id: newMessageId('assistant'),
    role: 'assistant',
    content: [textBlock('普通回答')],
  }
  // 三轮：第一轮带签名，后两轮普通；压缩把第一轮的消息遮蔽。
  const llm = new MockChatClient([() => signed, () => plain, () => plain])
  const ready = createAppAgent({ preset: 'deepseek-web' })
  await runTurn(ready, '第一轮', llm)
  await runTurn(ready, '第二轮', llm)
  const compacted = compactIfNeeded(ready.session, { maxMessages: 3, keepRecent: 1 })
  assert.equal(compacted.compacted, true)

  // 被遮蔽的签名消息不在消息面里（不重复），但日志里有 echo 记录。
  assert.equal(ready.session.deriveMessages().some(message => message.id === signed.id), false)
  assert.ok(ready.session.events().some(
    event => event.type === 'request/header' && event.data.serverToolEcho !== undefined,
  ))

  await runTurn(ready, '第三轮', llm)
  const third = llm.requests[2]
  const matching = third?.messages.filter(message => message.id === signed.id) ?? []
  assert.equal(matching.length, 1, '签名消息应恰好插回一次')
  const echoed = matching[0]
  assert.deepEqual(echoed && 'serverToolCalls' in echoed ? echoed.serverToolCalls : undefined, [serverCall])
  assert.deepEqual(echoed && 'annotations' in echoed ? echoed.annotations : undefined, [annotation])
})
