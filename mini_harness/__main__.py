import argparse  # 解析启动参数
import asyncio  # 运行异步对话
import os  # 可通过环境变量恢复历史会话
import signal  # 审批时允许键盘取消
import sys  # 读取命令行并区分输出通道

import httpx  # 管理模型连接池

from .llm import Config, Model  # 加载兼容服务配置
from .mcp import connect_mcp  # 外部工具连接与资源释放
from .loop import DEFAULT_SYSTEM, run_turn  # 一次提问的完整循环
from .session import open_session  # 使用 JSONL 作为历史来源
from .registry import serial_approval  # 审批决定逐项获取
from .subagent import create_agent  # 统一装配主智能体和委派能力
from .stdio import ApprovalChannel, serve_stdio, stdin_lines, send_json  # 按行收发外部协议
from .repl import repl  # 多轮输入和取消控制


async def approve(call):  # 用户批准后才能实际执行工具
    if not sys.stdin.isatty():  # 脚本输入不能替用户作出批准
        return False  # 默认拒绝
    fn = call["function"]  # 展示原始参数
    previous = signal.signal(signal.SIGINT, signal.default_int_handler)  # 允许打断终端输入
    try:  # 审批回答只认明确同意
        answer = input(f"允许执行 {fn['name']}({fn['arguments']})？[y/N] ")  # 默认拒绝
        return answer.strip().lower() in ("y", "yes")  # 其他内容不放行
    except EOFError:  # 用户关闭输入
        return False  # 无法确认时拒绝执行
    except KeyboardInterrupt:  # 取消审批等同取消本轮
        raise asyncio.CancelledError from None  # 交给会话层回滚
    finally:  # 不影响运行中的下一次请求
        signal.signal(signal.SIGINT, previous)  # 恢复当前任务的中断处理器


async def main():  # 模块命令行入口
    parser = argparse.ArgumentParser(prog="mini_harness")  # 提供命令行帮助
    parser.add_argument("--stdio", action="store_true", help="启用标准输入输出协议")  # 用于外部客户端
    parser.add_argument("--repl", action="store_true", help="进入交互模式")  # 兼容原文入口
    parser.add_argument("--tool", help="指定首轮工具")  # 可选工具约束
    parser.add_argument("question", nargs="*", help="单次提问")  # 未指定问题时进入交互
    args = parser.parse_args()  # 先处理帮助再加载模型配置
    question = " ".join(args.question).strip()  # 还原问题文本
    if args.stdio and (args.repl or args.tool or question):  # 协议模式由请求帧提供问题和工具
        parser.error("--stdio 不能与交互或单次问题混用")  # 拒绝互斥参数
    if args.tool is not None and (not args.tool or not question or question == "/exit"):  # 只在单次提问时强制使用工具
        parser.error("--tool 需要同时指定问题")  # 避免污染多轮对话
    if args.repl and question:  # 交互模式从终端读取问题
        parser.error("--repl 不能同时指定单次问题")  # 避免忽略位置参数
    config = Config.load()  # 启动服务前先检查模型配置
    async with httpx.AsyncClient(timeout=90) as http, connect_mcp() as (plugins, notes):  # 统一管理两类连接
        model = Model(http, config)  # 复用连接池
        system = "\n".join(filter(None, [DEFAULT_SYSTEM, notes]))  # 将外部工具说明加入系统提示
        approvals = ApprovalChannel()  # 协议入口与工具表共享审批通道
        approval = serial_approval(approvals.ask if args.stdio else approve)  # 主子任务共用同一审批队列
        registry, names = create_agent(model, approval, plugins, notes)  # 启动内置和外部插件
        if args.stdio:  # 服务模式不启动交互循环
            return await serve_stdio(model, registry, approvals, stdin_lines(), send_json, system=system)  # 只输出协议帧
        session = open_session(os.getenv("SESSION_ID"))  # 省略编号时创建新会话
        print("[session]", session.id, file=sys.stderr)  # 显示可恢复编号
        print("[plugins]", ", ".join(names), file=sys.stderr)  # 展示启动顺序
        print("[tools]", ", ".join(registry.by_name), file=sys.stderr)  # 展示模型可用工具

        async def ask(text):  # 仅在回答完整后保存本轮
            if not question:  # 单次问答保持纯文本输出
                print("助手 > ", end="", flush=True)  # 交互时显示角色
            await run_turn(  # 模型自主决定是否继续调用工具
                model, session, text, registry, system=system, required_tool=args.tool,  # 指定工具只用于首个有效请求
                write=lambda part: print(part, end="", flush=True), reasoning=sys.stderr.write,  # 正文与附加信息分开
                log=lambda line: print(line, file=sys.stderr),  # 调试日志不混入回答
            )  # 本轮对话结束

        await repl(ask, question)  # 共用单次和多轮控制


if __name__ == "__main__":  # 作为模块启动
    for channel in (sys.stdin, sys.stdout, sys.stderr):  # 终端和管道统一使用 UTF-8
        if not channel.isatty():  # 保留交互终端自己的控制台编码
            channel.reconfigure(encoding="utf-8")  # 避免 Windows 管道中的中文乱码
    try:  # 错误由最外层统一呈现
        asyncio.run(main())  # 开启事件循环
    except (KeyboardInterrupt, asyncio.CancelledError):  # 允许用户中止请求
        sys.exit("已取消")  # 避免输出调用栈
    except (ValueError, RuntimeError, OSError, httpx.HTTPError) as error:  # 配置和服务错误
        sys.exit(str(error))  # 告知终端运行失败
