import asyncio  # 单独取消正在运行的提问
import signal  # 区分空闲和请求中的中断

import httpx  # 可恢复的网络异常


async def repl(ask, question="", read=input, write=print):  # 终端控制与模型逻辑分离
    loop = asyncio.get_running_loop()  # 在事件循环线程安排取消
    original = signal.getsignal(signal.SIGINT)  # 退出后还原宿主的处理器
    armed = False  # 第一次空闲中断只提示
    try:  # 所有退出路径都恢复信号设置
        while True:  # 每轮只读取一个问题
            signal.signal(signal.SIGINT, signal.default_int_handler)  # 让阻塞输入可由键盘中断
            try:  # 空闲时单独处理退出
                text = question or read("你 > ").strip()  # 命令行问题只运行一次
            except EOFError:  # 输入流关闭
                return  # 不再读取
            except KeyboardInterrupt:  # 空闲中断
                if armed:  # 连续第二次中断
                    return  # 退出会话
                armed = True  # 等待确认
                write("\n再按一次 Ctrl-C 退出，或输入 /exit")  # 提示退出方式
                continue  # 重新等待输入
            armed = False  # 收到正常输入后重置
            if text == "/exit":  # 用户显式退出
                return  # 正常返回
            if not text:  # 不发送空消息
                continue  # 等待下一行
            turn = asyncio.create_task(ask(text))  # 本轮拥有独立取消边界
            signal.signal(signal.SIGINT, lambda *_: loop.call_soon_threadsafe(turn.cancel))  # 忙时只取消本轮
            try:  # 允许下一轮继续使用会话
                await turn  # 等待模型和工具处理完成
                write("")  # 回答结束后换行
            except asyncio.CancelledError:  # 区分用户中断与上层关闭
                if question or asyncio.current_task().cancelling():  # 单次模式或外部取消
                    raise  # 交给入口处理
                write("\n已取消")  # 回到输入提示
            except (ValueError, RuntimeError, httpx.HTTPError) as error:  # 单轮失败不破坏交互
                if question:  # 单次提问向调用者报告失败
                    raise  # 保留退出状态
                write(str(error))  # 显示错误后可重新提问
            if question:  # 一次性调用到此结束
                return  # 避免重复提交
    finally:  # 无论如何都释放信号处理器
        signal.signal(signal.SIGINT, original)  # 恢复宿主状态
