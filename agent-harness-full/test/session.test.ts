import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildForkSeed,
  canonicalHeader,
  foldRequestHeader,
  headerEquals,
  interruptedTurnClosers,
  KNOWN_SESSION_EVENT_TYPES,
  newMessageId,
  Session,
  SessionPreparation,
  SessionStore,
  ToolHistoryProjection,
  TOOL_OUTCOME_UNKNOWN,
  type AssistantMessage,
  type DeveloperMessage,
  type SessionEvent,
  type SystemMessage,
  type ToolSchema,
  type UserMessage,
} from '../src/index.ts'
import { textBlock } from '../src/core/llm/index.ts'

let idCounter = 0
function nextId(prefix: string): string {
  idCounter += 1
  return `${prefix}-${idCounter}`
}

function systemMessage(text: string): SystemMessage {
  return { id: nextId('system'), role: 'system', content: [textBlock(text)] }
}

function userMessage(text: string): UserMessage {
  return { id: nextId('user'), role: 'user', content: [textBlock(text)], source: { kind: 'user' } }
}

function assistantMessage(content: AssistantMessage['content']): AssistantMessage {
  return { id: nextId('assistant'), role: 'assistant', content }
}

function developerMessage(content: DeveloperMessage['content']): DeveloperMessage {
  return { id: nextId('developer'), role: 'developer', content }
}

const config = { provider: 'deepseek', model: 'deepseek-chat' }
const toolA: ToolSchema = { name: 'a', description: 'tool a', parameters: { type: 'object' } }
const toolB: ToolSchema = { name: 'b', description: 'tool b', parameters: { type: 'object' } }

const isToolResult = (event: SessionEvent): event is SessionEvent<'tool/result'> => event.type === 'tool/result'

test('append 写入事件并从日志派生消息', () => {
  const session = Session.create({ id: 'session-1', createdAt: 1 })
  session.append('turn/start', { turn: 1 })
  session.append('system/message', { turn: 1, step: 0, message: systemMessage('你是爬虫助手') }, { surfaceOp: 'append' })
  session.append('user/message', userMessage('抓取 example.com'), { surfaceOp: 'append' })
  session.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMessage([textBlock('开始抓取')]) },
    { surfaceOp: 'append' },
  )

  assert.equal(session.seq, 4)
  assert.deepEqual(session.deriveMessages().map(message => message.role), [
    'system',
    'user',
    'assistant',
  ])
  assert.equal(session.surface.replaceGeneration, 0)
  assert.equal(session.surface.contentGeneration, 3)

  // 写入后事件被递归冻结，外部引用无法篡改日志。
  const first = session.events()[0]
  assert.ok(first !== undefined)
  assert.throws(() => {
    ;(first as unknown as { seq: number }).seq = 99
  }, TypeError)
})

test('append 拒绝不可序列化的负载，且不改变日志', () => {
  const session = Session.create()
  const before = session.seq
  assert.throws(
    () => session.append('turn/start', { turn: 1n as unknown as number }),
    /JSON/,
  )
  assert.equal(session.seq, before)
})

test('session/end 之后拒绝追加', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  session.end('completed')
  assert.equal(session.isEnded, true)
  assert.throws(() => session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }), /已结束/)
  assert.throws(() => session.end('completed'), /已经结束/)
})

test('replace 遮蔽节点后可派生新历史，来源引用必须完整', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', userMessage('第一问'), { surfaceOp: 'append' })
  const answer = session.append(
    'assistant/message',
    { turn: 1, step: 1, message: assistantMessage([textBlock('第一答')]) },
    { surfaceOp: 'append' },
  )

  // 缺少 sourceEventSeqs：必须覆盖两个被遮蔽节点。
  assert.throws(
    () =>
      session.append(
        'user/message',
        userMessage('摘要'),
        { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: answer.seq } },
      ),
    /sourceEventSeqs/,
  )

  session.append(
    'user/message',
    userMessage('摘要'),
    {
      surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: answer.seq },
      sourceEventSeqs: [user.seq, answer.seq],
    },
  )

  assert.deepEqual(session.deriveMessages().map(message => message.role), ['user'])
  assert.equal(session.surface.replaceGeneration, 1)
  // 原始事件仍在日志里，只是不再出现在消息面。
  assert.equal(session.events().filter(event => event.type === 'user/message').length, 2)
})

test('替换区间必须指向当前消息面节点', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  session.append('user/message', userMessage('hi'), { surfaceOp: 'append' })
  assert.throws(
    () =>
      session.append(
        'user/message',
        userMessage('x'),
        { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] },
      ),
    /不在当前消息面中/,
  )
})

test('快照恢复保留事件、序号与消息历史', () => {
  const session = Session.create({ id: 'snapshot-source', createdAt: 5 })
  session.append('turn/start', { turn: 1 })
  session.append('system/message', { turn: 1, step: 0, message: systemMessage('sys') }, { surfaceOp: 'append' })
  session.append('user/message', userMessage('hi'), { surfaceOp: 'append' })
  session.end('completed')

  const restored = Session.restore(JSON.parse(JSON.stringify(session.snapshot())) as ReturnType<Session['snapshot']>)
  assert.equal(restored.seq, session.seq)
  assert.equal(restored.isEnded, true)
  assert.deepEqual(restored.deriveMessages().map(message => message.role), ['system', 'user'])
})

test('快照恢复保留 partial 标记与 serverToolEcho', () => {
  const session = Session.create()
  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-flash' } }, reason: 'initial',
  })
  const partial: AssistantMessage = {
    id: newMessageId('assistant'), role: 'assistant', content: [textBlock('半句')],
  }
  session.append('assistant/message', {
    turn: 1, step: 1, message: partial, partial: true,
  }, { surfaceOp: 'append' })
  const echoMessage: AssistantMessage = {
    id: newMessageId('assistant'), role: 'assistant', content: [textBlock('带签名')],
    serverToolCalls: [{
      index: 0,
      calls: [{ index: 0, id: 'c', type: 'deepseek_read_url', status: 'completed', signature: 'enc' }],
    }],
  }
  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-flash' } }, reason: 'compaction',
    serverToolEcho: [{ messageId: echoMessage.id, sourceSeq: 1, shadowSeq: 3, message: echoMessage }],
  })

  const restored = Session.restore(JSON.parse(JSON.stringify(session.snapshot())) as ReturnType<Session['snapshot']>)
  const events = restored.events()
  const partialEvent = events.find(event => event.type === 'assistant/message')
  assert.ok(partialEvent !== undefined)
  assert.equal(partialEvent.type, 'assistant/message')
  if (partialEvent.type === 'assistant/message') assert.equal(partialEvent.data.partial, true)
  const echoEvent = events.find(event => event.type === 'request/header' && event.data.serverToolEcho !== undefined)
  assert.ok(echoEvent !== undefined)
  assert.equal(echoEvent.type, 'request/header')
  if (echoEvent.type === 'request/header') {
    const echo = echoEvent.data.serverToolEcho?.[0]
    assert.equal(echo?.messageId, echoMessage.id)
    assert.deepEqual(echo?.message.serverToolCalls?.[0]?.calls[0]?.signature, 'enc')
  }
})

test('restore 拒绝未知且不可忽略的事件类型', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  const snapshot = JSON.parse(JSON.stringify(session.snapshot())) as Record<string, unknown>
  const events = snapshot['events'] as Array<Record<string, unknown>>
  events.push({ type: 'future/unknown', seq: 1, time: 1, data: {} })
  assert.throws(() => Session.restore(snapshot as never), /未知事件类型/)
})

test('fork 复制闭区间前缀，并补齐开放尾部', () => {
  const store = new SessionStore()
  const parent = store.create({ id: 'parent', cwd: '/workspace' })
  parent.append('turn/start', { turn: 1 })
  parent.append('step/start', { turn: 1, step: 1 })
  parent.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMessage([{ type: 'tool-call', id: 'call-1', name: 'search', arguments: '{}' }]),
    },
    { surfaceOp: 'append' },
  )
  parent.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'search', arguments: '{}' })

  const child = store.fork(parent)

  assert.equal(child.header.isSeeded, true)
  assert.equal(child.header.cwd, '/workspace')
  assert.equal(child.inheritedEventCount, parent.seq)
  const tail = child.events().slice(parent.seq).map(event => event.type)
  assert.deepEqual(tail, ['session/end-seed', 'tool/result', 'step/end', 'turn/end'])

  const closers = interruptedTurnClosers(parent.events()).map(event => event.type)
  assert.deepEqual(closers, ['tool/result', 'step/end', 'turn/end'])
})

test('buildForkSeed 拒绝不存在的边界', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  assert.throws(() => buildForkSeed(session.events(), 5), /不是源日志中已存在的事件/)
})

test('请求头规范化、比较与折叠', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  session.append('request/header', { header: { config, tools: [toolA] }, reason: 'initial' })
  session.append('request/header', { header: { config, tools: [toolA, toolB] }, reason: 'change' })

  const folded = foldRequestHeader(session.events())
  assert.equal(folded?.tools?.length, 2)
  assert.equal(canonicalHeader({ config, tools: [] }).tools, undefined)
  assert.equal(headerEquals(canonicalHeader({ config }), canonicalHeader({ config, tools: [] })), true)
  assert.equal(headerEquals(canonicalHeader({ config, tools: [toolA] }), canonicalHeader({ config, tools: [toolB] })), false)
})

test('工具历史折叠基线、新增与删除', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  session.append('request/header', { header: { config, tools: [toolA] }, reason: 'initial' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', { header: { config, tools: [toolA, toolB] }, reason: 'change' })
  const secondHeaderSeq = session.seq - 1
  session.append(
    'developer/message',
    {
      turn: 1,
      step: 1,
      headerSeq: secondHeaderSeq,
      message: developerMessage([{ type: 'tool-addition', toolName: 'b' }]),
    },
    { surfaceOp: 'append' },
  )

  const projection = new ToolHistoryProjection()
  for (const event of session.events()) projection.apply(event)
  const history = projection.snapshot()

  assert.deepEqual(history.tools.map(tool => tool.name), ['a'])
  assert.deepEqual(history.updates.flatMap(update => update.additions.map(tool => tool.name)), ['b'])
})

test('工具新增必须引用包含其定义的更早请求头', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  assert.throws(
    () =>
      session.append(
        'developer/message',
        { turn: 1, step: 1, message: developerMessage([{ type: 'tool-addition', toolName: 'b' }]) },
        { surfaceOp: 'append' },
      ),
    /headerSeq/,
  )
})

test('准备对象释放幂等，发布后可通过 store 查找', () => {
  const store = new SessionStore()
  let released = 0
  const preparation = store.prepare({ id: 'prepared', release: () => { released += 1 } })
  preparation[Symbol.dispose]()
  preparation[Symbol.dispose]()
  assert.equal(released, 1)

  const published = store.publish(store.prepare({ id: 'published' }))
  assert.equal(store.get('published'), published)
  assert.deepEqual(store.list().map(session => session.id), ['published'])
  assert.throws(() => store.publish(SessionPreparation.create(published)), /已经发布/)
})

test('已知事件词汇表覆盖全部内置类型', () => {
  for (const type of [
    'turn/start',
    'turn/end',
    'step/start',
    'step/end',
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/call',
    'tool/result',
    'request/header',
    'session/end-seed',
    'session/end',
  ]) {
    assert.equal(KNOWN_SESSION_EVENT_TYPES.has(type), true, type)
  }
  assert.equal(KNOWN_SESSION_EVENT_TYPES.has('future/unknown'), false)
})

test('interruptedTurnClosers 为未回答的调用补错误结果', () => {
  const session = Session.create()
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMessage([
        { type: 'tool-call', id: 'call-a', name: 'fetch', arguments: '{}' },
        { type: 'tool-call', id: 'call-b', name: 'fetch', arguments: '{}' },
      ]),
    },
    { surfaceOp: 'append' },
  )
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-a', name: 'fetch', arguments: '{}' })
  session.append(
    'tool/result',
    {
      turn: 1,
      step: 1,
      message: {
        id: nextId('tool'),
        role: 'tool',
        toolCallId: 'call-a',
        isError: false,
        source: { kind: 'tool', callId: 'call-a' },
        content: [textBlock('ok')],
      },
    },
    { surfaceOp: 'append' },
  )

  const closers = interruptedTurnClosers(session.events())
  const results = closers.filter(isToolResult)
  assert.equal(results.length, 1)
  assert.equal(results[0]?.data.message.toolCallId, 'call-b')
  assert.equal(results[0]?.data.error?.code, 'TOOL_NOT_STARTED')
  assert.deepEqual(closers.map(event => event.type), ['tool/result', 'step/end', 'turn/end'])
})

test('resume 恢复快照时关闭崩溃遗留的开放轮次', () => {
  const session = Session.create({ id: 'resume-open', createdAt: 1 })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: assistantMessage([
        { type: 'tool-call', id: 'call-1', name: 'fetch', arguments: '{}' },
      ]),
    },
    { surfaceOp: 'append' },
  )
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'fetch', arguments: '{}' })

  const store = new SessionStore()
  const resumed = store.resume(session.snapshot())

  assert.equal(store.get('resume-open'), resumed)
  assert.deepEqual(
    resumed.events().slice(-3).map(event => event.type),
    ['tool/result', 'step/end', 'turn/end'],
  )
  const result = resumed.events().at(-3)
  assert.equal(result?.type, 'tool/result')
  if (result?.type === 'tool/result') {
    assert.equal(result.data.message.toolCallId, 'call-1')
    assert.equal(result.data.message.isError, true)
    assert.equal(result.data.error?.code, TOOL_OUTCOME_UNKNOWN)
  }
  const end = resumed.events().at(-1)
  assert.equal(end?.type, 'turn/end')
  if (end?.type === 'turn/end') assert.deepEqual(end.data.reason, { kind: 'interrupted' })
})

test('resume 与 closeOpenTurn 对已平衡的日志不追加事件', () => {
  const session = Session.create({ id: 'balanced', createdAt: 1 })
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const seq = session.seq

  assert.deepEqual(session.closeOpenTurn(), [])
  const resumed = new SessionStore().resume(session.snapshot())
  assert.equal(resumed.seq, seq)
  assert.deepEqual(resumed.events().map(event => event.type), ['turn/start', 'turn/end'])
})
