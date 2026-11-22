import test from 'node:test'
import assert from 'node:assert/strict'

import { Scope, ToolRegistry, type ToolDefinition } from '../src/index.ts'
import {
  createWebSearchTool,
  parseBingResults,
  renderResults,
  type SearchResult,
} from '../src/app/plugins/websearch/index.ts'

/** 一段贴近 cn.bing.com 真实结构的结果页片段：两条正常结果 + 两条残缺结果。 */
const BING_HTML = `
<ol id="b_results">
  <li class="b_algo">
    <h2><a href="https://example.com/a" h="ID=SERP">DeepSeek <strong>V4</strong> 发布</a></h2>
    <div class="b_caption"><p>发布日期与主要特性：<b>多模态</b>，更长上下文。</p></div>
  </li>
  <li class="b_algo">
    <h2><a href="https://example.com/b?x=1&amp;y=2">第二个来源 &amp; 备注</a></h2>
    <div class="b_caption"><p>摘要二</p></div>
  </li>
  <li class="b_algo"><div>没有标题也没有链接</div></li>
  <li class="b_algo"><h2><a href="/relative-only">相对链接</a></h2></li>
</ol>
`

test('parseBingResults：解析标题、链接与摘要，跳过残缺结果', () => {
  const results = parseBingResults(BING_HTML, 10)
  assert.equal(results.length, 2)
  assert.deepEqual(results[0], {
    title: 'DeepSeek V4 发布',
    url: 'https://example.com/a',
    snippet: '发布日期与主要特性：多模态，更长上下文。',
  })
  assert.equal(results[1]?.url, 'https://example.com/b?x=1&y=2')
  assert.equal(results[1]?.title, '第二个来源 & 备注')
})

test('parseBingResults：limit 截断条数，摘要超长被裁剪', () => {
  assert.equal(parseBingResults(BING_HTML, 1).length, 1)
  const longSnippet = `x`.repeat(500)
  const [only] = parseBingResults(
    `<li class="b_algo"><h2><a href="https://example.com">T</a></h2><p>${longSnippet}</p></li>`,
    5,
  )
  assert.equal(only?.snippet.length, 320)
})

test('parseBingResults：无 b_algo 节点时返回空数组', () => {
  assert.deepEqual(parseBingResults('<html><body>验证码页面</body></html>', 5), [])
})

test('parseBingResults：内联标签直接摘掉，块级标签折成单个空格', () => {
  const [item] = parseBingResults(
    '<li class="b_algo"><h2><a href="https://example.com">Deep<em>Seek</em> <span>V4</span></a></h2>' +
      '<p>前一段<strong>重点</strong>后一段</p></li>',
    1,
  )
  assert.equal(item?.title, 'DeepSeek V4')
  assert.equal(item?.snippet, '前一段重点后一段')
})

test('parseBingResults：丢掉摘要尾部"阅读更多"按钮文案', () => {
  const [item] = parseBingResults(
    '<li class="b_algo"><h2><a href="https://example.com">T</a></h2>' +
      '<p>正文<em>&hellip;</em> <span class="s">阅读更多</span></p></li>',
    1,
  )
  assert.equal(item?.snippet, '正文…')
})

test('renderResults：命中结果带来源与编号，空结果给出说明', () => {
  const results: readonly SearchResult[] = [
    { title: 'T1', url: 'https://a', snippet: 'S1' },
    { title: 'T2', url: 'https://b', snippet: '' },
  ]
  const text = renderResults('bing', results)
  assert.match(text, /^来源=bing，命中 2 条：/)
  assert.match(text, /1\. T1\n {3}https:\/\/a\n {3}S1/)
  assert.match(text, /2\. T2/)
  assert.match(renderResults('tavily', []), /tavily 没有返回可用结果/)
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

test('parseBingResults：还原实体，未知具名实体直接丢弃', () => {
  const [item] = parseBingResults(
    '<li class="b_algo"><h2><a href="https://example.com/?q=a&amp;b=1">标题 &amp;lt;测试&amp;gt;</a></h2>' +
      '<p>2026年10月18日&ensp;&middot;&ensp;发布&#x2014;次次日<em>&zwj;</em></p></li>',
    1,
  )
  assert.equal(item?.url, 'https://example.com/?q=a&b=1')
  assert.equal(item?.title, '标题 &lt;测试&gt;')
  assert.equal(item?.snippet, '2026年10月18日 · 发布—次次日')
})

/** 假的搜索结果页，用来验证 execute 把 provider 与条数上限都接上了。 */
function stubHtml(query: string): string {
  return `<li class="b_algo"><h2><a href="https://example.com">${query}</a></h2><p>摘要</p></li>`
}

test('createWebSearchTool：execute 走 Bing 并按 count 限条', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    urls.push(url)
    return new Response(stubHtml('DeepSeek V4') + stubHtml('DeepSeek V4'), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  }) as typeof fetch
  try {
    const tool = createWebSearchTool()
    const outcome = (await tool.execute(
      { query: 'DeepSeek V4', count: 1 },
      { callId: 'c1', sessionId: 's1' },
    )) as string
    assert.match(String(outcome), /^来源=bing，命中 1 条：/)
    assert.match(urls[0] ?? '', /^https:\/\/cn\.bing\.com\/search\?q=DeepSeek/)
    assert.equal(parseBingResults(stubHtml('DeepSeek V4'), 5).length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

/** 工具名与参数需要满足 core 的注册校验，这里做一次合并检查。 */
test('web-search 通过 ToolDefinition 类型约束', () => {
  const tool: ToolDefinition = createWebSearchTool()
  assert.equal(typeof tool.execute, 'function')
})
