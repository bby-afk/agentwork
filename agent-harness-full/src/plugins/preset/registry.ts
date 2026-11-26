/**
 * preset 注册表：声明、装配、代际保留与会话绑定。
 *
 * 对应上游 `dsh-agent-preset-registry`，保留四条核心语义：
 * 1. 装配提前发生（`register` 时立即构建），失败不抛给调用方，而是作为
 *    `broken` 留在名册里——坏掉一个 preset 不该让整个程序起不来；
 * 2. 每个 preset 有自己的作用域（一份工具注册表 + 一份权限策略），preset 之间
 *    靠作用域隔离，对话循环完全共享，换 preset 不动 `runTurn`；
 * 3. 定义撤下时旧组合进入"退役"状态，正在使用它的会话仍然可用，
 *    最后一个引用释放后才真正销毁；
 * 4. 只有还没开过轮的会话能换 preset，且换完必须能从日志里读出用的是哪个。
 */

import { Scope } from '../../core/scope/index.ts'
import type { Session } from '../../core/session/index.ts'
import { SystemPrompt } from '../../core/system-prompt/index.ts'
import type { ToolPermission } from '../../core/tools/index.ts'
import type {
  Catalog,
  CatalogContribution,
  CompositionRow,
  PresetComposition,
  PresetDefinition,
  PresetRow,
} from './types.ts'

/** 一次装配的产物：作用域 + 提示词 + 每行的可追溯结果。 */
interface Built {
  readonly scope: Scope
  readonly systemPrompt: string
  readonly permissions: readonly ToolPermission[]
  readonly rows: readonly CompositionRow[]
  readonly model?: string
  readonly serverTools?: PresetDefinition['serverTools']
  readonly unregister: () => void
}

/** 一个仍然活着的 preset 组合，带引用计数。 */
interface Generation {
  readonly presetId: string
  readonly built: Built
  users: number
  retired: boolean
  destroyed: boolean
}

/** 判断运行时值是不是普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 检查声明结构，把配置错误挡在装配之前。
 * @param definition - 待注册的 preset。
 * @param catalog - 可引用的插件目录。
 * @returns 第一个问题的一句话描述；结构合法时为 undefined。
 */
export function definitionProblem(definition: PresetDefinition, catalog: Catalog): string | undefined {
  if (definition.id.trim().length === 0) return 'preset id 不能为空'
  if (definition.model !== undefined && (typeof definition.model !== 'string' || definition.model.trim().length === 0)) {
    return `preset ${definition.id}：model 必须是非空字符串`
  }
  if (definition.serverTools !== undefined) {
    if (!Array.isArray(definition.serverTools)) return `preset ${definition.id}：serverTools 必须是工具声明列表`
    for (const tool of definition.serverTools) {
      if (!isRecord(tool) || typeof tool['type'] !== 'string' || tool['type'].length === 0) {
        return `preset ${definition.id}：serverTools 每项都要有非空 type`
      }
    }
  }
  if (!Array.isArray(definition.plugins)) return `preset ${definition.id}：plugins 必须是插件行列表`
  const seen = new Set<string>()
  for (const [index, row] of definition.plugins.entries()) {
    const label = `${definition.id} 第 ${String(index + 1)} 行`
    if (!isRecord(row)) return `${label} 不是插件行（需要带 name 的对象）`
    const name = row['name']
    if (typeof name !== 'string' || name.trim().length === 0) return `${label} 缺少 name`
    const id = typeof row['id'] === 'string' && row['id'].length > 0 ? row['id'] : name
    if (seen.has(id)) return `${label} 的行 id "${id}" 重复`
    seen.add(id)
    if (catalog[name] === undefined) return `${label} 引用了目录里没有的插件 "${name}"`
    const config = row['config']
    if (config !== undefined && !isRecord(config)) return `${label} 的 config 必须是对象`
  }
  return undefined
}

/** 把标量渲染成 YAML 风格的一行值。 */
function yamlScalar(value: unknown): string {
  if (typeof value === 'string') return /[:#"'\n{}]/.test(value) ? JSON.stringify(value) : value
  return String(value)
}

/** 注册表：名册、装配与绑定。 */
export class PresetRegistry {
  /** 磁盘声明里无法解析的文件；能解析但装配失败的 preset 记在 broken 里。 */
  readonly fileErrors: readonly string[]
  private readonly catalog: Catalog
  private readonly promptVariables: Readonly<Record<string, string>>
  private readonly fallbackId: string
  private readonly definitions = new Map<string, PresetDefinition>()
  private readonly broken = new Map<string, string>()
  private readonly generations = new Map<string, Generation>()
  private readonly bindings = new Map<string, Generation>()

  /**
   * @param options - 插件目录、默认 preset 与提示词可用的变量。
   */
  constructor(options: {
    readonly catalog: Catalog
    readonly defaultId: string
    readonly promptVariables?: Readonly<Record<string, string>>
    readonly fileErrors?: readonly string[]
  }) {
    this.catalog = options.catalog
    this.fallbackId = options.defaultId
    this.promptVariables = options.promptVariables ?? {}
    this.fileErrors = options.fileErrors ?? []
  }

  /** 未指定 preset 时使用的标识。 */
  get defaultId(): string {
    return this.fallbackId
  }

  /** 目录里可声明的插件名。 */
  catalogNames(): string[] {
    return Object.keys(this.catalog)
  }

  /**
   * 登记一个 preset 并立刻装配。
   * @param definition - 声明。
   * @returns 注销函数；调用后旧组合退役，正在使用它的会话不受影响。
   */
  register(definition: PresetDefinition): () => void {
    if (this.definitions.has(definition.id)) throw new Error(`preset 重复注册：${definition.id}`)
    this.definitions.set(definition.id, definition)
    const fail = (message: string): (() => void) => {
      this.broken.set(definition.id, message)
      return () => { this.retire(definition.id, undefined) }
    }
    const problem = definitionProblem(definition, this.catalog)
    if (problem !== undefined) return fail(problem)
    let built: Built
    try {
      built = this.build(definition)
    } catch (error) {
      // 装配失败只让名册里这一条变红，不把异常抛回启动流程。
      return fail(error instanceof Error ? error.message : String(error))
    }
    const generation: Generation = { presetId: definition.id, built, users: 0, retired: false, destroyed: false }
    this.generations.set(definition.id, generation)
    return () => { this.retire(definition.id, generation) }
  }

  /** 撤下声明：名册里删掉，组合等引用清零再销毁。 */
  private retire(id: string, generation: Generation | undefined): void {
    this.definitions.delete(id)
    this.broken.delete(id)
    if (generation === undefined) return
    generation.retired = true
    this.collect(generation)
  }

  /**
   * 装配一个组合：逐行喂给目录，汇总工具、提示词段落与权限。
   * @param definition - 声明。
   * @returns 新建的作用域、渲染好的系统提示词与逐行记录。
   */
  private build(definition: PresetDefinition): Built {
    const contributions: CatalogContribution[] = []
    const rows: CompositionRow[] = []
    for (const row of definition.plugins) {
      if (row.disabled === true) {
        rows.push({ id: row.id ?? row.name, plugin: row.name, disabled: true, tools: [] })
        continue
      }
      const entry = this.catalog[row.name]
      if (entry === undefined) throw new Error(`目录里没有插件 "${row.name}"`)
      const contribution = entry.build(row.config ?? {})
      contributions.push(contribution)
      rows.push({
        id: row.id ?? row.name,
        plugin: row.name,
        disabled: false,
        tools: contribution.tools.map(tool => tool.name),
        ...(contribution.prompt === undefined ? {} : { prompt: contribution.prompt.content }),
      })
    }

    const tools = contributions.flatMap(contribution => [...contribution.tools])
    const names = new Set<string>()
    for (const tool of tools) {
      if (names.has(tool.name)) throw new Error(`工具重复声明：${tool.name}`)
      names.add(tool.name)
    }

    const permissions: ToolPermission[] = ['none']
    for (const tool of tools) {
      if (!permissions.includes(tool.permission)) permissions.push(tool.permission)
    }

    const prompt = new SystemPrompt()
    for (const [key, value] of Object.entries(this.promptVariables)) prompt.variable(key, value)
    for (const contribution of contributions) {
      const section = contribution.prompt
      if (section === undefined || section.content.trim().length === 0) continue
      prompt.add(section.content, section.title === undefined ? {} : { title: section.title })
    }
    const systemPrompt = prompt.render()
    if (systemPrompt.trim().length === 0) throw new Error(`preset ${definition.id} 没有系统提示词`)

    const scope = new Scope({ policy: { allow: permissions } })
    const disposers = tools.map(tool => scope.registerTool(tool))
    return {
      scope,
      systemPrompt,
      permissions,
      rows,
      ...(definition.model === undefined ? {} : { model: definition.model }),
      ...(definition.serverTools === undefined ? {} : { serverTools: definition.serverTools }),
      unregister: () => { for (const dispose of disposers) dispose() },
    }
  }

  /** 名册，包含装配失败的行。 */
  list(): PresetRow[] {
    return [...this.definitions.values()]
      .map(definition => {
        const broken = this.broken.get(definition.id)
        return {
          id: definition.id,
          ...(definition.name === undefined ? {} : { name: definition.name }),
          ...(definition.description === undefined ? {} : { description: definition.description }),
          ...(definition.order === undefined ? {} : { order: definition.order }),
          ...(broken === undefined ? {} : { broken }),
        }
      })
      .sort((a, b) => {
        const rank = (value: number | undefined): number => value ?? Number.POSITIVE_INFINITY
        return rank(a.order) - rank(b.order) || a.id.localeCompare(b.id)
      })
  }

  /** 查一条声明的当前状态。 */
  resolve(id?: string): PresetRow {
    const wanted = id ?? this.defaultId
    const found = this.list().find(row => row.id === wanted)
    if (found === undefined) {
      throw new Error(`未知的 preset：${wanted}（可选：${[...this.definitions.keys()].join(', ') || '无'}）`)
    }
    return found
  }

  /** 占用一个仍然可用的组合引用。 */
  private retain(id?: string): Generation {
    const wanted = id ?? this.defaultId
    const generation = this.generations.get(wanted)
    // 退役的组合只服务已经绑上的会话，新会话必须走重新注册的定义。
    if (generation !== undefined && !generation.destroyed && !generation.retired) {
      generation.users += 1
      return generation
    }
    const broken = this.broken.get(wanted)
    if (broken !== undefined) throw new Error(`preset ${wanted} 装配失败：${broken}`)
    throw new Error(`未知的 preset：${wanted}（可选：${[...this.definitions.keys()].join(', ') || '无'}）`)
  }

  /** 引用清零且已退役时才真正销毁。 */
  private collect(generation: Generation): void {
    if (!generation.retired || generation.users !== 0 || generation.destroyed) return
    generation.destroyed = true
    generation.built.unregister()
    // 同名 preset 可能已经被重新注册，别把新组合从表里删掉。
    if (this.generations.get(generation.presetId) === generation) {
      this.generations.delete(generation.presetId)
    }
  }

  /**
   * 把一条会话绑定到某个 preset 的当前组合。
   *
   * 已经开过轮的会话不允许换：工具清单和系统提示词都进了日志，中途换掉会让
   * "模型看到的"与"日志记录的"对不上。
   * @param session - 目标会话。
   * @param id - 指定 preset，省略时用默认值。
   * @returns 用于构造 Agent 的组合。
   */
  bind(session: Session, id?: string): PresetComposition {
    if (session.isEnded) throw new Error(`会话 ${session.id} 已经结束`)
    if (session.events().some(event => event.type === 'turn/start')) {
      throw new Error(`会话已经开过轮，preset 固定为 ${this.composedPreset(session.id) ?? '未知'}；要换请重开会话`)
    }
    const generation = this.retain(id)
    const previous = this.bindings.get(session.id)
    this.bindings.set(session.id, generation)
    if (previous !== undefined) {
      previous.users -= 1
      this.collect(previous)
    }
    return compositionOf(generation)
  }

  /** 只读组合，不给会话建绑定，用于装配前的检查。 */
  compose(id?: string): PresetComposition {
    const generation = this.retain(id)
    generation.users -= 1
    return compositionOf(generation)
  }

  /** 释放某条会话占用的引用。 */
  release(sessionId: string): void {
    const previous = this.bindings.get(sessionId)
    if (previous === undefined) return
    this.bindings.delete(sessionId)
    previous.users -= 1
    this.collect(previous)
  }

  /** 某条会话当前绑定的 preset。 */
  composedPreset(sessionId: string): string | undefined {
    return this.bindings.get(sessionId)?.presetId
  }

  /**
   * 从事件日志折叠出这条会话实际用的 preset。
   *
   * 日志才是事实源：绑定表只活在进程里，能持久化重建的是请求头里的记录。
   * @param session - 目标会话。
   * @returns 最近一次请求头记录的 preset；没有时为 null。
   */
  presetForSession(session: Session): string | null {
    let current: string | null = null
    for (const event of session.events()) {
      if (event.type !== 'request/header') continue
      current = event.data.header.config.preset ?? null
    }
    return current
  }

  /**
   * 渲染一条声明的组成，只读。
   * @param id - preset 标识。
   * @returns 类似插件行的文本，供 `/preset show` 直接打印。
   */
  readDocument(id?: string): string {
    const row = this.resolve(id)
    const definition = this.definitions.get(row.id)
    if (definition === undefined) throw new Error(`未知的 preset：${row.id}`)
    const title = row.name ?? row.id
    const head = `# preset ${row.id}（${title}）${row.description ?? ''}`
    if (definition.plugins.length === 0) return `${head}\n  (没有插件行，只有宿主能力)`
    const body = definition.plugins.map(plugin => {
      const lines = [`- id: ${plugin.id ?? plugin.name}`, `  name: ${plugin.name}`]
      if (plugin.disabled === true) lines.push('  disabled: true')
      if (plugin.config !== undefined) {
        lines.push('  config:')
        for (const [key, value] of Object.entries(plugin.config)) {
          if (Array.isArray(value)) {
            lines.push(`    ${key}:`)
            for (const item of value) lines.push(`      - ${yamlScalar(item)}`)
          } else {
            lines.push(`    ${key}: ${yamlScalar(value)}`)
          }
        }
      }
      return lines.join('\n')
    }).join('\n')
    return `${head}\n${body}${row.broken === undefined ? '' : `\n# 装配失败：${row.broken}`}`
  }
}

/** 把内部装配结果转成对外组合。 */
function compositionOf(generation: Generation): PresetComposition {
  const { built, presetId } = generation
  return {
    presetId,
    scope: built.scope,
    systemPrompt: built.systemPrompt,
    permissions: built.permissions,
    rows: built.rows,
    ...(built.model === undefined ? {} : { model: built.model }),
    ...(built.serverTools === undefined ? {} : { serverTools: built.serverTools }),
  }
}
