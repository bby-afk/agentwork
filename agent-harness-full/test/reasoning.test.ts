import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  DeepSeekChatClient,
  ToolRegistry,
  applyStreamFrame,
  finalizeStream,
  newMessageId,
  newStreamState,
  readEventStream,
  runTurn,
  textBlock,
  type ChatClient,
} from '../src/index.ts'

const encoder = new TextEncoder()
const request = {
  config: { provider: 'deepseek', model: 'deepseek-reasoner' },
  messages: [] as const,
}

function sseResponse(chunks: readonly string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

test('applyStreamFrame：reasoning_content 单独回调，不混进回答增量', () => {
  const state = newStreamState()
  const deltas: string[] = []
  const thoughts: string[] = []
  applyStreamFrame(
    state,
    { choices: [{ delta: { reasoning_content: '先想', content: '回答' } }] },
    text => deltas.push(text),
    text => thoughts.push(text),
  )
  applyStreamFrame(
    state,
    { choices: [{ delta: { reasoning_content: '再想' } }] },
    text => deltas.push(text),
    text => thoughts.push(text),
  )

  assert.deepEqual(deltas, ['回答'])
  assert.deepEqual(thoughts, ['先想', '再想'])
  assert.equal(state.content, '回答')
  assert.equal(state.reasoning, '先想再想')
  assert.equal(finalizeStream(state).reasoning, '先想再想')
})

test('readEventStream：碎片化的思考增量也能完整重组', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"逐"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"步"},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[{"delta":{"content":"结论"}}]}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const pieces: string[] = []
  for (let at = 0; at < sse.length; at += 5) pieces.push(sse.slice(at, at + 5))

  const thoughts: string[] = []
  const result = await readEventStream(sseResponse(pieces).body!, undefined, text => thoughts.push(text))
  assert.deepEqual(thoughts, ['逐', '步'])
  assert.equal(result.reasoning, '逐步')
  assert.equal(result.message.content[0]?.type, 'text')
})

test('DeepSeekChatClient：流式与非流式都暴露 reasoning', async () => {
  const streamingClient = new DeepSeekChatClient({
    apiKey: 'k',
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"思考中"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
  })
  const thoughts: string[] = []
  const streamed = await streamingClient.chat({ ...request, onDelta: () => {}, onReasoning: t => thoughts.push(t) })
  assert.deepEqual(thoughts, ['思考中'])
  assert.equal(streamed.reasoning, '思考中')

  const plainClient = new DeepSeekChatClient({
    apiKey: 'k',
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '答案', reasoning_content: '完整思考' }, finish_reason: 'stop' }],
    }), { status: 200 }),
  })
  const plainThoughts: string[] = []
  const plain = await plainClient.chat({ ...request, onReasoning: t => plainThoughts.push(t) })
  assert.deepEqual(plainThoughts, ['完整思考'])
  assert.equal(plain.reasoning, '完整思考')
})

test('runTurn 把 onReasoning 透传给底层客户端', async () => {
  const agent = new Agent({
    systemPrompt: '测试思考回调',
    config: { provider: 'deepseek', model: 'deepseek-reasoner' },
    registry: new ToolRegistry(),
    policy: { allow: ['none'] },
  })
  const client: ChatClient = {
    async chat(chatRequest) {
      chatRequest.onReasoning?.('模型在思考')
      return {
        message: { id: newMessageId('assistant'), role: 'assistant', content: [textBlock('答案')] },
        finishReason: 'stop',
        reasoning: '模型在思考',
      }
    },
  }
  const received: string[] = []
  const result = await runTurn(agent, '问题', client, { onReasoning: text => received.push(text) })
  assert.equal(result.status, 'completed')
  assert.deepEqual(received, ['模型在思考'])
})

test('runTurn：把响应的 token 用量写进 assistant/message 事件，不新增事件类型', async () => {
  const agent = new Agent({
    systemPrompt: '测试用量落事件',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry: new ToolRegistry(),
    policy: { allow: ['none'] },
  })
  const usage = { inputTokens: 12, outputTokens: 5 }
  const client: ChatClient = {
    async chat() {
      return {
        message: { id: newMessageId('assistant'), role: 'assistant', content: [textBlock('答案')] },
        finishReason: 'stop',
        usage,
      }
    },
  }
  await runTurn(agent, '问题', client)
  const assistant = agent.session.events().find(event => event.type === 'assistant/message')
  assert.ok(assistant !== undefined)
  assert.equal(assistant.type, 'assistant/message')
  if (assistant.type === 'assistant/message') assert.deepEqual(assistant.data.usage, usage)
})
