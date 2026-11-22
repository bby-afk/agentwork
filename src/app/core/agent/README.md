# `core/agent`

Agent 是“配置 + 身份”的绑定：系统提示词、模型调用配置、工具注册表、权限策略和一个
Session。它不维护第二份消息历史，所有历史都由会话日志投影。

## 公开 API

| 名字 | 说明 |
|---|---|
| `AgentOptions` | `systemPrompt`（字符串或 `SystemPrompt`）、`config`、`registry` + `policy` 或 `scope`、可选 `maxRounds`（默认 8）、可选 `session` |
| `Agent` | 持有上述字段；`id` 等于会话 id；`systemPrompt` 是渲染后的字符串 |
| `Agent.ensureSystemPrompt(turn)` | 第一次请求前把系统提示词写成 `system/message`（step 0）；已有系统消息时不重复写入 |
| `Agent.history()` | `session.deriveMessages()` 的快捷方式 |

工具可以用 `Scope` 一次传入：

```ts
const scope = Scope.create({ allow: ['network'] })
scope.registerTool(fetchTool)
const agent = new Agent({ systemPrompt: SystemPrompt.of('你是一个网页抓取助手。'), config, scope })
```

## 不变量

- `systemPrompt` 渲染后与 `config.model` 不能为空，`maxRounds` 必须是正整数，配置错误在构造期暴露。
- 系统提示词在构造时渲染一次，日志与请求里只有最终文本，不会出现 `{{变量}}`。
- 系统提示词只在第一次需要模型请求前写入日志，保证“模型看到的”与“日志记录的”一致。
- 历史不在 Agent 内缓存；重新加载会话后直接得到同一份历史。

## 与生产实现的差别

上游的 `packages/core/agent` 是 Agent 句柄、注册表、factory、inbox、模型选择和
`agent/*` 实时事件；创建、恢复、销毁由 Cordis scope 管理，ReAct 驱动在
`core/agent-loop`。这里把 Agent 收敛成纯数据对象，创建即 `new`，生命周期由调用方
持有；其余能力没有实现。
