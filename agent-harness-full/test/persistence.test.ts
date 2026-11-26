import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  MockChatClient,
  Session,
  listSessions,
  loadSession,
  newMessageId,
  runTurn,
  saveSession,
  sessionFile,
  textBlock,
  type AssistantMessage,
} from '../src/index.ts'
import { createAppAgent, resumeAppAgent } from '../src/app/setup.ts'

function tempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'agent-harness-persist-'))
}

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

test('saveSession / listSessions / loadSession：快照往返后事件与消息一致', () => {
  const root = tempRoot()
  try {
    const agent = createAppAgent({ preset: 'minimal' })
    // 先写一条系统提示词，保证 history 非空。
    agent.ensureSystemPrompt(1)
    agent.session.append('user/message', {
      id: newMessageId('user'),
      role: 'user',
      content: [textBlock('问题')],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    const usage = { inputTokens: 9, outputTokens: 4 }
    agent.session.append('assistant/message', { turn: 1, step: 1, message: assistant([textBlock('第一版回答')]), usage }, { surfaceOp: 'append' })

    const before = agent.session.events().map(event => event.type)
    const file = saveSession(agent.session, 'alpha', root)
    assert.equal(file, sessionFile('alpha', root))
    assert.deepEqual(listSessions(root), ['alpha'])

    const loaded = loadSession('alpha', root)
    assert.deepEqual(loaded.events().map(event => event.type), before)
    assert.equal(loaded.events().length, agent.session.events().length)
    assert.ok(loaded.deriveMessages().some(message => JSON.stringify(message).includes('第一版回答')))
    const restored = loaded.events().find(event => event.type === 'assistant/message')
    assert.ok(restored !== undefined)
    assert.equal(restored.type, 'assistant/message')
    if (restored.type === 'assistant/message') assert.deepEqual(restored.data.usage, usage)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadSession：恢复崩溃遗留的开放轮次时会补闭合', () => {
  const root = tempRoot()
  try {
    const session = Session.create()
    session.append('turn/start', { turn: 1 })
    writeFileSync(sessionFile('crashed', root), JSON.stringify(session.snapshot()), 'utf8')

    const loaded = loadSession('crashed', root)
    const end = loaded.events().find(event => event.type === 'turn/end')
    assert.ok(end !== undefined)
    assert.equal(end.data.reason.kind, 'interrupted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('会话名校验拒绝路径穿越，坏文件给出明确错误', () => {
  const root = tempRoot()
  try {
    assert.throws(() => sessionFile('../escape', root), /会话名只能包含/)
    assert.throws(() => sessionFile('..', root), /会话名只能包含/)
    writeFileSync(sessionFile('broken', root), 'not json', 'utf8')
    assert.throws(() => loadSession('broken', root), /已损坏/)
    assert.throws(() => loadSession('missing', root), /没有保存的会话/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resumeAppAgent：恢复后沿用日志里记录的 preset 与配置，并可继续提问', async () => {
  const root = tempRoot()
  try {
    const original = createAppAgent({ preset: 'research' })
    const first = await runTurn(original, '第一问', new MockChatClient([() => assistant([textBlock('第一答')])]))
    assert.equal(first.status, 'completed')
    assert.equal(original.config.preset, 'research')
    saveSession(original.session, 'work', root)

    const loaded = loadSession('work', root)
    const resumed = resumeAppAgent(loaded)
    assert.equal(resumed.config.preset, 'research')
    assert.equal(resumed.config.model, original.config.model)
    assert.equal(resumed.systemPrompt, original.systemPrompt)

    const second = await runTurn(resumed, '第二问', new MockChatClient([() => assistant([textBlock('第二答')])]))
    assert.equal(second.status, 'completed')
    assert.equal(second.finalText, '第二答')
    assert.ok(resumed.history().some(message => JSON.stringify(message).includes('第一答')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
