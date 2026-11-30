import test from 'node:test'
import assert from 'node:assert/strict'

import { Scope, ToolRegistry, type ToolDefinition } from '../src/index.ts'
import { createFetchPageTool } from '../src/plugins/webfetch/index.ts'
import {
  createWebSearchTool,
  renderResults,
  type SearchResult,
} from '../src/plugins/websearch/index.ts'

/** 测试用 Key：只验证请求头，不访问真实接口。 */
const TEST_KEY = 'test-deepseek-web-key'

/** 临时设置联网 Key 与基址，测试结束后恢复。 */
function withEnv<T>(values: Record<string, string | undefined>, run: () => T | Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const restore = (): void => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  return Promise.resolve()
    .then(run)
    .finally(restore)
}

/** 一段贴近 DeepSeek Search 接口响应的结果：两条正常结果 + 两条残缺结果。 */
const SEARCH_PAYLOAD = {
  results: [
    {
      title: 'DeepSeek V4 发布',
      url: 'https://example.com/a',
      snippet: '短摘要',
      summary: '长摘要：发布日期与主要特性。',
    },
    { title: '第二个来源', url: 'https://example.com/b', snippet: '摘要二', summary: '' },
    { title: '没有链接', url: '/relative' },
    { title: '', url: 'https://example.com/empty-title' },
  ],
}

test('renderResults：命中结果带来源与编号，空结果给出说明', () => {
  const results: readonly SearchResult[] = [
    { title: 'T1', url: 'https://a', snippet: 'S1' },
    { title: 'T2', url: 'https://b', snippet: '' },
  ]
  const text = renderResults('deepseek', results)
  assert.match(text, /^来源=deepseek，命中 2 条：/)
  assert.match(text, /1\. T1\n {3}https:\/\/a\n {3}S1/)
  assert.match(text, /2\. T2/)
  assert.match(renderResults('deepseek', []), /deepseek 没有返回可用结果/)
})

test('createWebSearchTool：注册后模型可见声明与权限', async () => {
  const tool = createWebSearchTool()
  assert.equal(tool.name, 'web-search')
  assert.equal(tool.permission, 'network')
  assert.deepEqual(tool.parameters['required'], ['query'])

  const registry = new ToolRegistry()
  registry.registerTool(tool)
  const [schema] = registry.schemas()
  assert.equal(schema?.name, 'web-search')

  const scope = Scope.create({ allow: ['none'] })
  scope.registerTool(tool)
  assert.equal(scope.visibleSchemas().length, 0, '只放行 none 时联网工具应当隐藏')
})

test('createWebSearchTool：空 query 直接报错，交给工具层回灌失败结果', async () => {
  const tool = createWebSearchTool()
  await assert.rejects(
    () => Promise.resolve(tool.execute({ query: '  ' }, { callId: 'c1', sessionId: 's1' })),
    /query 不能为空/,
  )
})

test('createWebSearchTool：execute 调 DeepSeek Search，带上 Key、条数并映射摘要', async () => {
  const originalFetch = globalThis.fetch
  const requests: { url: string; init: RequestInit | undefined }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init })
    return new Response(JSON.stringify(SEARCH_PAYLOAD), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    await withEnv({ DEEPSEEK_WEB_API_KEY: TEST_KEY, DEEPSEEK_API_KEY: undefined }, async () => {
      const tool = createWebSearchTool()
      const outcome = (await tool.execute(
        { query: 'DeepSeek V4', count: 1 },
        { callId: 'c1', sessionId: 's1' },
      )) as string

      assert.match(outcome, /^来源=deepseek，命中 1 条：/)
      assert.match(outcome, /长摘要：发布日期与主要特性。/)
      assert.doesNotMatch(outcome, /第二个来源/, 'count 应限制返回条数')

      const [request] = requests
      assert.equal(request?.url, 'https://api.deepseek.com/v1/tools/search')
      assert.equal(request?.init?.method, 'POST')
      const headers = request?.init?.headers as Record<string, string>
      assert.equal(headers['authorization'], `Bearer ${TEST_KEY}`)
      assert.deepEqual(JSON.parse(String(request?.init?.body)), {
        query: 'DeepSeek V4',
        count: 1,
        need_content: false,
      })
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createWebSearchTool：优先使用 DEEPSEEK_WEB_API_KEY，没有时回退 DEEPSEEK_API_KEY', async () => {
  const originalFetch = globalThis.fetch
  const auth: string[] = []
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    auth.push(String((init?.headers as Record<string, string>)['authorization']))
    return new Response(JSON.stringify({ results: [] }), { status: 200 })
  }) as typeof fetch
  try {
    await withEnv({ DEEPSEEK_WEB_API_KEY: undefined, DEEPSEEK_API_KEY: 'fallback-key' }, async () => {
      await createWebSearchTool().execute({ query: 'x' }, { callId: 'c1', sessionId: 's1' })
    })
    await withEnv({ DEEPSEEK_WEB_API_KEY: 'web-key', DEEPSEEK_API_KEY: 'fallback-key' }, async () => {
      await createWebSearchTool().execute({ query: 'x' }, { callId: 'c1', sessionId: 's1' })
    })
    assert.deepEqual(auth, ['Bearer fallback-key', 'Bearer web-key'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createWebSearchTool：接口报错时把状态码和错误信息交给工具层', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: { message: 'API Key 无效', type: 'invalid_request_error' } }),
    { status: 401 },
  )) as typeof fetch
  try {
    await withEnv({ DEEPSEEK_WEB_API_KEY: TEST_KEY }, async () => {
      await assert.rejects(
        () => Promise.resolve(createWebSearchTool().execute({ query: 'x' }, { callId: 'c1', sessionId: 's1' })),
        /DeepSeek Search 返回 401：API Key 无效/,
      )
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createFetchPageTool：调 DeepSeek Fetch 并返回 Markdown 正文', async () => {
  const originalFetch = globalThis.fetch
  const requests: { url: string; init: RequestInit | undefined }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init })
    return new Response(
      JSON.stringify({ title: 'Example', content: '正文第一段。\n\n正文第二段。' }),
      { status: 200 },
    )
  }) as typeof fetch
  try {
    await withEnv({ DEEPSEEK_WEB_API_KEY: TEST_KEY, DEEPSEEK_BASE_URL: 'https://proxy.test/v1' }, async () => {
      const tool = createFetchPageTool()
      // 用公网 IP 字面量，避免测试依赖真实 DNS。
      const outcome = (await tool.execute({ url: 'https://8.8.8.8/page' }, { callId: 'c1', sessionId: 's1' })) as string
      assert.equal(outcome, '# Example\n\n正文第一段。\n\n正文第二段。')

      const [request] = requests
      assert.equal(request?.url, 'https://proxy.test/v1/tools/fetch')
      assert.deepEqual(JSON.parse(String(request?.init?.body)), { url: 'https://8.8.8.8/page' })
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createFetchPageTool：正文超过 outputLimit 时截断并标注总字数', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ title: '', content: 'x'.repeat(120) }),
    { status: 200 },
  )) as typeof fetch
  try {
    await withEnv({ DEEPSEEK_WEB_API_KEY: TEST_KEY }, async () => {
      const tool = createFetchPageTool({ outputLimit: 100 })
      const outcome = (await tool.execute({ url: 'https://8.8.8.8/' }, { callId: 'c1', sessionId: 's1' })) as string
      assert.match(outcome, /^x{100}\n…（共 120 字，已截断）$/)
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

/** 工具名与参数需要满足 core 的注册校验，这里做一次合并检查。 */
test('web-search 通过 ToolDefinition 类型约束', () => {
  const tool: ToolDefinition = createWebSearchTool()
  assert.equal(typeof tool.execute, 'function')
})
