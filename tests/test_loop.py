import asyncio  # 通过事件验证并行调用
from tempfile import TemporaryDirectory  # 每个测试单独保存会话文件
from types import SimpleNamespace  # 仅模拟主循环需要的接口
from unittest import IsolatedAsyncioTestCase  # 每项测试独立运行
from unittest.mock import AsyncMock, patch  # 检查模型与工具的实际调用次数

import httpx  # 模拟模型回填时的连接断开

from mini_harness.loop import run_turn  # 执行真实的用户轮次
from mini_harness.session import append_event, open_session, read_events, read_messages  # 使用真实事件日志和会话重放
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
        directory = self.enterContext(TemporaryDirectory())  # 测试结束自动清理临时目录
        self.session = open_session("demo", directory)  # 独立于用户的日常会话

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
            answer = await run_turn(self.model, self.session, "查两次", self.registry)  # 运行真实循环
        self.assertEqual(answer, "完成")  # 返回无工具请求的最终正文
        messages = self.model.chat.await_args.args[0]  # 第二次模型请求的上下文
        results = [(m["tool_call_id"], m["content"]) for m in messages if m["role"] == "tool"]  # 提取工具配对
        self.assertEqual(results, [("a", "甲"), ("b", "乙")])  # 执行完成顺序不改变回填顺序

    async def test_retry_reuses_tool_result(self):  # 第二次模型请求读取失败
        self.model.chat.side_effect = [request("clock"), httpx.ReadError("断线"), DONE]  # 第三次重试成功
        name = get_current_time.name  # 限制首次有效回复
        answer = await run_turn(self.model, self.session, "几点", self.registry, required_tool=name)  # 强制首轮使用时钟
        self.assertEqual(answer, "完成")  # 重试结果交给调用方
        self.registry.execute.assert_awaited_once()  # 不重复执行已有工具
        first, failed, retry = self.model.chat.await_args_list  # 恰好请求三次
        self.assertEqual(first.kwargs["required_tool"], name)  # 首次明确指定工具
        self.assertIsNone(retry.kwargs.get("required_tool"))  # 取得结果后恢复自动选择
        self.assertEqual(failed.args[0], retry.args[0])  # 重试沿用已保存的工具结果
        roles = [m["role"] for m in read_messages(self.session)]  # 从日志重放实际历史
        self.assertEqual(roles, ["user", "assistant", "tool", "assistant"])  # 不重复记录半轮

    async def test_round_limit_rolls_back_only_current_turn(self):  # 达到上限时保留之前的问答
        append_event(self.session, "user_message", content="旧问题")  # 先保存一轮完整问答
        append_event(self.session, "assistant_message", content="旧回答", toolCalls=[])  # 上一轮没有调用工具
        previous = read_messages(self.session)  # 只允许撤销这之后新增的内容
        self.model.chat.side_effect = [request(str(i)) for i in range(5)]  # 每轮都请求工具
        with self.assertRaises(RuntimeError):  # 超出请求预算时明确报错
            await run_turn(self.model, self.session, "反复调用", self.registry, max_rounds=5)  # 限制五次模型请求
        self.assertEqual(self.model.chat.await_count, 5)  # 没有第六次请求
        self.assertEqual(self.registry.execute.await_count, 4)  # 最后一批无处回填的工具不能执行
        tail = [event["type"] for event in read_events(self.session)[-2:]]  # 核对日志中保留的失败原因
        self.assertEqual(tail, ["max_rounds_reached", "turn_cancelled"])  # 记录超限后再撤销本轮
        self.assertEqual(read_messages(self.session), previous)  # 重放时仅保留之前的完整问答

    async def test_invalid_tool_does_not_compact(self):  # 无效工具不应产生摘要请求或历史事件
        with patch("mini_harness.loop.compact_history") as compact:  # 跟踪可能产生模型费用的阶段
            with self.assertRaisesRegex(ValueError, "未注册"):  # 入口立即拒绝未知名称
                await run_turn(self.model, self.session, "问题", self.registry, required_tool="missing")  # 指定不存在的工具
            compact.assert_not_awaited()  # 不能提前触发摘要
        self.assertEqual(read_events(self.session), [])  # 未写入问题或取消事件

    async def test_one_cancel_stops_pending_siblings(self):  # 一项审批中断应结束同一批调用
        started = []  # 尚未开始的工具不得再申请审批

        async def execute(call):  # 让首个调用立即中止
            started.append(call["id"])  # 观察实际执行顺序
            if call["id"] == "a":  # 模拟审批期间按下 Ctrl-C
                raise asyncio.CancelledError  # 用户取消
            return "不应执行"  # 其余调用应被取消

        self.registry.execute.side_effect = execute  # 接入受控审批
        self.model.chat.return_value = request("a", "b")  # 同时发起两次调用
        task = asyncio.create_task(run_turn(self.model, self.session, "查询", self.registry))  # 独立用户任务
        with self.assertRaises(asyncio.CancelledError):  # 保留取消信号
            await task  # 等待回滚
        self.assertEqual(started, ["a"])  # 第二次调用未执行
        self.assertEqual(read_messages(self.session), [])  # 残轮已经撤销

    async def test_emitted_text_disables_retry(self):  # 已经输出正文不能再次请求
        async def partial(messages, *, write, **options):  # 模拟发送部分内容后断线
            write("部分回答")  # 用户已经看到文本
            raise httpx.ReadError("断线")  # 本轮不再重试

        self.model.chat.side_effect = partial  # 注入可控中断
        output = []  # 记录终端输出
        with self.assertRaisesRegex(RuntimeError, "连接中断"):  # 请求失败
            await run_turn(self.model, self.session, "问题", self.registry, write=output.append)  # 正常输出路径
        self.model.chat.assert_awaited_once()  # 不重复请求
        self.assertEqual(output, ["部分回答"])  # 只输出一次
        self.assertEqual(read_messages(self.session), [])  # 半轮不进入历史
