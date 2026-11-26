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
| `ChatDeltaHandler` | 流式文本增量回调 `(text: string) => void`，只发文本不发工具信息 |
| `DeepSeekChatClient` | `POST /chat/completions` 的流式 / 非流式实现 |
| `MockChatClient` | 按脚本逐轮返回响应，并记录收到的全部请求 |
| `parseSseData` / `readEventStream` | SSE 帧解析与重组，最终仍返回同一个 `ChatResponse` |

## DeepSeek 适配

- 默认端点 `https://api.deepseek.com/chat/completions`，可用 `DEEPSEEK_BASE_URL` 覆盖。
- API Key 默认读 `DEEPSEEK_API_KEY`；缺失时在构造期抛 `LlmError('MISSING_API_KEY')`。
- 请求超时默认 120 秒，并与调用方 `AbortSignal` 合并。
- 失败码：`MISSING_API_KEY` / `AUTH` / `RATE_LIMIT` / `HTTP` / `NETWORK` / `ABORTED` / `MALFORMED`。
- `developer` 消息在 OpenAI 兼容接口上映射为 `user`（DeepSeek 没有该角色）。
- 只有工具调用时 assistant `content` 为 `null`，避免部分服务拒绝空字符串。
- `LlmCallConfig.serverTools` 可声明 DeepSeek 服务端内置工具（`deepseek_web_search` /
  `deepseek_read_url`），与普通 function 工具并列写入 `tools`，不发送 `tool_choice`。
- 内置工具返回的 `annotations` 与 `server_tool_calls` 挂在 `AssistantMessage` 上，
  随会话日志无损保存，并在下一轮 `toWireMessage` 中原样回传；`signature` 不能重建，
  丢失就读不到之前读过的网页。流式字段从最终 chunk 的 `delta` / `message` 捕获。

## 流式路径

`ChatRequest.onDelta` 一旦提供，`DeepSeekChatClient` 就发送 `stream: true` 与
`stream_options.include_usage`，边读 SSE 边把文本增量交给回调，结束后仍返回
与非流式路径同形的 `ChatResponse`（工具调用按 index 跨帧拼接）。没有回调时
请求体保持 `stream: false`，行为与以前完全一致。

增量只有文本：工具调用的名字与参数不会进入回调，因此不会把工具过程重新带进
对话显示。测试可通过 `DeepSeekChatOptions.fetchImpl` 注入假响应。CLI 只在真实
终端 + 真实模型下逐字输出；`--mock` 与管道模式仍是一行 `agent > …`。

`ChatRequest.onReasoning` 单独接收 DeepSeek reasoner 的 `reasoning_content`，
`ChatResponse.reasoning` 保留完整思考文本；CLI 把它写到 stderr，与 stdout 的
回答分开。只有鉴权/格式错误不重试，网络、429 与 5xx 会按指数退避重试（流式
一旦吐过字就不再重试，避免重复输出）。`usage.inputTokens` 由 agent-loop 的
上下文压缩使用。

## 有意省略

上游有完整的 reasoning 事件、工具增量、provider 路由；这里只保留文本与思考
增量，没有独立的 reasoning 事件类型，也没有常驻的推理呈现层。
