/**
 * 出厂 preset 与插件目录。
 *
 * 目录（catalog）等价于上游的插件包：每个条目吃一份 config，交出工具与提示词段落。
 * preset 只是引用它们，所以"改能力集合"改的是这份数据，不是装配代码。
 */

import { DEEPSEEK_WEB_SERVER_TOOLS } from '../../core/llm/index.ts'
import { createCrawlerTools } from '../crawler/index.ts'
import { createFilesystemTools } from '../filesystem/index.ts'
import { createSubagentTool } from '../subagent/index.ts'
import { createFetchPageTool, createWebSearchTool } from '../websearch/index.ts'
import { loadPresetFiles } from './files.ts'
import { PresetRegistry } from './registry.ts'

export { loadPresetFiles, PRESETS_DIR } from './files.ts'
import type { Catalog, CatalogContribution, PresetDefinition } from './types.ts'

/** 取一个布尔配置项。 */
function boolOf(config: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = config[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new Error(`配置项 ${key} 必须是布尔值，收到 ${JSON.stringify(value)}`)
  return value
}

/** 取一个字符串配置项。 */
function stringOf(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`配置项 ${key} 必须是字符串`)
  return value
}

/** 取一个正整数配置项。 */
function numberOf(config: Record<string, unknown>, key: string): number | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`配置项 ${key} 必须是数字`)
  return Math.trunc(value)
}

/** 取一个字符串数组配置项。 */
function stringListOf(config: Record<string, unknown>, key: string): string[] {
  const value = config[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`配置项 ${key} 必须是字符串数组`)
  }
  return [...value]
}

/** 检查没有多余键，把拼错的配置挡在装配期。 */
function rejectUnknownKeys(config: Record<string, unknown>, allowed: readonly string[], plugin: string): void {
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) throw new Error(`${plugin} 不支持配置项 ${key}（可用：${allowed.join(', ')}）`)
  }
}

/** persona 行：交出系统提示词段落，不交工具。 */
function buildPersona(config: Record<string, unknown>): CatalogContribution {
  rejectUnknownKeys(config, ['prefix', 'rules', 'title'], 'persona')
  const prefix = stringOf(config, 'prefix')
  if (prefix === undefined || prefix.trim().length === 0) throw new Error('persona 需要非空的 prefix')
  const rules = stringListOf(config, 'rules')
  const title = stringOf(config, 'title')
  const content = rules.length === 0 ? prefix : [prefix, ...rules.map(rule => `- ${rule}`)].join('\n')
  return { tools: [], prompt: { ...(title === undefined ? {} : { title }), content } }
}

/** 构造插件目录。 */
export function createCatalog(root: string): Catalog {
  return {
    persona: { description: '系统提示词段落', build: buildPersona },
    filesystem: {
      description: 'list_dir / read_file / write_file，路径限制在 root 内',
      build: config => {
        rejectUnknownKeys(config, ['read', 'write', 'outputLimit', 'root'], 'filesystem')
        const configuredRoot = stringOf(config, 'root')
        const outputLimit = numberOf(config, 'outputLimit')
        return {
          tools: createFilesystemTools({
            root: configuredRoot ?? root,
            ...(outputLimit === undefined ? {} : { outputLimit }),
            read: boolOf(config, 'read', true),
            write: boolOf(config, 'write', false),
          }),
        }
      },
    },
    websearch: {
      description: 'web-search 与 fetch_page，需要 network 权限',
      build: config => {
        rejectUnknownKeys(config, ['provider', 'defaultCount', 'fetch', 'outputLimit'], 'websearch')
        const provider = stringOf(config, 'provider')
        if (provider !== undefined && provider !== 'bing' && provider !== 'tavily') {
          throw new Error(`websearch.provider 只能是 bing 或 tavily，收到 ${provider}`)
        }
        const defaultCount = numberOf(config, 'defaultCount')
        const outputLimit = numberOf(config, 'outputLimit')
        const tools = [
          createWebSearchTool({
            ...(provider === undefined ? {} : { provider }),
            ...(defaultCount === undefined ? {} : { defaultCount }),
          }),
        ]
        if (boolOf(config, 'fetch', true)) {
          tools.push(createFetchPageTool(outputLimit === undefined ? {} : { outputLimit }))
        }
        return { tools }
      },
    },
    crawler: {
      description: 'crawl_status / search_series，只读已入库的短剧元数据，不联网',
      build: config => {
        rejectUnknownKeys(config, ['dbPath'], 'crawler')
        const dbPath = stringOf(config, 'dbPath')
        return { tools: createCrawlerTools(dbPath === undefined ? {} : { dbPath }) }
      },
    },
    subagent: {
      description: 'subagent：把子任务交给独立 agent（子 agent 不能再委派）',
      build: config => {
        rejectUnknownKeys(config, ['maxRounds'], 'subagent')
        const maxRounds = numberOf(config, 'maxRounds')
        return { tools: [createSubagentTool(maxRounds === undefined ? {} : { maxRounds })] }
      },
    },
  }
}

/** 出厂 preset：standard 全开，research 只联网，minimal 不给网络。 */
export const SHIPPED_PRESETS: readonly PresetDefinition[] = [
  {
    id: 'standard',
    name: '标准',
    description: '文件读写 + 联网搜索与抓取',
    order: 1,
    plugins: [
      {
        name: 'persona',
        config: {
          prefix: '你是一个运行在服务器上的命令行 agent（模型 {{model}}），可以借助工具完成任务。',
          rules: [
            '文件路径都相对于当前工作目录。',
            '需要最新信息、或不知道具体网址时先用 web-search 拿到候选链接，再用 fetch_page 读正文。',
            '回答中的事实必须来自工具返回的内容。某个来源抓取失败时换一个来源再试。',
            '如果所有来源都拿不到信息，直接说明"没能查到"，禁止用自身先验知识补全事实。',
            '问短剧剧集、集数、更新时间时先用 web-search / fetch_page 联网查证；本地抓取库（crawl_status / search_series）只作为离线兜底或交叉核对，不要优先查。',
            'web-search 没命中时换关键词再搜或换来源，不要因为本地库里有结果就跳过联网。',
            'search_series 返回的 /player/ 播放页地址只是元数据，禁止交给 fetch_page 去抓。',
          ],
        },
      },
      { name: 'filesystem', config: { read: true, write: true } },
      { name: 'websearch', config: { defaultCount: 5 } },
      { name: 'crawler' },
    ],
  },
  {
    id: 'research',
    name: '联网调研',
    description: '只允许读本地文件，回答必须来自联网来源',
    order: 2,
    plugins: [
      {
        name: 'persona',
        config: {
          prefix: '你是一个只做调研的 agent（模型 {{model}}），不修改任何文件。',
          rules: [
            '回答中的事实必须来自 web-search 或 fetch_page 返回的内容。',
            '本地文件只能读取，不要尝试写入。',
            '短剧剧集数、更新时间等优先用 web-search / fetch_page 联网查证；crawl_status / search_series 只作离线兜底，不要优先使用。',
            'web-search 没命中时换关键词或换来源重试，不要因为本地库有结果就不联网。',
            'search_series 给出的 /player/ 播放页地址只是元数据，禁止交给 fetch_page 去抓。',
            '查不到就直说"没能查到"，禁止用自身先验知识补全事实。',
          ],
        },
      },
      { name: 'filesystem', config: { read: true, write: false } },
      { name: 'websearch', config: { defaultCount: 8, fetch: true } },
      { name: 'crawler' },
    ],
  },
  {
    id: 'minimal',
    name: '最小',
    description: '离线排障用：只有只读的文件工具',
    order: 3,
    plugins: [
      {
        name: 'persona',
        config: {
          prefix: '你是一个只能查看本地文件的 agent（模型 {{model}}），没有联网能力。',
          rules: ['需要联网才能确认的事实，直接说明无法确认。'],
        },
      },
      { name: 'filesystem', config: { read: true, write: false } },
      // 保留声明但关掉：看得见这个能力存在，只是没启用。
      { name: 'websearch', id: 'websearch-off', disabled: true },
    ],
  },
  {
    id: 'delegation',
    name: '委派',
    description: '把独立的子任务交给另一个 agent（子 agent 使用 research，不会再次委派）',
    order: 4,
    plugins: [
      {
        name: 'persona',
        config: {
          prefix: '你是一个协调者（模型 {{model}}）。遇到可以独立完成的研究子任务，用 subagent 工具委派，并把结果整合进回答。',
          rules: ['子任务描述要完整，子 agent 看不到当前对话。'],
        },
      },
      { name: 'filesystem', config: { read: true, write: false } },
      { name: 'subagent', config: { maxRounds: 6 } },
    ],
  },
  {
    id: 'deepseek-web',
    name: 'DeepSeek 内置联网',
    description: '用 DeepSeek 服务端内置搜索与读链接调研；模型 deepseek-flash，不挂本地联网工具',
    order: 5,
    model: 'deepseek-flash',
    serverTools: DEEPSEEK_WEB_SERVER_TOOLS,
    plugins: [
      {
        name: 'persona',
        config: {
          // 不用 {{model}}：全局模型变量会被 createPresetRegistry 覆盖成 deepseek-chat。
          prefix: '你是一个使用 DeepSeek 内置联网工具的调研 agent。联网检索与网页读取由服务端自动完成，你不需要调用本地工具。',
          rules: [
            '回答中的事实必须来自服务端搜索或读取到的来源，不要用自己的先验知识补事实。',
            '不要尝试调用 web-search、fetch_page 或抓取库工具；它们在这个 preset 里不存在。',
            '搜索不到或来源不可靠时直接说明"没能查到"，不要编造链接或结论。',
          ],
        },
      },
    ],
  },
]

/**
 * 建好目录、注册全部出厂 preset。
 * @param options - 工作目录、模型名与默认 preset。
 * @returns 立即可用的注册表。
 */
export function createPresetRegistry(options: {
  readonly root: string
  readonly model: string
  readonly defaultId?: string
  /** 关闭磁盘加载，便于测试隔离；默认开启。 */
  readonly loadFiles?: boolean
}): PresetRegistry {
  const loaded = options.loadFiles === false
    ? { definitions: [], errors: [] }
    : loadPresetFiles(options.root)
  const registry = new PresetRegistry({
    catalog: createCatalog(options.root),
    defaultId: options.defaultId ?? 'standard',
    promptVariables: { model: options.model },
    fileErrors: loaded.errors,
  })

  // 先注册出厂 preset，再让磁盘声明按 id 覆盖；返回的反注册函数负责退役旧组合。
  const unregisters = new Map<string, () => void>()
  for (const definition of SHIPPED_PRESETS) {
    unregisters.set(definition.id, registry.register(definition))
  }
  for (const definition of loaded.definitions) {
    const previous = unregisters.get(definition.id)
    if (previous !== undefined) {
      previous()
      unregisters.delete(definition.id)
    }
    unregisters.set(definition.id, registry.register(definition))
  }
  return registry
}
