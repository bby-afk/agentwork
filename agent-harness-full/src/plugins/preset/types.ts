/**
 * preset 的数据形状。
 *
 * 对齐上游 `packages/preset`：一个 preset 就是"若干行插件声明 + 展示元数据"，
 * 声明里只写插件名和 config，能力由目录（catalog）解析成真正的工具。
 * 这样"这个 Agent 能看见什么"是数据，不是装配代码里的分支。
 */

import type { ServerTool } from '../../core/llm/index.ts'
import type { Scope } from '../../core/scope/index.ts'
import type { ToolDefinition, ToolPermission } from '../../core/tools/index.ts'

/**
 * 把 preset 标识挂进请求头配置。
 *
 * 核心的事件词汇表 `KNOWN_SESSION_EVENT_TYPES` 是封闭集合，本包又不改 core，
 * 所以不新增事件类型，而是借用已有的 `request/header`：它本来就记录每次请求的
 * 模型配置与工具清单，preset 正是这份清单的来源。好处是 preset 选择会随日志
 * 一起落盘，`fork` 与 `restore` 也不会因为遇到陌生类型而拒绝重建。
 */
declare module '../../core/llm/index.ts' {
  interface LlmCallConfig {
    /** 组装这份请求头时使用的 preset 标识。 */
    readonly preset?: string
  }
}

/** preset 里的一行插件声明，对应上游 Cordis 的插件行。 */
export interface PresetPluginRow {
  /** 目录里的插件名，例如 `persona`、`filesystem`。 */
  readonly name: string
  /** 行标识，用于文档渲染与重复检查；省略时用 name。 */
  readonly id?: string
  /** 交给该插件的配置，语义由目录条目自己解释。 */
  readonly config?: Record<string, unknown>
  /** 关掉这一行：装配时跳过，但在文档里仍然看得见。 */
  readonly disabled?: boolean
}

/** 一个 preset 的声明。 */
export interface PresetDefinition {
  /** 稳定标识，会话记录的就是它。 */
  readonly id: string
  /** 展示名，省略时用 id。 */
  readonly name?: string
  /** 一句话说明这个 preset 干什么。 */
  readonly description?: string
  /** 列表排序，越小越靠前，省略时排最后。 */
  readonly order?: number
  /** 这个 preset 指定的模型；存在时覆盖全局默认与命令行模型。 */
  readonly model?: string
  /** 服务端内置工具声明；调用在服务端完成，不产生本地工具。 */
  readonly serverTools?: readonly ServerTool[]
  /** 能力清单。 */
  readonly plugins: readonly PresetPluginRow[]
}

/** 名册里的一行；装配失败的 preset 依然出现在这里，只是带 broken。 */
export interface PresetRow {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly broken?: string
}

/** 一行声明装配后的可见结果，供 `/preset show` 渲染。 */
export interface CompositionRow {
  readonly id: string
  readonly plugin: string
  readonly disabled: boolean
  readonly tools: readonly string[]
  readonly prompt?: string
}

/** 目录条目装配出来的内容。 */
export interface CatalogContribution {
  /** 要注册进作用域的工具。 */
  readonly tools: readonly ToolDefinition[]
  /** 追加到系统提示词的一段。 */
  readonly prompt?: { readonly title?: string; readonly content: string }
}

/** 一个插件条目：吃 config，吐工具与提示词段落。 */
export interface CatalogEntry {
  readonly description: string
  /**
   * 按 config 装配。
   * @param config - 声明里给出的配置对象。
   * @returns 该行的产出；配置不合法时应直接抛错，由注册表记成 broken。
   */
  build(config: Record<string, unknown>): CatalogContribution
}

/** 插件名到装配函数。 */
export type Catalog = Readonly<Record<string, CatalogEntry>>

/** 装配完成、可以直接造 Agent 的组合。 */
export interface PresetComposition {
  readonly presetId: string
  readonly scope: Scope
  readonly systemPrompt: string
  readonly permissions: readonly ToolPermission[]
  readonly rows: readonly CompositionRow[]
  readonly model?: string
  readonly serverTools?: readonly ServerTool[]
}
