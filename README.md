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
