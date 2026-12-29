# miniHarness

用 TypeScript 和 Node.js 24 逐章实现一个命令行智能体。模型决定是否需要工具，程序负责执行、保存结果和控制循环。

## 第 1 章 · 工程准备

安装 Node.js 24 后，在仓库根目录执行 `npm ci` 安装开发依赖，再用 `npm run check` 检查源码。Node 直接执行 TypeScript 文件，开发时无需编译产物。

章节按提交顺序推进。第 2～5 章从对话走到工具循环，第 6～9 章处理会话、工具管理、对外协议和上下文压缩，第 10～11 章接入 MCP 和子智能体，第 12 章汇总运行和验证方法。

每个非空 TypeScript 代码行都有中文注释。包清单和锁文件使用标准 JSON。

## 第 2 章 · 最小对话

在根目录创建不入库的 `.env`，设置 `OPENAI_API_KEY`、`OPENAI_MODEL`，可选 `OPENAI_BASE_URL`（默认 `https://api.openai.com/v1`）。运行 `npm start -- "你好"`，按 Ctrl-C 取消。默认使用 SSE，设置 `STREAM=0` 可一次性返回。用 `npm test` 运行离线测试。

## 第 3 章 · 多轮上下文与会话控制

直接执行 `npm start` 进入多轮会话，输入 `/exit` 退出。请求中按 Ctrl-C 取消本轮，空闲时连续按两次退出。取消和失败的问答不会进入后续上下文。

## 第 4 章 · 工具调用

向支持工具调用的模型提问“现在几点？”。模型请求 `get_current_time` 后，程序按 `tool_call_id` 写回时间，再次请求模型。每个问题最多请求模型五次。

## 第 5 章 · Agent Loop 与并行工具

`runAgentLoop` 在同一轮并发执行多个工具，按调用顺序回填结果。可要求模型“同时调用 sleep_ms 等待 500 毫秒并查询时间”。轮次和工具日志写入标准错误。达到请求上限仍未得到答案时停止，不执行无法回填给模型的最后一批工具。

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

审批通知含工具名、参数和 `approvalId`，决定为 `allow` 或 `deny`。最终回复的 `result` 含 `sessionId` 和 `text`，失败时返回 `error`。
