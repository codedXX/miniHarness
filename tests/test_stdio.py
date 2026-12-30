import asyncio  # 两个异步队列模拟双向通信
import json  # 将客户端指令编码为单行文本
from tempfile import TemporaryDirectory  # 与用户的真实会话隔离
from unittest import IsolatedAsyncioTestCase  # 独立事件循环
from unittest.mock import AsyncMock  # 模拟模型回复并检查实际请求

from mini_harness.registry import Registry, serial_approval  # 工具共用一个审批通道
from mini_harness.stdio import ApprovalChannel, serve_stdio  # 运行实际协议服务
from mini_harness.tools import get_current_time  # 审批通过后调用真实时钟


class StdioTests(IsolatedAsyncioTestCase):  # 在内存中验证完整的协议交互
    async def test_approval_resume_cancel_shutdown(self):  # 从第一轮提问持续到服务退出
        directory = self.enterContext(TemporaryDirectory())  # 测试结束自动清理会话
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()  # 分别保存请求行和响应对象
        channel = ApprovalChannel()  # 等待外部客户端给出决定
        registry = Registry([get_current_time], approval=serial_approval(channel.ask))  # 限定唯一可用工具
        system = "只使用时钟查询时间。"  # 核对宿主传入的系统提示
        name = get_current_time.name  # 模型指定的工具名称

        async def lines():  # 模拟持续打开的标准输入
            while True:  # 待审批时仍能收到取消或退出指令
                yield await incoming.get()  # 每次提供一条请求

        def send(number, method, **params):  # 客户端写入一行协议消息
            incoming.put_nowait(json.dumps({"id": number, "method": method, "params": params}))  # 使用独立请求编号

        def answer(messages, **options):  # 每次提问都先请求时钟
            last = messages[-1]  # 第二次模型请求能看到回填的时间
            if last["role"] == "tool":  # 收到工具结果后不再调用工具
                return {"role": "assistant", "content": last["content"]}  # 原样返回时钟结果
            call = {"id": "t", "type": "function", "function": {"name": name, "arguments": "{}"}}  # 无参调用
            return {"role": "assistant", "content": None, "tool_calls": [call]}  # 触发真实审批

        model = AsyncMock()  # 不访问模型服务
        model.chat.side_effect = answer  # 按消息内容决定响应
        async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:  # 等待异常时取消服务，防止审批死锁
            tasks.create_task(serve_stdio(model, registry, channel, lines(), outgoing.put_nowait, directory=directory, system=system))  # 注入宿主依赖
            send(1, "prompt", message="时间", tool=name)  # 指定首轮工具
            approval = await outgoing.get()  # 抓取服务生成的审批编号
            self.assertEqual((approval["id"], approval["method"], approval["name"]), (1, "approval", name))  # 与原提问关联
            send(2, "approval", approvalId="bad", outcome="allow")  # 拒绝使用错误编号放行
            self.assertIn("审批编号", (await outgoing.get())["error"])  # 原审批仍可继续
            send(3, "approval", approvalId=approval["approvalId"], outcome="allow")  # 允许真实时钟调用
            self.assertEqual(await outgoing.get(), {"id": 3, "result": "accepted"})  # 先确认审批决定
            result = (await outgoing.get())["result"]  # 再取得完整答复
            self.assertRegex(result["text"], r"^\d{4}-\d{2}-\d{2}T.*Z$")  # 模型收到带时区的时钟结果
            send(4, "prompt", message="再查", sessionId=result["sessionId"])  # 恢复上一轮会话
            self.assertEqual((await outgoing.get())["method"], "approval")  # 等待审批期间取消
            send(5, "cancel", requestId=4)  # 取消对象是原提问编号
            self.assertEqual(await outgoing.get(), {"id": 5, "result": "cancelled"})  # 取消请求得到确认
            self.assertEqual(await outgoing.get(), {"id": 4, "error": "已取消"})  # 原提问也有最终响应
            send(6, "prompt", message="最后一次", sessionId=result["sessionId"])  # 重新进入审批验证通道释放
            self.assertEqual((await outgoing.get())["method"], "approval")  # 新的审批没有被旧请求占用
            send(7, "shutdown")  # 有审批待决时关闭服务
            self.assertEqual(await outgoing.get(), {"id": 6, "error": "已取消"})  # 先结束当前任务
            self.assertEqual(await outgoing.get(), {"id": 7, "result": "shutdown"})  # 最后确认服务已退出

        first, after_tool, resumed, final = model.chat.await_args_list  # 两次取消都不应触发额外模型请求
        self.assertEqual(first.args[0][0], {"role": "system", "content": system})  # 使用注入的系统提示
        self.assertEqual(first.kwargs["tools"], registry.tools)  # 没有额外的默认工具
        self.assertEqual(first.kwargs["required_tool"], name)  # 首次请求指定时钟
        self.assertIsNone(after_tool.kwargs.get("required_tool"))  # 回填时恢复自动选择
        self.assertEqual(resumed.args[0][-2]["content"], result["text"])  # 恢复后仍有上一轮答复
        self.assertEqual(final.args[0][:-1], resumed.args[0][:-1])  # 已取消的提问没有进入历史
