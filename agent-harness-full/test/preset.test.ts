import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Agent,
  MockChatClient,
  newMessageId,
  runTurn,
  Session,
  textBlock,
  type AssistantMessage,
  type ChatClient,
} from '../src/index.ts'
import { PresetRegistry, definitionProblem } from '../src/plugins/preset/registry.ts'
import { SHIPPED_PRESETS, createCatalog, createPresetRegistry } from '../src/plugins/preset/presets.ts'
import type {
  CatalogContribution,
  CatalogEntry,
  PresetComposition,
  PresetDefinition,
} from '../src/plugins/preset/types.ts'

const MODEL = 'deepseek-test'

/** 只依赖声明里 tag/boom 两个键的目录条目，用来单测注册表本身。 */
function stubCatalog() {
  const probe = {
    description: '测试用',
    build: (config: Record<string, unknown>): CatalogContribution => {
      if (config['boom'] === true) throw new Error('boom 装配失败')
      return { tools: [], prompt: { content: `probe=${String(config['tag'] ?? '')}` } }
    },
  }
  return { probe }
}

/** 只产出一个工具的目录条目，用来检查作用域隔离与代际销毁。 */
function toolCatalog(fallbackName: string): Record<string, CatalogEntry> {
  return {
    probe: {
      description: '测试用',
      build: (config: Record<string, unknown>): CatalogContribution => {
        const name = typeof config['name'] === 'string' ? config['name'] : fallbackName
        return {
          tools: [
            {
              name,
              description: name,
              parameters: { type: 'object', properties: {} },
              permission: 'none',
              execute: async () => name,
            },
          ],
          prompt: { content: `tool=${name}` },
        }
      },
    },
  }
}

/** 用注册表绑一条新会话，返回能直接跑轮的 Agent。 */
function makeAgent(host: PresetRegistry, id?: string): {
  readonly agent: Agent
  readonly composition: PresetComposition
} {
  const session = Session.create()
  const composition = host.bind(session, id)
  const agent = new Agent({
    systemPrompt: composition.systemPrompt,
    config: { provider: 'deepseek', model: MODEL, preset: composition.presetId },
    scope: composition.scope,
    session,
  })
  return { agent, composition }
}

/** 一轮就给出文本回复的脚本客户端。 */
function replyClient(text: string): ChatClient {
  const message: AssistantMessage = { id: newMessageId('assistant'), role: 'assistant', content: [textBlock(text)] }
  return new MockChatClient([() => message])
}

/** 某个 preset 模型真正可见的工具名清单（已按权限过滤）。 */
function toolNames(host: PresetRegistry, id: string): string[] {
  return host
    .compose(id)
    .scope.visibleSchemas()
    .map(schema => schema.name)
    .sort()
}

test('出厂名册：按 order 排序，五条都能装配成功', () => {
  // 关闭磁盘加载：本测试只验证出厂预设，不应被开发者本地的 .agent-harness/presets 干扰。
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL, loadFiles: false })
  assert.deepEqual(
    host.list().map(row => row.id),
    ['standard', 'research', 'minimal', 'delegation', 'deepseek-web'],
  )
  for (const row of host.list()) assert.equal(row.broken, undefined, `${row.id} 装配失败：${row.broken}`)
  assert.equal(host.defaultId, 'standard')
})

test('deepseek-web preset：服务端工具与模型声明，不挂本地联网工具', () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const composition = host.compose('deepseek-web')
  assert.equal(composition.model, 'deepseek-flash')
  assert.deepEqual(composition.serverTools?.map(tool => tool.type), [
    'deepseek_web_search',
    'deepseek_read_url',
  ])
  assert.deepEqual(toolNames(host, 'deepseek-web'), [])
  assert.match(composition.systemPrompt, /内置联网工具/)
  // 出厂的联网 preset 不受影响。
  for (const id of ['standard', 'research']) {
    const other = host.compose(id)
    assert.equal(other.model, undefined, `${id} 不应声明模型`)
    assert.equal(other.serverTools, undefined, `${id} 不应声明服务端工具`)
    assert.ok(toolNames(host, id).includes('web-search'), `${id} 应保留 web-search`)
  }
})

test('作用域隔离：每个 preset 各自一份工具集，互不串门', () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  assert.deepEqual(toolNames(host, 'standard'), [
    'fetch_page',
    'list_dir',
    'read_file',
    'web-search',
    'write_file',
  ])
  assert.deepEqual(toolNames(host, 'research'), [
    'fetch_page',
    'list_dir',
    'read_file',
    'web-search',
  ])
  assert.deepEqual(toolNames(host, 'minimal'), ['list_dir', 'read_file'])

  const a = makeAgent(host, 'standard')
  const b = makeAgent(host, 'minimal')
  assert.notEqual(a.composition.scope, b.composition.scope)
  assert.ok(a.agent.registry.listTools().some(tool => tool.name === 'write_file'))
  assert.ok(!b.agent.registry.listTools().some(tool => tool.name === 'write_file'))
})

test('disabled 行：声明看得见，但不产出工具，权限也不放行', () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const minimal = host.compose('minimal')
  const off = minimal.rows.find(row => row.id === 'websearch-off')
  assert.deepEqual(off?.tools, [])
  assert.equal(off?.disabled, true)
  assert.ok(!minimal.permissions.includes('network'))
  assert.ok(host.compose('standard').permissions.includes('filesystem-write'))
})

test('提示词由声明拼装：{{model}} 在装配期被替换', () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const prompt = host.compose('research').systemPrompt
  assert.ok(prompt.includes(MODEL), prompt)
  assert.ok(!prompt.includes('{{model}}'), '变量没被替换')
  assert.ok(prompt.includes('不修改任何文件'), prompt)
})

test('装配提前发生：坏 preset 只让自己变 broken，不影响别的条目', () => {
  const host = new PresetRegistry({ catalog: stubCatalog(), defaultId: 'ok' })
  host.register({ id: 'ok', plugins: [{ name: 'probe', config: { tag: 'ok' } }] })
  host.register({ id: 'bad-plugin', plugins: [{ name: 'nope' }] })
  host.register({ id: 'bad-config', plugins: [{ name: 'probe', config: { boom: true } }] })

  const broken = new Map(host.list().map(row => [row.id, row.broken] as const))
  assert.equal(broken.get('ok'), undefined)
  assert.match(broken.get('bad-plugin') ?? '', /目录里没有的插件/)
  assert.match(broken.get('bad-config') ?? '', /boom 装配失败/)
  assert.equal(host.compose('ok').systemPrompt.includes('probe=ok'), true)

  // 名册里看得见坏条目，但要建会话时才报错，报错说清是哪条。
  assert.throws(() => host.bind(Session.create(), 'bad-plugin'), /preset bad-plugin 装配失败/)
  assert.throws(() => host.bind(Session.create(), 'nope-at-all'), /未知的 preset：nope-at-all/)
})

test('definitionProblem：拦住空 id、重复行 id、非插件行与非法 config', () => {
  const catalog = stubCatalog()
  const check = (plugins: readonly unknown[]): string | undefined =>
    definitionProblem({ id: 'p', plugins } as unknown as PresetDefinition, catalog)
  assert.equal(check([{ name: 'probe' }]), undefined)
  assert.equal(check([]), undefined)
  assert.match(check([{ name: 'probe', id: 'a' }, { name: 'probe', id: 'a' }]) ?? '', /行 id "a" 重复/)
  assert.match(check([{ config: {} }]) ?? '', /缺少 name/)
  assert.match(check(['probe']) ?? '', /不是插件行/)
  assert.match(check([{ name: 'probe', config: [] }]) ?? '', /config 必须是对象/)
  assert.match(definitionProblem({ id: '  ', plugins: [] }, catalog) ?? '', /id 不能为空/)
})

test('只有没开过轮的会话能换 preset；开过轮之后固定下来', async () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const { agent, composition } = makeAgent(host, 'standard')

  // 空白会话上切换：会话不变，组合换掉，旧 Agent 仍持有原来的作用域。
  const switched = host.bind(agent.session, 'minimal')
  assert.equal(switched.presetId, 'minimal')
  assert.notEqual(switched.scope, composition.scope)
  assert.equal(switched.scope.visibleSchemas().some(schema => schema.name === 'write_file'), false)
  assert.equal(
    composition.scope.visibleSchemas().some(schema => schema.name === 'write_file'),
    true,
  )

  const result = await runTurn(agent, '随便问问', replyClient('好的'))
  assert.equal(result.status, 'completed')
  assert.throws(() => host.bind(agent.session, 'research'), /会话已经开过轮，preset 固定为 minimal/)
})

test('preset 进请求头：日志能折叠回用的是哪一条', async () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const { agent } = makeAgent(host, 'research')
  assert.equal(host.presetForSession(agent.session), null)

  await runTurn(agent, '查一下', replyClient('查到了'))
  assert.ok(agent.session.events().some(event => event.type === 'request/header'))
  assert.equal(host.presetForSession(agent.session), 'research')
  assert.equal(agent.config.preset, 'research')
})

test('退役：定义撤下后老会话照常用，新会话拿不到，release 之后才销毁', async () => {
  const host = new PresetRegistry({ catalog: stubCatalog(), defaultId: 'temp' })
  const unregister = host.register({ id: 'temp', plugins: [{ name: 'probe', config: { tag: 'v1' } }] })
  const { agent } = makeAgent(host, 'temp')

  unregister()
  assert.equal(host.list().some(row => row.id === 'temp'), false)
  assert.equal(host.composedPreset(agent.session.id), 'temp')
  assert.throws(() => host.bind(Session.create(), 'temp'), /未知的 preset：temp/)

  // 已经绑上的会话不受影响，还能跑完一轮。
  assert.equal((await runTurn(agent, '还在用退役组合', replyClient('正常'))).status, 'completed')

  host.release(agent.session.id)
  assert.equal(host.composedPreset(agent.session.id), undefined)

  const again = host.register({ id: 'temp', plugins: [{ name: 'probe', config: { tag: 'v2' } }] })
  assert.equal(host.compose('temp').systemPrompt.includes('probe=v2'), true)
  again()
  assert.throws(() => host.compose('temp'), /未知的 preset：temp/)
})

test('同名 preset 重新注册后，旧组合销毁不会误删新组合', () => {
  const host = new PresetRegistry({ catalog: toolCatalog('first'), defaultId: 'temp' })
  const unregister = host.register({ id: 'temp', plugins: [{ name: 'probe', config: { name: 'first' } }] })
  const old = makeAgent(host, 'temp')
  unregister()
  const reRegister = host.register({ id: 'temp', plugins: [{ name: 'probe', config: { name: 'second' } }] })
  const fresh = makeAgent(host, 'temp')

  // 旧会话释放时触发销毁，新组合必须还挂在表里。
  host.release(old.agent.session.id)
  assert.deepEqual(toolNames(host, 'temp'), ['second'])
  assert.equal(host.compose('temp').scope, fresh.composition.scope)
  reRegister()
})

test('readDocument：把声明渲染成可核对的插件行', () => {
  const host = createPresetRegistry({ root: process.cwd(), model: MODEL })
  const doc = host.readDocument('minimal')
  assert.match(doc, /# preset minimal/u)
  assert.match(doc, /- id: filesystem/u)
  assert.match(doc, /- id: websearch-off\n  name: websearch\n  disabled: true/u)
  // 数组 config 逐项展开，不用 String() 拼成一坨。
  assert.match(host.readDocument('research'), /    rules:\n      - 回答中的事实[\s\S]*\n      - 本地文件只能读取/u)
})

test('目录条目自己校验 config', () => {
  const catalog = createCatalog(process.cwd())
  assert.throws(() => catalog['filesystem']?.build({ write: 'yes' }), /必须是布尔值/)
  assert.throws(() => catalog['websearch']?.build({ provider: 'google' }), /只能是 deepseek/)
  assert.throws(() => catalog['persona']?.build({ prefix: '  ' }), /非空的 prefix/)
  assert.deepEqual(catalog['persona']?.build({ prefix: 'p' }).tools, [])
  assert.equal(
    catalog['websearch']?.build({}).tools.map(tool => tool.name).join(','),
    'web-search',
  )
  assert.equal(
    catalog['webfetch']?.build({}).tools.map(tool => tool.name).join(','),
    'fetch_page',
  )
  assert.throws(() => catalog['webfetch']?.build({ fetch: false }), /不支持配置项 fetch/)
})

test('联网 preset 的 persona 要求用 web-search / fetch_page 查证，且不提本地抓取库', () => {
  for (const id of ['standard', 'research']) {
    const definition = SHIPPED_PRESETS.find(row => row.id === id)
    assert.ok(definition !== undefined, `缺少 ${id} preset`)
    const persona = definition?.plugins.find(row => row.name === 'persona')
    const rules = persona?.config?.['rules']
    assert.ok(Array.isArray(rules), `${id} 的 persona 缺少 rules`)
    const text = (rules as readonly unknown[]).join('\n')
    assert.equal(text.includes('本地抓取库'), false, `${id} 仍提及已删除的本地抓取库`)
    assert.equal(text.includes('search_series'), false, `${id} 仍提及已删除的 search_series`)
    assert.ok(text.includes('web-search') && text.includes('fetch_page'), `${id} 没有要求联网查证`)
  }
})

test('SHIPPED_PRESETS 只引用目录里有的插件', () => {
  const names = Object.keys(createCatalog(process.cwd()))
  for (const definition of SHIPPED_PRESETS) {
    for (const row of definition.plugins) {
      assert.ok(names.includes(row.name), `${definition.id} 引用了未注册的 ${row.name}`)
    }
  }
})
