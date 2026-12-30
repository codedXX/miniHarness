# miniHarness · Python 版

本分支按照 xiangxxia《从0到1手搓一个 Agent Harness》的章节，将核心流程翻译成 Python。Python 代码在 `mini_harness/`，对应的 TypeScript 代码仍在 `src/`，两个入口独立运行。

## 1. 工程准备

在仓库根目录使用 Python 3.12 和 uv，执行 `uv sync --locked`。用 `uv run python scripts/check_comments.py` 检查每个非空 Python 代码行的中文注释，执行 `uv run python -m unittest discover -s tests` 运行离线测试。

## 2. 最小对话

沿用根目录的 `.env`。首次使用且文件不存在时复制 `.env.example`，填写 `OPENAI_MODEL` 和 `OPENAI_API_KEY`，按需调整 `OPENAI_BASE_URL`。用 `uv run python -m mini_harness "你好"` 提问。默认使用 SSE，`STREAM=0` 改为普通响应。额外推理字段单独输出，不加入消息。
