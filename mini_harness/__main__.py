import argparse  # 解析启动参数
import asyncio  # 运行异步对话
import os  # 可通过环境变量恢复历史会话
import sys  # 读取命令行并区分输出通道

import httpx  # 管理模型连接池

from .llm import Config, Model  # 加载兼容服务配置
from .loop import run_turn  # 一次提问的完整循环
from .session import open_session  # 使用 JSONL 作为历史来源
from .registry import Registry  # 统一工具入口
from .tools import get_current_time, sleep_ms  # 内置工具
from .repl import repl  # 多轮输入和取消控制


async def main():  # 模块命令行入口
    parser = argparse.ArgumentParser(prog="mini_harness")  # 提供命令行帮助
    parser.add_argument("--repl", action="store_true", help="进入交互模式")  # 兼容原文入口
    parser.add_argument("--tool", help="指定首轮工具")  # 可选工具约束
    parser.add_argument("question", nargs="*", help="单次提问")  # 未指定问题时进入交互
    args = parser.parse_args()  # 先处理帮助再加载模型配置
    question = " ".join(args.question).strip()  # 还原问题文本
    if args.tool and not question:  # 只在单次提问时强制使用工具
        parser.error("--tool 需要同时指定问题")  # 避免污染多轮对话
    if args.repl and question:  # 交互模式从终端读取问题
        parser.error("--repl 不能同时指定单次问题")  # 避免忽略位置参数
    async with httpx.AsyncClient(timeout=90) as http:  # 在退出时释放连接
        model = Model(http, Config.load())  # 连接用户指定的模型
        session = open_session(os.getenv("SESSION_ID"))  # 省略编号时创建新会话
        print("[session]", session.id, file=sys.stderr)  # 显示可恢复编号
        registry = Registry([get_current_time, sleep_ms])  # 启动时装配工具

        async def ask(text):  # 仅在回答完整后保存本轮
            if not question:  # 单次问答保持纯文本输出
                print("助手 > ", end="", flush=True)  # 交互时显示角色
            await run_turn(  # 模型自主决定是否继续调用工具
                model, session, text, registry, required_tool=args.tool,  # 指定工具只用于首个有效请求
                write=lambda part: print(part, end="", flush=True), reasoning=sys.stderr.write,  # 正文与附加信息分开
                log=lambda line: print(line, file=sys.stderr),  # 调试日志不混入回答
            )  # 本轮对话结束

        await repl(ask, question)  # 共用单次和多轮控制


if __name__ == "__main__":  # 作为模块启动
    try:  # 错误由最外层统一呈现
        asyncio.run(main())  # 开启事件循环
    except (KeyboardInterrupt, asyncio.CancelledError):  # 允许用户中止请求
        sys.exit("已取消")  # 避免输出调用栈
    except (ValueError, RuntimeError, httpx.HTTPError) as error:  # 配置和服务错误
        sys.exit(str(error))  # 告知终端运行失败
