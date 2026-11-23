# `core/tools`

工具契约、注册表与单次执行。对应上游 `packages/core/tools` 的删减版。

权限判断在 [`../scope`](../scope/)，轮次与事件写入在 [`../agent-loop`](../agent-loop/)；
这一层只回答“工具是什么、如何注册、如何执行一次”。

## 公开 API

| 名字 | 说明 |
|---|---|
| `ToolDefinition` | name、description、parameters、permission、execute |
| `ToolContext` | callId、sessionId、可选 `AbortSignal` |
| `ToolPermission` | `none` / `network` / `filesystem-read` / `filesystem-write` |
| `ToolRegistry` | `registerTool` / `getTool` / `listTools` / `schemas` |
| `ToolInvocation` | 模型给出的 callId 与原始 JSON 参数 |
| `ToolOutcome` | 回灌给模型的文本、`isError` 与可选错误身份 |
| `invokeTool(tool, invocation, context)` | 解析参数、执行、把失败转成错误结果 |

## 规则

- 注册时校验工具名（字母/数字/下划线/短横线）、非空 description、`parameters.type === 'object'`。
- 重复注册同名工具抛错；注销函数只删除自己注册的那个实例。
- `invokeTool` 把参数不是合法 JSON、参数不是对象、工具抛错都转成 `isError: true` 的结果，
  不向上抛；调用与结果的配对由 agent-loop 负责。
- 返回值是字符串就原样回灌，其余值做 `JSON.stringify(value, null, 2)`；`undefined` 渲染为 `null`。

## 与上游的差别

上游还包含 batch/PTC 执行器、完整 JSON Schema 校验、工具展示层、协作式超时和工具事件；
这里只保留单次顺序调用。权限不在本模块做，见 `core/scope`。
