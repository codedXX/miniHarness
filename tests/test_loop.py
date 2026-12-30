import asyncio  # 通过事件验证并行调用
from types import SimpleNamespace  # 仅模拟主循环需要的接口
from unittest import IsolatedAsyncioTestCase  # 每项测试独立运行
from unittest.mock import AsyncMock  # 检查模型与工具的实际调用次数

import httpx  # 模拟模型回填时的连接断开

from mini_harness.loop import run_turn  # 执行真实的用户轮次
from mini_harness.tools import get_current_time  # 使用实际工具声明

DONE = {"role": "assistant", "content": "完成"}  # 无工具调用的最终答案


def request(*ids):  # 为每个编号构造独立工具请求
    fn = {"name": get_current_time.name, "arguments": "{}"}  # 同一轮可多次调用时钟
    calls = [{"id": key, "type": "function", "function": fn} for key in ids]  # 保留声明顺序
    return {"role": "assistant", "content": None, "tool_calls": calls}  # 本轮请求执行工具


class LoopTests(IsolatedAsyncioTestCase):  # 不访问真实模型或执行外部工具
    def setUp(self):  # 每项测试拥有独立的计数与历史
        self.model = SimpleNamespace(chat=AsyncMock())  # 模拟模型决策
        self.registry = SimpleNamespace(tools=[get_current_time.wire()], execute=AsyncMock(return_value="时间"))  # 模拟工具执行
        self.history = []  # 由主循环原地维护

    async def test_parallel_calls_keep_request_order(self):  # 第二个工具先完成，仍按请求顺序回填
        second_started = asyncio.Event()  # 第一个工具必须等到第二个启动

        async def execute(call):  # 串行执行会因缺少解除等待的任务而停住
            if call["id"] == "a":  # 首个工具不能立即完成
                await second_started.wait()  # 不依据运行耗时推断并发
                return "甲"  # 第二个工具执行后才能返回
            second_started.set()  # 释放首个工具
            return "乙"  # 本次调用先完成

        self.registry.execute.side_effect = execute  # 接入事件同步工具
        self.model.chat.side_effect = [request("a", "b"), DONE]  # 两次请求完成任务
        async with asyncio.timeout(5):  # 仅防止实现退化为串行时永久挂起
            answer = await run_turn(self.model, self.history, "查两次", self.registry)  # 运行真实循环
        self.assertEqual(answer, "完成")  # 返回无工具请求的最终正文
        messages = self.model.chat.await_args.args[0]  # 第二次模型请求的上下文
        results = [(m["tool_call_id"], m["content"]) for m in messages if m["role"] == "tool"]  # 提取工具配对
        self.assertEqual(results, [("a", "甲"), ("b", "乙")])  # 执行完成顺序不改变回填顺序

    async def test_retry_reuses_tool_result(self):  # 第二次模型请求读取失败
        self.model.chat.side_effect = [request("clock"), httpx.ReadError("断线"), DONE]  # 第三次重试成功
        name = get_current_time.name  # 限制首次有效回复
        answer = await run_turn(self.model, self.history, "几点", self.registry, required_tool=name)  # 强制首轮使用时钟
        self.assertEqual(answer, "完成")  # 重试结果交给调用方
        self.registry.execute.assert_awaited_once()  # 不重复执行已有工具
        first, failed, retry = self.model.chat.await_args_list  # 恰好请求三次
        self.assertEqual(first.kwargs["required_tool"], name)  # 首次明确指定工具
        self.assertIsNone(retry.kwargs.get("required_tool"))  # 取得结果后恢复自动选择
        self.assertEqual(failed.args[0], retry.args[0])  # 重试沿用已保存的工具结果
        self.assertEqual([m["role"] for m in self.history], ["user", "assistant", "tool", "assistant"])  # 不重复记录半轮

    async def test_round_limit_rolls_back_only_current_turn(self):  # 达到上限时保留之前的问答
        previous = [{"role": "user", "content": "旧问题"}, DONE]  # 代表一次完整的历史对话
        self.history.extend(previous)  # 之后只允许撤销新增内容
        self.model.chat.side_effect = [request(str(i)) for i in range(5)]  # 每轮都请求工具
        with self.assertRaises(RuntimeError):  # 超出请求预算时明确报错
            await run_turn(self.model, self.history, "反复调用", self.registry, max_rounds=5)  # 限制五次模型请求
        self.assertEqual(self.model.chat.await_count, 5)  # 没有第六次请求
        self.assertEqual(self.registry.execute.await_count, 4)  # 最后一批无处回填的工具不能执行
        self.assertEqual(self.history, previous)  # 整轮未完成的消息均被撤销
