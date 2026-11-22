# `core/scope`

每个 Agent 的工具作用域与最小权限模型。对应上游 `packages/core/scope` 的删减版。

`Scope` 绑定一份 [`ToolRegistry`](../tools/) 和一份 `PermissionPolicy`，决定这个 Agent
能看到、能调用哪些工具。每个 Agent 持有自己的 `Scope` 即可实现工具隔离。

## 公开 API

| 名字 | 说明 |
|---|---|
| `PermissionPolicy` | `allow: ToolPermission[]`，可选 `denyTools: string[]` |
| `PermissionDecision` | `{ allowed: true }` 或带 `reason` 的拒绝 |
| `evaluateToolPermission(registry, name, policy)` | 纯函数权限判断 |
| `Scope` | `registry` + `policy`；`registerTool` / `checkPermission` / `visibleSchemas` |
| `Scope.create(policy)` | 创建带独立注册表的作用域 |

## 规则

- `denyTools` 优先于 `allow`。
- `allow` 必须显式包含工具声明的能力；没有能力的工具应声明 `permission: 'none'`，
  策略里也要包含 `'none'`，否则会被拒绝。
- `visibleSchemas()` 只返回策略允许的工具，供请求头使用。
- `Agent` 接受 `scope`，或分别传 `registry` + `policy`；显式字段优先。

## 边界

这是教学用的最小权限模型，**不是安全沙箱**。它只决定“这个工具是否允许被调用”，
不能限制工具内部的文件、网络或进程行为；真正的隔离仍需要进程或容器约束。
上游用 Cordis scope 管理 per-agent 生命周期与依赖注入，这里只保留作用域和策略。
