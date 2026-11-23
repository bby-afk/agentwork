import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  evaluateToolPermission,
  invokeTool,
  Scope,
  ToolRegistry,
  type ToolDefinition,
} from '../src/index.ts'

/** 一个可选覆盖的 echo 工具。 */
function echoTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'echo',
    description: '原样返回文本',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    permission: 'none',
    execute: args => `echo:${String(args['text'] ?? '')}`,
    ...overrides,
  }
}

test('ToolRegistry：注册校验、重复注册与注销', () => {
  const registry = new ToolRegistry()
  assert.throws(() => registry.registerTool(echoTool({ name: '1bad' })), /工具名不合法/)
  assert.throws(() => registry.registerTool(echoTool({ description: ' ' })), /缺少 description/)
  assert.throws(
    () => registry.registerTool(echoTool({ parameters: { type: 'string' } })),
    /parameters.type/,
  )

  const unregister = registry.registerTool(echoTool())
  assert.equal(registry.listTools().length, 1)
  assert.throws(() => registry.registerTool(echoTool()), /工具重复注册/)

  unregister()
  assert.equal(registry.getTool('echo'), undefined)

  // 旧注销函数不能误删后来注册的同名工具。
  registry.registerTool(echoTool())
  unregister()
  assert.equal(registry.listTools().length, 1)
})

test('ToolRegistry：投影成模型可见的工具声明', () => {
  const registry = new ToolRegistry()
  registry.registerTool(echoTool())
  assert.deepEqual(registry.schemas(), [{
    name: 'echo',
    description: '原样返回文本',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  }])
})

test('invokeTool：解析参数、渲染结果，失败转为错误结果', async () => {
  const tool = echoTool()
  const context = { sessionId: 'session-1' }

  const ok = await invokeTool(tool, { callId: 'c1', arguments: '{"text":"hi"}' }, context)
  assert.deepEqual(ok, { content: 'echo:hi', isError: false })

  const empty = await invokeTool(tool, { callId: 'c2', arguments: '' }, context)
  assert.equal(empty.content, 'echo:')

  const invalidJson = await invokeTool(tool, { callId: 'c3', arguments: '{oops' }, context)
  assert.equal(invalidJson.isError, true)
  assert.equal(invalidJson.error?.code, 'TOOL_ARGUMENTS_INVALID')

  const notObject = await invokeTool(tool, { callId: 'c4', arguments: '[]' }, context)
  assert.equal(notObject.error?.code, 'TOOL_ARGUMENTS_INVALID')

  const throwing = await invokeTool(
    echoTool({ execute: () => { throw new Error('boom') } }),
    { callId: 'c5', arguments: '{}' },
    context,
  )
  assert.equal(throwing.isError, true)
  assert.equal(throwing.error?.code, 'TOOL_EXECUTION_FAILED')
  assert.match(throwing.content, /boom/)

  const undef = await invokeTool(
    echoTool({ execute: () => undefined }),
    { callId: 'c6', arguments: '{}' },
    context,
  )
  assert.equal(undef.content, 'null')

  const object = await invokeTool(
    echoTool({ execute: () => ({ ok: true }) }),
    { callId: 'c7', arguments: '{}' },
    context,
  )
  assert.equal(object.content, '{\n  "ok": true\n}')
})

test('invokeTool：把 callId、sessionId 与取消信号传给工具', async () => {
  const controller = new AbortController()
  let seen: { callId: string; sessionId: string; signal: AbortSignal | undefined } | undefined

  const tool = echoTool({
    execute: (_args, context) => {
      seen = { callId: context.callId, sessionId: context.sessionId, signal: context.signal }
      return 'ok'
    },
  })

  await invokeTool(tool, { callId: 'call-9', arguments: '{}' }, {
    sessionId: 'session-9',
    signal: controller.signal,
  })

  assert.deepEqual(seen, {
    callId: 'call-9',
    sessionId: 'session-9',
    signal: controller.signal,
  })
})

test('scope：能力白名单、显式禁用与未注册工具', () => {
  const registry = new ToolRegistry()
  registry.registerTool(echoTool())
  registry.registerTool(echoTool({ name: 'fetch', permission: 'network' }))

  assert.deepEqual(evaluateToolPermission(registry, 'echo', { allow: ['none'] }), { allowed: true })
  assert.deepEqual(
    evaluateToolPermission(registry, 'echo', { allow: ['none'], denyTools: ['echo'] }),
    { allowed: false, reason: '策略显式禁用了工具 echo' },
  )
  assert.deepEqual(
    evaluateToolPermission(registry, 'fetch', { allow: ['none'] }),
    { allowed: false, reason: '缺少 network 权限' },
  )
  assert.deepEqual(
    evaluateToolPermission(registry, 'missing', { allow: ['none'] }),
    { allowed: false, reason: '工具未注册：missing' },
  )
})

test('scope：只向模型暴露被策略允许的工具，并可直接绑定到 Agent', () => {
  const scope = Scope.create({ allow: ['none'] })
  scope.registerTool(echoTool())
  scope.registerTool(echoTool({ name: 'fetch', permission: 'network' }))

  assert.deepEqual(scope.visibleSchemas().map(schema => schema.name), ['echo'])
  assert.deepEqual(scope.checkPermission('fetch'), { allowed: false, reason: '缺少 network 权限' })

  const agent = new Agent({
    systemPrompt: '测试',
    config: { provider: 'deepseek', model: 'deepseek-chat' },
    scope,
  })
  assert.equal(agent.registry, scope.registry)
  assert.equal(agent.policy, scope.policy)
})
