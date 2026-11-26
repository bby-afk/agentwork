# agent-harness core

从 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 core 包删减出的
最小 agent 内核。目录、公开概念、事件词汇与不变量沿用上游；实现按无依赖 Node API
重写，去掉 Cordis、branded 类型与内部协议包。

| 模块 | 职责 |
|---|---|
| [`agent/`](agent/) | 系统提示词、模型配置与工具作用域的绑定 |
| [`agent-loop/`](agent-loop/) | 一次 ReAct 轮次：模型调用、工具执行、事件写入 |
| [`llm/`](llm/) | 消息/工具/调用配置类型、DeepSeek 非流式客户端、Mock 客户端 |
| [`scope/`](scope/) | 每 Agent 的权限策略与工具作用域 |
| [`session/`](session/) | 追加式事件日志、消息面投影、快照/恢复/fork、恢复收尾 |
| [`system-prompt/`](system-prompt/) | 系统提示词分段组装与变量替换 |
| [`tools/`](tools/) | 工具契约、注册表与单次执行 |

参考的上游 commit、模块映射与简化清单见 [UPSTREAM.json](UPSTREAM.json)（与仓库根目录
的清单一致）。

## 不变量

1. **日志是唯一事实源**：模型历史由 `Session.deriveMessages()` 从事件日志投影。
2. **请求头可重建**：每次请求前写入 `request/header`，任意历史请求都能由最近快照重建。
3. **调用与结果严格配对**：`tool/call` 和 `tool/result` 成对出现；工具失败也回灌给模型。
4. **轮次一定闭合**：正常结束、取消、异常、崩溃恢复和 fork 都会补写 `turn/end`。

## 有意省略

- Cordis 插件/依赖注入、Agent 注册表与 factory、生命周期 scope；
- 常驻驱动器和 inbox（`followup` / `steer` / `inject`）；
- 流式响应、模型重试、上下文压缩、token 计量；
- batch/PTC 工具执行器、完整 JSON Schema 校验、审批与沙箱；
- 磁盘持久化（只有内存注册表和显式快照/恢复）。

## 测试

在仓库根目录运行：

```sh
npm test
npm run typecheck
```

## 许可

MIT，见 [LICENSE](LICENSE)。LICENSE 中保留了上游 DeepSeek 的版权声明。
