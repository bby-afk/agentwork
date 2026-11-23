/**
 * 每个 Agent 的权限与工具作用域（对应生产仓库的 `packages/core/scope`）。
 *
 * 上游用 Cordis scope 管理 per-agent 隔离与生命周期。最小实现保留其中
 * 对当前架构必要的部分：一个 `Scope` 绑定一份工具注册表和一份权限策略，
 * 决定“这个 Agent 能看到、能调用哪些工具”。真正的资源隔离仍依赖进程/
 * 容器，这里只是教学用的最小权限模型。
 */

import type { ToolSchema } from '../llm/index.ts'
import {
  ToolRegistry,
  type ToolDefinition,
  type ToolPermission,
} from '../tools/index.ts'

/** 一个 Agent 的权限策略。 */
export interface PermissionPolicy {
  /** 允许的能力集合。 */
  readonly allow: readonly ToolPermission[]
  /** 显式禁用的工具名，优先级高于 allow。 */
  readonly denyTools?: readonly string[]
}

/** 权限检查结果。 */
export type PermissionDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

/**
 * 按能力白名单与显式禁用判断一次调用。
 * @param registry - 工具注册表。
 * @param name - 工具名。
 * @param policy - 该 Agent 的权限策略。
 * @returns 允许或带原因的拒绝。
 */
export function evaluateToolPermission(
  registry: ToolRegistry,
  name: string,
  policy: PermissionPolicy,
): PermissionDecision {
  const tool = registry.getTool(name)
  if (tool === undefined) return { allowed: false, reason: `工具未注册：${name}` }
  if (policy.denyTools?.includes(name) === true) {
    return { allowed: false, reason: `策略显式禁用了工具 ${name}` }
  }
  if (!policy.allow.includes(tool.permission)) {
    return { allowed: false, reason: `缺少 ${tool.permission} 权限` }
  }
  return { allowed: true }
}

/** 一个 Agent 的工具作用域：注册表 + 权限策略。 */
export class Scope {
  /** 该作用域内的工具注册表。 */
  readonly registry: ToolRegistry
  /** 该作用域的权限策略。 */
  readonly policy: PermissionPolicy

  /**
   * @param options - 权限策略；可注入已有注册表，默认新建。
   */
  constructor(options: { readonly policy: PermissionPolicy; readonly registry?: ToolRegistry }) {
    this.registry = options.registry ?? new ToolRegistry()
    this.policy = options.policy
  }

  /** 用一份策略创建独立作用域。 */
  static create(policy: PermissionPolicy): Scope {
    return new Scope({ policy })
  }

  /**
   * 在作用域内注册工具。
   * @returns 注销函数。
   */
  registerTool(tool: ToolDefinition): () => void {
    return this.registry.registerTool(tool)
  }

  /** 检查当前策略是否允许调用某个工具。 */
  checkPermission(name: string): PermissionDecision {
    return evaluateToolPermission(this.registry, name, this.policy)
  }

  /** 投影出模型可见、且被当前策略允许的工具声明。 */
  visibleSchemas(): ToolSchema[] {
    return this.registry
      .listTools()
      .filter(tool => evaluateToolPermission(this.registry, tool.name, this.policy).allowed)
      .map(({ name, description, parameters }) => ({ name, description, parameters }))
  }
}
