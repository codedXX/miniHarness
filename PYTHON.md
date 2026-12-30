# miniHarness · Python 版

本分支按照 xiangxxia《从0到1手搓一个 Agent Harness》的章节，将核心流程翻译成 Python。Python 代码在 `mini_harness/`，对应的 TypeScript 代码仍在 `src/`，两个入口独立运行。

## 快速启动

在项目根目录执行以下命令。已有的 `.env` 可以直接使用，不要覆盖。

```powershell
uv sync --locked  # 安装锁文件中记录的依赖
uv run python -m mini_harness --repl  # 进入交互式问答
```

按 Ctrl-C 中断请求，输入 `/exit` 退出。运行模型请求可能产生费用。工具参数和结果会出现在调试日志及会话文件中，避免在其中放入密钥。

## 1. 工程准备

在仓库根目录使用 Python 3.12 和 uv，执行 `uv sync --locked`。用 `uv run python scripts/check_comments.py` 检查每个非空 Python 代码行的中文注释，执行 `uv run python -m unittest discover -s tests` 运行离线测试。

## 2. 最小对话

沿用根目录的 `.env`。首次使用且文件不存在时复制 `.env.example`，填写 `OPENAI_MODEL` 和 `OPENAI_API_KEY`，按需调整 `OPENAI_BASE_URL`。用 `uv run python -m mini_harness "你好"` 提问。默认使用 SSE，`STREAM=0` 改为普通响应。额外推理字段单独输出，不加入消息。

## 3. 多轮上下文

执行 `uv run python -m mini_harness --repl` 或省略参数。输入 `/exit` 退出。请求期间按 Ctrl-C 取消当前提问，空闲时连续按两次退出。

## 4. 工具调用

运行 `uv run python -m mini_harness --tool get_current_time "现在几点？"`。`--tool` 要求第一个有效响应调用指定工具一次。普通提问允许模型自行选择。流式工具按序号合并，再按调用编号匹配结果。

## 5. Agent Loop

试着提问“同时调用 sleep_ms 等待 500 毫秒并查询当前时间”。工具并行执行，结果按原编号回填。一次提问至多请求模型五次，最后一轮不再执行新工具。读取连接中断且本次请求尚未输出正文时最多重试一次，计入上限，可能产生额外费用。

## 6. 会话持久化

程序会显示会话编号。在 PowerShell 中设置 `$env:SESSION_ID='之前的编号'` 再启动即可恢复。会话使用与 TypeScript 相同的 `.sessions/<编号>.jsonl`。日志明文保存输入和工具结果，不要同时写入同一会话。中断后恢复会检查调用编号并撤销未完成的整轮，损坏的最后一行另存为 `.partial-*`。

## 7. 工具系统

插件按依赖顺序装配，执行管线依次完成名称查找、JSON 解析、结构验证、用户审批和限时执行。交互终端输入 `y` 或 `yes` 放行，其他输入默认拒绝。审批通过后默认超时 30 秒。异步工具需要响应取消，取消无法撤销已经发生的副作用。

## 8. 标准输入输出协议

用 `uv run python -m mini_harness --stdio` 启动服务，每行一条 UTF-8 JSON 消息。客户端可以沿用 [TypeScript 协议示例](README.md#第-8-章--标准输入输出协议)。同时只运行一个提问，等待工具时仍可发送控制帧。

```json
{"id":1,"method":"prompt","params":{"message":"现在几点？","sessionId":"demo","tool":"get_current_time"}}
{"id":2,"method":"approval","params":{"approvalId":"使用实际收到的编号","outcome":"allow"}}
{"id":3,"method":"shutdown"}
```

收到审批通知后才发送决定，等待最终回答后再关闭。若需主动中止，用 `{"id":4,"method":"cancel","params":{"requestId":1}}` 取消原提问。

## 9. 上下文压缩

历史开销超过 `COMPACT_THRESHOLD`（默认 12000）时，通过一次额外的非流式模型请求总结旧消息，`COMPACT_KEEP`（默认 4000）控制原文保留预算。压缩不附带工具声明，最近一次完整问答始终保留。估算值不等于真实词元用量。

## 10. MCP 工具

如未创建 `mcp.json`，可执行 `Copy-Item mcp.python.example.json mcp.json` 启用 Python 演示服务。启动命令 `python` 会使用当前虚拟环境解释器。仅使用信任的配置，服务在工具审批前就会启动。

使用 `uv run python -m mini_harness --tool mcp__demo__echo "回传你好"` 观察回声。`mcp__demo__boom` 自报失败，`mcp__demo__slow` 可测试超时与取消。客户端用 MCP SDK 处理握手与工具发现，演示服务通过标准流逐行处理 JSON-RPC。

## 11. 子智能体

使用 `uv run python -m mini_harness --tool subagent "请委派计算 1+1，只返回子任务的数字答案"`。子智能体有独立的系统提示、会话文件和工具注册表。它继承外部工具及审批规则，不能递归委派。主会话只接收最终文本。

## 12. 阅读与验收

从一次“现在几点”追踪完整过程。可以在 VS Code 中选择仓库的 `.venv` 解释器，按下表中的函数设置断点。用 `uv run python -m mini_harness --tool get_current_time "现在几点？"` 触发调用，看到审批提示时输入 `y`。

| 顺序 | Python 源码 | 重点观察 |
| --- | --- | --- |
| 1 | [入口与交互](mini_harness/__main__.py) · [repl](mini_harness/repl.py) | 命令行参数、配置和取消边界 |
| 2 | [run_turn、run_agent_loop](mini_harness/loop.py) | 先核对指定工具，再处理历史，观察 `round_no` 与 `messages` |
| 3 | [Model.chat、parse_sse](mini_harness/llm.py) | 检查 `tool_choice`、流式增量和 `tool_calls` |
| 4 | [插件](mini_harness/plugins.py) · [注册表](mini_harness/registry.py) · [五步管线](mini_harness/pipeline.py) | 观察 `ctx.name`、`ctx.args` 及审批结果 |
| 5 | [内置工具](mini_harness/tools.py) · [事件重放](mini_harness/session.py) | 检查工具结果的 `tool_call_id` 与原调用是否一致 |
| 6 | [外部协议](mini_harness/stdio.py) · [审批通道](mini_harness/approvals.py) | 通过外部客户端控制提问、审批和取消 |
| 7 | [上下文压缩](mini_harness/compact.py) | 对照保留预算与切点，确认没有孤立的工具结果 |
| 8 | [MCP 客户端](mini_harness/mcp.py) · [MCP 示例服务](scripts/mcp_server.py) | 观察服务握手、工具发现和进程间调用 |
| 9 | [委派工具](mini_harness/subagent.py) | 对比主子会话编号、工具清单和最终答案 |

### 离线验收

```powershell
uv run python scripts/check_comments.py  # 检查项目自有 Python 源码、脚本与测试
uv run python -X utf8 -m unittest discover -s tests  # 执行全部离线测试
uv run python -X utf8 -m unittest tests.test_loop  # 单独复现并行、断线和轮次限制
uv run python -X utf8 -m unittest tests.test_mcp  # 真实启动 Python 示例子进程
```

测试使用独立临时会话、模拟模型和回环 HTTP 服务，无需真实 API 密钥。审批中断会取消尚未完成的并行工具，已产生的外部副作用仍然存在。示例适合本地单用户学习，没有执行沙箱或跨会话长期记忆。
