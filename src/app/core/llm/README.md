# `core/llm`

会话与循环共用的模型协议、DeepSeek 客户端和测试用 Mock 客户端。

## 内容

| 名字 | 说明 |
|---|---|
| `Message` | `system` / `developer` / `user` / `assistant` / `tool` 五种角色 |
| `AssistantContent` | 文本块与工具调用块；一条 assistant 消息可以同时包含两者 |
| `ToolSchema` | 模型可见的工具名、描述和参数 JSON Schema |
| `LlmCallConfig` | provider、model、可选 temperature/maxTokens |
| `ChatClient` | 循环唯一依赖的接口：`chat(request) → ChatResponse` |
| `DeepSeekChatClient` | `POST /chat/completions` 的非流式实现 |
| `MockChatClient` | 按脚本逐轮返回响应，并记录收到的全部请求 |

## DeepSeek 适配

- 默认端点 `https://api.deepseek.com/chat/completions`，可用 `DEEPSEEK_BASE_URL` 覆盖。
- API Key 默认读 `DEEPSEEK_API_KEY`；缺失时在构造期抛 `LlmError('MISSING_API_KEY')`。
- 请求超时默认 120 秒，并与调用方 `AbortSignal` 合并。
- 失败码：`MISSING_API_KEY` / `AUTH` / `RATE_LIMIT` / `HTTP` / `NETWORK` / `ABORTED` / `MALFORMED`。
- `developer` 消息在 OpenAI 兼容接口上映射为 `user`（DeepSeek 没有该角色）。
- 只有工具调用时 assistant `content` 为 `null`，避免部分服务拒绝空字符串。

## 有意省略

上游有 reasoning、流式重组、工具增量、provider 路由和重试策略；这里只保留
“请求 → 一条完整消息”的路径。`ChatResponse.finishReason` 和 `usage` 已解析，
但当前循环没有使用它们。
