# `core/system-prompt`

系统提示词组装。对应上游 `packages/core/system-prompt` 的删减版。

## 公开 API

| 名字 | 说明 |
|---|---|
| `PromptSection` | 可选的 title 与正文 content |
| `SystemPrompt.of(content)` | 用一段正文创建 |
| `SystemPrompt.add(content, options)` | 追加（默认）或前插一段，可带小标题 |
| `SystemPrompt.variable(name, value)` | 定义 `{{name}}` 变量 |
| `SystemPrompt.render()` | 渲染最终字符串 |
| `SystemPrompt.isEmpty` | 是否没有任何有效内容 |
| `SystemPromptInput` | `string \| SystemPrompt` |
| `resolveSystemPrompt(input)` | 统一成最终字符串 |

## 规则

- 段落按加入顺序拼接，空行分隔；`title` 渲染为 `## 标题`。
- `{{name}}` 在 `render()` 时同步替换，变量名允许首尾空白。
- 未定义变量直接抛错，避免把占位符发给模型；变量名必须是合法标识符。
- `Agent` 在构造时调用 `resolveSystemPrompt`，日志和请求里只出现渲染后的文本。

## 与上游的差别

没有固定身份段、运行时事实、工具 schema 来源、全局/Agent 覆盖层，也不做异步组装；
提示词只由调用方显式添加。工具声明仍由请求头独立携带，不混进系统提示词。
