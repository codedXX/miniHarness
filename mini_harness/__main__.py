import asyncio  # 运行异步对话
import sys  # 读取命令行并区分输出通道

import httpx  # 管理模型连接池

from .llm import Config, Model  # 加载兼容服务配置


async def main():  # 模块命令行入口
    question = " ".join(sys.argv[1:]).strip() or input("你 > ")  # 接收一次提问
    async with httpx.AsyncClient(timeout=90) as http:  # 在退出时释放连接
        model = Model(http, Config.load())  # 连接用户指定的模型
        messages = [{"role": "system", "content": "You are a helpful assistant."}]  # 默认角色
        messages.append({"role": "user", "content": question})  # 添加用户输入
        await model.chat(messages, write=lambda text: print(text, end="", flush=True), reasoning=sys.stderr.write)  # 分流显示
        print()  # 回答结束后换行


if __name__ == "__main__":  # 作为模块启动
    try:  # 错误由最外层统一呈现
        asyncio.run(main())  # 开启事件循环
    except KeyboardInterrupt:  # 允许用户中止请求
        sys.exit("已取消")  # 避免输出调用栈
    except (ValueError, RuntimeError, httpx.HTTPError) as error:  # 配置和服务错误
        sys.exit(str(error))  # 告知终端运行失败
