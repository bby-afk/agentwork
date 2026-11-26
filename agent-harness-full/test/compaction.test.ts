import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  MockChatClient,
  Session,
  ToolRegistry,
  compactIfNeeded,
  dropOrphanToolResults,
  estimateMessagesTokens,
  newMessageId,
  runTurn,
  textBlock,
  type AssistantMessage,
  type Message,
  type UserMessage,
} from '../src/index.ts'

function user(text: string): UserMessage {
  return {
    id: newMessageId('user'),
    role: 'user',
    content: [textBlock(text)],
    source: { kind: 'user' },
  }
}

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

function appendUser(session: Session, text: string): void {
  session.append('user/message', user(text), { surfaceOp: 'append' })
}

test('estimateMessagesTokens：中文按字算，英文按四字符一 token', () => {
  assert.equal(estimateMessagesTokens([assistant([textBlock('你好世界')])]), 4)
  assert.equal(estimateMessagesTokens([assistant([textBlock('abcd')])]), 1)
})

test('未超预算时不写事件', () => {
  const session = Session.create()
  appendUser(session, '问题')
  const before = session.events().length
  const result = compactIfNeeded(session, { maxMessages: 10, maxEstimatedTokens: 1000 })
  assert.equal(result.compacted, false)
  assert.equal(result.removed, 0)
  assert.equal(session.events().length, before)
})

test('消息数超预算时折叠旧消息，原始事件仍留在日志里', () => {
  const session = Session.create()
  appendUser(session, '第一条')
  for (let index = 0; index < 10; index += 1) appendUser(session, `问题 ${index}`)

  const before = [...session.events()]
  const result = compactIfNeeded(session, { maxMessages: 5, keepRecent: 2 })
  assert.equal(result.compacted, true)
  assert.ok(result.removed > 0)

  const after = session.events()
  assert.equal(after.length, before.length + 1)
  assert.deepEqual(
    after.slice(0, before.length).map(event => event.seq),
    before.map(event => event.seq),
  )

  const summary = after[after.length - 1]
  assert.equal(summary?.type, 'user/message')
  assert.deepEqual(summary?.data.source, { kind: 'agent', reason: 'compaction' })
  assert.equal(typeof summary?.surfaceOp, 'object')
  assert.ok(session.deriveMessages().length <= 5)
  assert.ok(
    session.deriveMessages().some(message =>
      JSON.stringify(message).includes('[上下文压缩]'),
    ),
  )
})

test('lastInputTokens 比本地估算更可靠，可单独触发压缩', () => {
  const session = Session.create()
  appendUser(session, '短问题')
  const result = compactIfNeeded(session, { maxMessages: 100, lastInputTokens: 50_000 })
  assert.equal(result.compacted, false, '只有两条消息，保留最近 8 条后没有可折叠区间')

  for (let index = 0; index < 12; index += 1) appendUser(session, `问题 ${index}`)
  const forced = compactIfNeeded(session, { maxMessages: 100, lastInputTokens: 50_000 })
  assert.equal(forced.compacted, true)
  assert.equal(forced.estimatedTokens, 50_000)
})

/** 检查发给模型的历史里没有孤立的 tool 消息。 */
function hasOrphanToolResult(messages: readonly Message[]): boolean {
  return messages.some((message, index) =>
    message.role === 'tool'
      && !messages[index - 1]?.content.some(block => block.type === 'tool-call'),
  )
}

test('压缩不会把 assistant 和它的工具结果切开', () => {
  for (let keepRecent = 1; keepRecent <= 7; keepRecent += 1) {
    const session = Session.create()
    session.append('system/message', {
      turn: 0,
      step: 0,
      message: { id: newMessageId('system'), role: 'system', content: [textBlock('sys')] },
    }, { surfaceOp: 'append' })
    for (let round = 0; round < 8; round += 1) {
      appendUser(session, `问题 ${round}`)
      session.append('assistant/message', {
        turn: round,
        step: 1,
        message: assistant([{ type: 'tool-call', id: `c${round}`, name: 'echo', arguments: '{}' }]),
      }, { surfaceOp: 'append' })
      session.append('tool/result', {
        turn: round,
        step: 1,
        message: {
          id: newMessageId('tool'),
          role: 'tool',
          toolCallId: `c${round}`,
          isError: false,
          source: { kind: 'tool', callId: `c${round}` },
          content: [textBlock('结果')],
        },
      }, { surfaceOp: 'append' })
    }

    compactIfNeeded(session, { maxMessages: 5, keepRecent })
    assert.equal(hasOrphanToolResult(session.deriveMessages()), false, `keepRecent=${keepRecent}`)
  }
})

test('dropOrphanToolResults：传输层兜底清掉孤立工具结果', () => {
  const messages: Message[] = [
    assistant([{ type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' }]),
    {
      id: newMessageId('tool'),
      role: 'tool',
      toolCallId: 'c1',
      isError: false,
      source: { kind: 'tool', callId: 'c1' },
      content: [textBlock('合法结果')],
    },
    {
      id: newMessageId('tool'),
      role: 'tool',
      toolCallId: 'orphan',
      isError: false,
      source: { kind: 'tool', callId: 'orphan' },
      content: [textBlock('孤立结果')],
    },
  ]
  const cleaned = dropOrphanToolResults(messages)
  assert.equal(cleaned.length, 2)
  assert.equal(hasOrphanToolResult(cleaned), false)
})

test('runTurn：默认压缩超长历史；compaction:false 时不压缩', async () => {
  const session = Session.create()
  const first = await runTurn(sessionAgent(session), '第一问', new MockChatClient([() => assistant([textBlock('第一答')])]), {
    compaction: { maxMessages: 3, keepRecent: 1 },
  })
  assert.equal(first.status, 'completed')
  await runTurn(sessionAgent(session), '第二问', new MockChatClient([() => assistant([textBlock('第二答')])]), {
    compaction: { maxMessages: 3, keepRecent: 1 },
  })

  const events = session.events()
  assert.ok(events.some(event =>
    event.type === 'user/message' && 'source' in event.data
      && (event.data as UserMessage).source.kind === 'agent',
  ), '应写入一条压缩摘要消息')
  assert.ok(session.deriveMessages().length <= 4)
  assert.ok(events.some(event => event.type === 'user/message' && JSON.stringify(event).includes('第一问')))

  const disabled = Session.create()
  await runTurn(sessionAgent(disabled), '第一问', new MockChatClient([() => assistant([textBlock('回答')])]), {
    compaction: false,
  })
  assert.equal(disabled.events().some(event =>
    event.type === 'user/message' && 'source' in event.data
      && (event.data as UserMessage).source.kind === 'agent',
  ), false)
})

test('compaction：遮蔽带签名的 assistant 时采集 echo，不带签名时不采集', () => {
  const signed: AssistantMessage = {
    ...assistant([textBlock('带签名')]),
    serverToolCalls: [{
      index: 0,
      calls: [{ index: 0, id: 'c', type: 'deepseek_read_url', status: 'completed', signature: 'enc' }],
    }],
  }
  const session = Session.create()
  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial',
  })
  session.append('system/message', {
    turn: 0, step: 0, message: { id: newMessageId('system'), role: 'system', content: [textBlock('sys')] },
  }, { surfaceOp: 'append' })
  session.append('user/message', user('问题'), { surfaceOp: 'append' })
  session.append('assistant/message', { turn: 1, step: 1, message: signed }, { surfaceOp: 'append' })
  appendUser(session, '再问一句')
  session.append('assistant/message', { turn: 2, step: 1, message: assistant([textBlock('新答')]) }, { surfaceOp: 'append' })

  const result = compactIfNeeded(session, { maxMessages: 3, keepRecent: 1 })
  assert.equal(result.compacted, true)
  const echoes = session.events().flatMap(event =>
    event.type === 'request/header' && event.data.serverToolEcho !== undefined ? event.data.serverToolEcho : [],
  )
  assert.equal(echoes.length, 1)
  assert.equal(echoes[0]?.messageId, signed.id)
  assert.deepEqual(echoes[0]?.message.serverToolCalls, signed.serverToolCalls)
  // echo 不进消息面：被遮蔽的消息不应重复出现在 deriveMessages。
  assert.equal(session.deriveMessages().some(message => message.id === signed.id), false)

  const plainSession = Session.create()
  plainSession.append('system/message', {
    turn: 0, step: 0, message: { id: newMessageId('system'), role: 'system', content: [textBlock('sys')] },
  }, { surfaceOp: 'append' })
  appendUser(plainSession, '问题')
  plainSession.append('assistant/message', { turn: 1, step: 1, message: assistant([textBlock('普通答')]) }, { surfaceOp: 'append' })
  appendUser(plainSession, '再问')
  plainSession.append('assistant/message', { turn: 2, step: 1, message: assistant([textBlock('新答')]) }, { surfaceOp: 'append' })
  compactIfNeeded(plainSession, { maxMessages: 3, keepRecent: 1 })
  assert.equal(plainSession.events().some(event =>
    event.type === 'request/header' && event.data.serverToolEcho !== undefined,
  ), false)
})

/** 用一个最小 Agent 包装现成会话，避免压缩测试依赖 preset 装配。 */
function sessionAgent(session: Session): Agent {
  return new Agent({
    systemPrompt: '测试上下文压缩',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    registry: new ToolRegistry(),
    policy: { allow: ['none'] },
    session,
  })
}
