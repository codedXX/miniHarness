import asyncio  # 模拟正在运行的请求
import signal  # 调用已安装的信号处理器
import unittest  # 标准库异步测试
from unittest.mock import AsyncMock, Mock  # 控制用户输入与回调


from mini_harness.repl import repl  # 终端输入循环


class ReplTests(unittest.IsolatedAsyncioTestCase):  # 不依赖真实终端
    async def test_idle_interrupts(self):  # 普通输入重置连续中断状态
        read = Mock(side_effect=[KeyboardInterrupt, "  你好 ", "", KeyboardInterrupt, KeyboardInterrupt])  # 两次单独提示
        ask, write = AsyncMock(), Mock()  # 记录有效问题与终端输出
        previous = signal.getsignal(signal.SIGINT)  # 记录进入前的处理器
        await repl(ask, read=read, write=write)  # 最后两次中断退出
        ask.assert_awaited_once_with("你好")  # 空白不会发送
        self.assertIs(signal.getsignal(signal.SIGINT), previous)  # 不影响后续测试

    async def test_cancel_then_continue(self):  # 请求中中断后仍可提问
        calls = []  # 只记录完成的提问

        async def ask(text):  # 通过事件循环模拟中断
            if text == "取消":  # 第一次请求触发取消
                signal.getsignal(signal.SIGINT)(signal.SIGINT, None)  # 不向真实进程发信号
                await asyncio.sleep(1)  # 给任务机会响应中断
            calls.append(text)  # 只有成功完成的提问才能抵达

        await repl(ask, read=Mock(side_effect=["取消", "继续", "/exit"]), write=Mock())  # 正常退出
        self.assertEqual(calls, ["继续"])  # 取消的轮次没有提交
