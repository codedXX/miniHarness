import argparse  # 解析启动参数
import asyncio  # 运行异步对话
import sys  # 读取命令行并区分输出通道

import httpx  # 管理模型连接池

from .llm import Config, Model  # 加载兼容服务配置
from .tools import get_current_time  # 本章的无参时钟工具
from .repl import repl  # 多轮输入和取消控制


async def main():  # 模块命令行入口
    parser = argparse.ArgumentParser(prog="mini_harness")  # 提供命令行帮助
    parser.add_argument("--repl", action="store_true", help="进入交互模式")  # 兼容原文入口
    parser.add_argument("--tool", choices=[get_current_time.name], help="指定首轮工具")  # 可选工具约束
    parser.add_argument("question", nargs="*", help="单次提问")  # 未指定问题时进入交互
    args = parser.parse_args()  # 先处理帮助再加载模型配置
    question = " ".join(args.question).strip()  # 还原问题文本
    if args.tool and not question:  # 只在单次提问时强制使用工具
        parser.error("--tool 需要同时指定问题")  # 避免污染多轮对话
    if args.repl and question:  # 交互模式从终端读取问题
        parser.error("--repl 不能同时指定单次问题")  # 避免忽略位置参数
    async with httpx.AsyncClient(timeout=90) as http:  # 在退出时释放连接
        model = Model(http, Config.load())  # 连接用户指定的模型
        messages = [{"role": "system", "content": "You are a helpful assistant."}]  # 默认角色

        async def ask(text):  # 仅在回答完整后保存本轮
            user = {"role": "user", "content": text}  # 本次提问
            if not question:  # 单次问答保持纯文本输出
                print("助手 > ", end="", flush=True)  # 交互时显示角色
            output = {"write": lambda part: print(part, end="", flush=True), "reasoning": sys.stderr.write}  # 分离终端输出
            answer = await model.chat([*messages, user], tools=[get_current_time.wire()], required_tool=args.tool, **output)  # 首轮决策
            turn = [user, answer]  # 暂存整轮消息
            for call in answer.get("tool_calls", []):  # 按原始编号逐个配对
                if call["function"]["name"] != get_current_time.name:  # 仅允许声明过的工具
                    raise RuntimeError("未知工具")  # 不执行未注册操作
                result = await get_current_time.run({})  # 调用无参数时间工具
                turn.append({"role": "tool", "tool_call_id": call["id"], "content": result})  # 回填时间
            if len(turn) > 2:  # 已有结果时请求模型回答
                turn.append(await model.chat([*messages, *turn], **output))  # 第二次请求不再指定工具
            messages.extend(turn)  # 整轮完成才提交


        await repl(ask, question)  # 共用单次和多轮控制


if __name__ == "__main__":  # 作为模块启动
    try:  # 错误由最外层统一呈现
        asyncio.run(main())  # 开启事件循环
    except (KeyboardInterrupt, asyncio.CancelledError):  # 允许用户中止请求
        sys.exit("已取消")  # 避免输出调用栈
    except (ValueError, RuntimeError, httpx.HTTPError) as error:  # 配置和服务错误
        sys.exit(str(error))  # 告知终端运行失败
