import test from 'node:test'
import assert from 'node:assert/strict'

import { DeepSeekChatClient, LlmError } from '../src/index.ts'

const encoder = new TextEncoder()
const request = {
  config: { provider: 'deepseek', model: 'deepseek-chat' },
  messages: [] as const,
}

function jsonReply(text = '成功'): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }),
    { status: 200 },
  )
}

function sseReply(chunks: readonly string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

test('429 后退避重试，第二次成功', async () => {
  let calls = 0
  const client = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return calls === 1 ? new Response('rate limited', { status: 429 }) : jsonReply()
    },
  })
  const result = await client.chat(request)
  assert.equal(calls, 2)
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.message.content[0]?.type, 'text')
})

test('500 重试；401 与格式错误不重试', async () => {
  let calls = 0
  const flaky = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return calls === 1 ? new Response('oops', { status: 503 }) : jsonReply()
    },
  })
  await flaky.chat(request)
  assert.equal(calls, 2)

  calls = 0
  const auth = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return new Response('no key', { status: 401 })
    },
  })
  await assert.rejects(auth.chat(request), (error: unknown) => error instanceof LlmError && error.code === 'AUTH')
  assert.equal(calls, 1)

  calls = 0
  const malformed = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return new Response('not json', { status: 200 })
    },
  })
  await assert.rejects(
    malformed.chat(request),
    (error: unknown) => error instanceof LlmError && error.code === 'MALFORMED',
  )
  assert.equal(calls, 1)
})

test('重试耗尽后仍抛出最后一次失败', async () => {
  let calls = 0
  const client = new DeepSeekChatClient({
    apiKey: 'k',
    maxRetries: 2,
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return new Response('down', { status: 500 })
    },
  })
  await assert.rejects(
    client.chat(request),
    (error: unknown) => error instanceof LlmError && error.code === 'HTTP' && error.status === 500,
  )
  assert.equal(calls, 3)
})

test('退避期间被取消时立即结束，不再发第二次请求', async () => {
  const controller = new AbortController()
  let calls = 0
  const client = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 5_000,
    fetchImpl: async () => {
      calls += 1
      controller.abort()
      return new Response('rate limited', { status: 429 })
    },
  })
  await assert.rejects(
    client.chat({ ...request, signal: controller.signal }),
    (error: unknown) => error instanceof LlmError && error.code === 'ABORTED',
  )
  assert.equal(calls, 1)
})

test('流式：未发出增量前会重试；已发出增量后不重试', async () => {
  let calls = 0
  const retrying = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      return calls === 1
        ? new Response('rate limited', { status: 429 })
        : sseReply(['data: {"choices":[{"delta":{"content":"重试后"}}]}\n\n', 'data: [DONE]\n\n'])
    },
  })
  const deltas: string[] = []
  await retrying.chat({ ...request, onDelta: text => deltas.push(text) })
  assert.equal(calls, 2)
  assert.deepEqual(deltas, ['重试后'])

  calls = 0
  const partial = new DeepSeekChatClient({
    apiKey: 'k',
    retryBaseMs: 0,
    fetchImpl: async () => {
      calls += 1
      let reads = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1
          if (reads === 1) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'))
          } else {
            controller.error(new Error('连接中断'))
          }
        },
      })
      return new Response(body, { status: 200 })
    },
  })
  const partialDeltas: string[] = []
  await assert.rejects(
    partial.chat({ ...request, onDelta: text => partialDeltas.push(text) }),
    (error: unknown) => error instanceof LlmError && error.code === 'NETWORK',
  )
  assert.equal(calls, 1, '已经吐过字就不能再重试，否则用户会看到重复内容')
  assert.deepEqual(partialDeltas, ['半句'])
})
