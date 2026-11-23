import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MockChatClient,
  newMessageId,
  runTurn,
  textBlock,
  type AssistantMessage,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
} from '../src/index.ts'
import { createAppAgent } from '../src/app/setup.ts'
import {
  createSubagentTool,
  setSubagentFactory,
  type SubagentRequest,
} from '../src/app/plugins/subagent/index.ts'

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return { id: newMessageId('assistant'), role: 'assistant', content }
}

function toolCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage['content'][number] {
  return { type: 'tool-call', id, name, arguments: JSON.stringify(args) }
}

test('subagent 工具把请求转给工厂，并透传客户端、信号与 maxRounds', async () => {
  let captured: SubagentRequest | undefined
  setSubagentFactory(async request => {
    captured = request
    return '子任务结果'
  })
  const client: ChatClient = {
    async chat(): Promise<ChatResponse> {
      return { message: assistant([textBlock('占位')]), finishReason: 'stop' }
    },
  }
  const controller = new AbortController()
  const tool = createSubagentTool({ maxRounds: 3 })
  const result = await tool.execute(
    { question: '  查一下  ' },
    { callId: 'c1', sessionId: 's1', signal: controller.signal, chatClient: client },
  )

  assert.equal(result, '子任务结果')
  assert.equal(captured?.question, '查一下')
  assert.equal(captured?.client, client)
  assert.equal(captured?.signal, controller.signal)
  assert.equal(captured?.maxRounds, 3)
})

test('subagent 工具拒绝空问题与缺少客户端的上下文', async () => {
  setSubagentFactory(async () => '不会走到这里')
  const tool = createSubagentTool()
  await assert.rejects(
    async () => { await tool.execute({ question: '  ' }, { callId: 'c', sessionId: 's' }) },
    /question 不能为空/,
  )
  await assert.rejects(
    async () => { await tool.execute({ question: '问题' }, { callId: 'c', sessionId: 's' }) },
    /没有模型客户端/,
  )
})

test('委派端到端：父 Agent 调用 subagent，子 Agent 用 research 且看不到 subagent 工具', async () => {
  setSubagentFactory(async ({ question, client, signal }) => {
    // 与 setup.ts 的注入一致：固定子 preset，避免递归。
    const child = createAppAgent({ preset: 'research' })
    const result = await runTurn(child, question, client, {
      ...(signal === undefined ? {} : { signal }),
    })
    return result.finalText
  })

  const seen: Array<readonly string[]> = []
  let round = 0
  const client: ChatClient = {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      seen.push(request.tools?.map(tool => tool.name) ?? [])
      round += 1
      if (round === 1) {
        return {
          message: assistant([toolCall('c1', 'subagent', { question: '查一个事实' })]),
          finishReason: 'tool-calls',
        }
      }
      if (round === 2) return { message: assistant([textBlock('子代理答案')]), finishReason: 'stop' }
      return { message: assistant([textBlock('整合结果')]), finishReason: 'stop' }
    },
  }

  const parent = createAppAgent({ preset: 'delegation' })
  const result = await runTurn(parent, '主问题', client)

  assert.equal(result.status, 'completed')
  assert.equal(result.finalText, '整合结果')
  assert.ok(seen[0]?.includes('subagent'), '父 Agent 应该看得见 subagent')
  assert.equal(seen[1]?.includes('subagent'), false, '子 Agent 不该再看得见 subagent')
  const toolResult = parent.session.events().find(event => event.type === 'tool/result')
  assert.ok(toolResult !== undefined && toolResult.type === 'tool/result')
  assert.ok(toolResult.data.message.content[0]?.text.includes('子代理答案'))
})

test('MockChatClient 仍能跑通委派 preset 的装配', () => {
  const agent = createAppAgent({ preset: 'delegation' })
  assert.ok(agent.registry.listTools().some(tool => tool.name === 'subagent'))
  const llm = new MockChatClient([() => assistant([textBlock('完成')])])
  void llm
})
