# miniHarness · Python 版

本分支按照 xiangxxia《从0到1手搓一个 Agent Harness》的章节，将核心流程翻译成 Python。Python 代码在 `mini_harness/`，对应的 TypeScript 代码仍在 `src/`，两个入口独立运行。

## 1. 工程准备

在仓库根目录使用 Python 3.12 和 uv，执行 `uv sync --locked`。用 `uv run python scripts/check_comments.py` 检查每个非空 Python 代码行的中文注释，执行 `uv run python -m unittest discover -s tests` 运行离线测试。
