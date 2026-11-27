# `src/tui`

honeydew chicken frame 的全屏终端界面：同一个会话内核的另一层皮，`npm start` 启动。

## 分层

| 文件 | 职责 |
| --- | --- |
| `ansi.ts` | 终端原语：SGR 样式、七套主题（dark/light/mono/nord/dracula/solarized/github）与主题切换、备用屏控制、显示宽度与按宽度折行（东亚字占两格） |
| `animation.ts` | 像素机器人动画：`renderScene`/`renderDynamicWelcome` 生成 CLI 同款完整卡，`renderCompactWelcome` 生成 TUI 的 6 行紧凑卡（3 行迷你赛道 + 运行信息 + 按键）；原地重绘脚本 DECSC/DECRC 不写换行 |
| `welcome.ts` | 完整欢迎卡边框与字段排版：可传入 `scene` 替换字标行；CLI 与 TUI 的单栏回退共用 |
| `hero.ts` | 大画板：`renderArcadeSplash` 全屏街机启动页（备用屏），`renderCockpitWelcome` 18 行双栏指挥舱（左侧 7 行机器人场景、右侧运行信息）；5 行 `HONEYDEW` 方块字 + `CHICKEN FRAME` 副标，3 秒一次流光 |
| `composer.ts` | 3 行输入框：顶栏品牌/preset/模型/状态/token，中行输入与横向滚动，底栏快捷键/思考摘要/队列 |
| `answer-box.ts` | 回答区：`── agent ──` 强调行 + 裸 Markdown + 可选 `耗时 · ↑↓ tok` 页脚；不再套外层方框 |
| `thinking.ts` | 思考动画：旋转帧、字数、耗时与最近思考片段；由底部状态行复用，轮次结束后清除 |
| `markdown.ts` | 把模型回复渲染成样式行：标题、列表、围栏代码、引用、加粗/代码/链接 |
| `transcript.ts` | 会话事件 → 屏幕条目的投影（`user` / `answer` / `tool` / `notice`）；`answer` 带耗时与 token，`showToolActivity` 走追加式工具摘要，`currentTool()` 供输入框状态显示实时工具 |
| `app.ts` | 交互循环：启动页 → 指挥舱 + 输入框 → 第一次提交后折叠紧凑卡；raw mode 按键、60ms 轮询事件、逐帧重绘、取消与待处理队列 |
| `main.ts` | 入口：读 `.env`、按 `--preset` 绑定能力集合、按 `--theme` 定配色、装配模型客户端、检查 TTY |

## 关键设计

- **屏幕只是投影**。渲染所需的一切都从 `session.snapshotEvents(cursor)` 读出来，TUI
  自己不留账本；所以界面崩了不影响事实源，`/events` 看到的顺序和屏幕一致。
- **工具过程只显示一行摘要**。TUI 用 `{ showToolActivity: true }`：工具执行中只在输入框状态栏
  显示「调用中 X」（`currentTool()`），`tool/result` 到达后追加一条 `▶ 名称 · 388 ms`；
  耗时取两条事件的 `time` 差，不含参数与结果正文。已写入回滚的行永不改写。调试完整轨迹时
  仍可给 `TranscriptProjector` 传 `{ showTools: true }` 恢复 `●` → `▶` 的就地翻转（仅适合整屏重绘）。
- **轮询而不是回调**。`core` 没有事件订阅口，也不为 UI 开一个（`core` 保持只读），
  所以这里每 60ms 拉一次增量事件。代价是最多 60ms 的显示延迟，换来的是零侵入。
- **一轮进行中可以接着提问**。回车进队列，状态栏 `待处理 N` 就是队列长度；队列在当前轮
  结束后按顺序执行，不会让两个 `turn` 在日志里交叠。
- **preset 写在状态栏，切换有门槛**。状态栏第二字段就是当前能力集合（`deepseek/deepseek-chat · standard · …`）；
  `/preset switch <id>` 只在会话还没开过轮时生效，否则屏幕上直接回注册表给的拒绝原因，不会悄悄换。
- **启动态与工作区分开**。启动时在备用屏里显示全屏街机厅，回车/ESC 进入工作区；
  工作区顶部先是 18 行指挥舱大卡，第一次提交后自动折叠成 6 行紧凑卡（标题 + 3 行机器人赛道 +
  运行信息 + 按键提示），给对话区让出空间。工作区本身不用备用屏，问答纯追加，
  可用终端原生回滚（滚轮 / Shift-PgUp）查看完整历史。
- **只追加已渲染的条目**。`appendedCount` 记录已写入 stdout 的投影条目数，新事件到达后只把新增
  条目渲染一次；`/reset` 会清零并写一行边界说明。已经写进回滚的内容无法擦除。
- **动画与事件轮询分离**。60ms 循环拉事件并重绘 3 行输入框，100ms ticker 只重绘顶部欢迎卡；
  两者互不阻塞，动画逻辑是纯函数、可单测。
- **东亚宽度**。换行按显示宽度算，中文没有空格也能折行，长 URL 硬切且绝不越界。
- **主题只换颜色，不换布局**。`ansi.ts` 里七套主题按同一组语义键（`user`/`toolDone`/`meta`、
  新增的 `accent`/`border`/`thinking`/`success`…）取值，
  `setTheme` 就地改写导出的 `theme` 对象，所以下一帧所有渲染代码自动跟着变；`mono` 只用粗细/斜体/下划线/反白，
  在没有真彩色的终端里也不会糊。切换后同一段回答、同一张欢迎卡的每行宽度都与切换前一致，这是单测里显式断言过的。

## 按键

启动页：`回车` 进入工作区，`Esc` 跳过，`Ctrl+C` 退出。工作区内：

| 键 | 作用 |
| --- | --- |
| 回车 | 提问；运行中则排进队列 |
| `↑` / `↓` | 翻阅最近 100 条输入（命令也记录），↓ 回到底部恢复草稿 |
| `Esc` | 取消当前轮次（会话保留）；空闲时清空输入 |
| `Ctrl+C` | 空闲时退出；运行中同 `Esc` |
| `Ctrl+D` | 输入为空时退出 |
| 滚轮 / `Shift+PgUp` | 终端原生回滚查看历史（`PgUp/PgDn` 不再拦截） |
| `Ctrl+L` | 分层模式下无操作（不接管清屏） |
| `/help` `/preset` `/theme` `/tools` `/history` `/events` `/reset` `/quit` | 命令；`/preset`、`/theme` 后接 `list` 看名册，`/preset switch <id>` 换能力集合 |

非 TTY 环境（管道、CI）直接拒绝启动并提示改用 `npm run chat`。
