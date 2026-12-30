# miniHarness

## Python 分支

使用 Python 3.12，在项目根目录执行 `uv sync --locked` 后运行 `uv run python -m mini_harness --repl`。已有的 `.env` 和会话格式可以复用。

[Python 版逐章说明与调试指南](PYTHON.md) · [Python 源码](mini_harness/) · [离线测试](tests/)

## TypeScript 版对照说明

参考 xiangxxia 的《从0到1手搓一个 Agent Harness》，用 TypeScript 和 Node.js 24 逐章实现一个命令行智能体。模型决定是否需要工具，程序负责执行、保存结果和控制循环。

## 第 1 章 · 工程准备

安装 Node.js 24 后，在仓库根目录执行 `npm ci` 安装项目依赖，再用 `npm run check` 检查源码。Node 直接执行 TypeScript 文件，开发时无需编译产物。

按原文顺序阅读各章提交。前一章的临时实现会被后续章节替换，例如第 3 章的内存历史最终由第 6 章的 JSONL 事件重建。原文仅列出核心片段，省略的类型、连接代码和异常处理在本项目中补齐。

最小对话 → 多轮上下文 → 工具调用 → Agent Loop → 会话持久化 → 工具系统 → 对外协议 → 上下文压缩 → MCP → 子智能体

每个非空 TypeScript 代码行都有中文注释。包清单和锁文件使用标准 JSON。

## 第 2 章 · 最小对话

首次使用且没有 `.env` 时，在根目录运行 `Copy-Item .env.example .env` 创建本地配置，设置 `OPENAI_API_KEY`、`OPENAI_MODEL`，可选 `OPENAI_BASE_URL`（默认 `https://api.openai.com/v1`）。运行 `npm start -- "你好"`，按 Ctrl-C 取消。默认使用 SSE，设置 `STREAM=0` 可一次性返回。用 `npm test` 运行离线测试。

## 第 3 章 · 多轮上下文与会话控制

执行 `npm start` 或 `npm start -- --repl` 进入多轮会话，输入 `/exit` 退出。请求中按 Ctrl-C 取消本轮，空闲时连续按两次退出。取消和失败的问答不会进入后续上下文。

## 第 4 章 · 工具调用

向支持工具调用的模型提问“现在几点？”。模型请求 `get_current_time` 后，程序按 `tool_call_id` 写回时间，再次请求模型。每个问题最多请求模型五次。

默认由模型选择是否调用工具。若任务必须先查时间，在交互终端执行 `npm start -- --tool get_current_time "查询当前时间，原样返回工具给出的时间"`，看到审批提示后输入 `y`。在 `.env` 设置 `STREAM=0` 可测试非流式调用，`STREAM=1` 使用流式调用。

`--tool` 仅用于单次提问。第一步通过 `tool_choice` 指定一个已注册工具，结果回填后恢复自动选择。若服务忽略指定工具、返回其他调用或输出被截断，程序会报告错误。工具仍需通过参数校验和用户审批。

## 第 5 章 · Agent Loop 与并行工具

`runAgentLoop` 在同一轮并发执行多个工具，按调用顺序回填结果。可要求模型“同时调用 sleep_ms 等待 500 毫秒并查询时间”。轮次、工具参数和结果写入标准错误，可能包含用户输入。达到请求上限仍未得到答案时停止，不执行无法回填给模型的最后一批工具。

同一个问题中，如果连接重置且当前请求尚未输出正文，最多重试一次模型请求，计入五次上限。程序沿用会话中已保存的工具结果。重试可能产生额外模型费用。已输出部分正文、用户取消或服务返回 HTTP 错误时不自动重试。

## 第 6 章 · 会话持久化与恢复

启动时显示会话编号。下次运行前在 PowerShell 中设置 `$env:SESSION_ID='之前的编号'` 即可恢复。省略编号创建新会话。日志保存在 `.sessions/<编号>.jsonl`，取消只在重放时撤销，原始输入与工具结果仍以明文保留。请勿让多个进程同时写入同一会话。

## 第 7 章 · 插件、工具注册表与审批管线

插件按依赖顺序注册。调用先检查工具名、JSON 和参数结构，再串行审批。终端输入 `y` 或 `yes` 同意，其他输入和非交互环境默认拒绝。审批通过的工具可并发执行，默认超时 30 秒。工具失败返回 `error:` 文本，用户取消则结束整轮。超时会发出中断信号，工具实现需配合停止。

## 第 8 章 · 标准输入输出协议

用 `npm start --silent -- --stdio` 启动服务，每行发送一个 JSON 对象。一次处理一个问题，等最终回复后再提下一个。

| 操作 | 输入示例 |
| --- | --- |
| 提问 | `{"id":1,"method":"prompt","params":{"message":"现在几点？","sessionId":"demo"}}` |
| 审批 | `{"id":2,"method":"approval","params":{"approvalId":"替换为收到的编号","outcome":"allow"}}` |
| 取消 | `{"id":3,"method":"cancel","params":{"requestId":1}}` |
| 退出 | `{"id":4,"method":"shutdown"}` |

若要指定首轮工具，可在 `prompt` 的 `params` 中加上 `"tool":"get_current_time"`。审批通知含工具名、参数和 `approvalId`，决定为 `allow` 或 `deny`。最终回复的 `result` 含 `sessionId` 和 `text`，失败时返回 `error`。

## 第 9 章 · 上下文压缩

开始新问题前估算历史开销。超过 `COMPACT_THRESHOLD`（默认 12000）时，用一次额外的非流式模型请求总结旧轮次。保留预算 `COMPACT_KEEP` 默认 4000，至少保留最近一个完整问答。系统提示单独添加，摘要请求不传任何工具。预算按字符估算，无法保证超长单轮一定适配模型窗口。

## 第 10 章 · MCP 工具

可选执行 `Copy-Item mcp.example.json mcp.json` 启用本地示例。启动时读取 `mcpServers`，按配置运行子进程，并把服务说明加入系统提示。只使用自己信任的配置，启动命令在工具审批之前执行。

可让模型调用 `mcp__demo__echo` 回传文本、`mcp__demo__boom` 演示错误，或 `mcp__demo__slow` 等待 6000 毫秒观察 5000 毫秒的服务超时。退出时关闭客户端。

## 第 11 章 · 子智能体

可以提问“请用 subagent 委派任务，只回答 1+1 的结果，再原样告诉我”。委派包含简述 `description` 和独立任务 `prompt`。子智能体拥有独立日志、系统提示和工具注册表，可使用内置工具与已连接的 MCP 工具，不能再次委派。主任务和子任务共用审批通道，工具返回值只含最终文本。

## 第 12 章 · 源码导读与验收

可以从一次“现在几点”读懂主流程。[命令行](src/cli.ts)把问题交给 [runTurn](src/turn.ts)，由它准备历史和系统提示。接着 `runAgentLoop` 请求模型。如果模型选择了 `get_current_time`，程序就校验参数、申请审批、执行工具，把结果和原调用编号写进会话。下一次请求会带上这条结果，模型给出正文后循环结束。

| 原文章节 | 源码入口 | 重点 |
| --- | --- | --- |
| 2–3 | [llm](src/llm.ts) · [sse](src/sse.ts) · [repl](src/repl.ts) | 解析模型响应、输出正文、响应中断 |
| 4–5 | [tools](src/tools.ts) · [turn](src/turn.ts) · [chat](src/chat.ts) | 声明本地工具、并发执行、按顺序回填 |
| 6、9 | [session](src/session.ts) · [compact](src/compact.ts) | 从事件重建历史，恢复和压缩时保护工具调用与结果的配对 |
| 7 | [plugins](src/plugins.ts) · [registry](src/registry.ts) · [pipeline](src/pipeline.ts) | 插件决定工具来源，注册表保管工具，执行管线依次查找、解析、校验、审批和限时执行 |
| 8 | [stdio](src/stdio.ts) · [approvals](src/approvals.ts) | 接收外部请求，把审批决定交给当前调用 |
| 10 | [MCP 服务端](scripts/mcp-server.ts) · [MCP 客户端](src/mcp.ts) | 服务端逐行处理 JSON-RPC，客户端用 SDK 连接子进程并转发调用 |
| 11 | [subagent](src/subagent.ts) | `createSubagentTool` 在新会话中复用 `runAgentLoop`，只返回最终文本 |

### 原文片段与补充实现

- 保留原文的轮次循环、`Promise.all` 并发、事件重放、五步工具管线和子智能体结构。服务附带的 `reasoning_content` 只交给输出回调，不写入对话历史。
- 压缩按原文的 `out.splice` 片段重放。摘要直接存在 `compacted.content` 中，每次压缩只插入一条摘要。摘要请求明确禁止调用工具，并省略工具清单。
- 补充了原文省略的接口类型、配置、资源释放和失败处理。模型报告错误时丢弃本次响应，普通工具错误以文本回传，用户取消则回滚整轮。
- `--tool`、断线重试和损坏末行备份是本项目保留的扩展。重试不会重新执行已经完成的工具。

### 验收方式

| 验证目标 | 运行方式 | 预期结果 |
| --- | --- | --- |
| 类型与注释 | `npm run check` | TypeScript 编译检查通过，源码、测试和脚本的非空行含中文注释 |
| 离线回归 | `npm test`，再在 PowerShell 中用 `$env:STREAM='0'` 切换默认模式后重跑 | 模拟模型响应，实际启动本地 HTTP 服务、命令行和 MCP 子进程，无需 API 密钥 |
| 对话恢复 | 配置模型后执行 `npm start`，告诉它名字，退出并按第 6 章恢复 | 再次提问时可读到先前的问答 |
| 工具与委派 | 按第 4、10、11 章的示例提问 | 每次执行前收到审批提示，主会话只接收工具结果 |

测试按功能分布在 `test/`。异常工具编号在写入会话前被拒绝。进程中断留下无法解析的末行时，恢复流程把残片另存为 `.partial-<编号>` 文件，再回滚该轮。取消不会撤销已经执行的工具副作用。

本项目用来学习运行循环。持久化范围是单次会话，未实现跨会话长期记忆、自动化模型评测、分级权限或执行沙箱。
