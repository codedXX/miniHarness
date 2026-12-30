import json  # 编解码请求与流式事件
from datetime import datetime  # 验证时钟工具输出
from unittest import IsolatedAsyncioTestCase  # 独立运行异步工具测试

import httpx  # 不访问真实模型

from mini_harness.llm import Config, Model  # 使用实际的响应解析器
from mini_harness.tools import get_current_time  # 使用内置时钟的真实声明

NAME = "get_current_time"  # 指定首轮工具
CALL = {"id": "clock", "type": "function", "function": {"name": NAME, "arguments": "{}"}}  # 期望还原的完整调用


class ToolCallTests(IsolatedAsyncioTestCase):  # 两种响应都要满足相同的调用约束
    async def ask(self, stream, message, *, reason="tool_calls", required=None, extra=()):  # 统一生成协议响应
        def respond(request):  # 模拟兼容模型接口
            self.body = json.loads(request.content)  # 保留客户端实际发送的工具声明
            if not stream:  # 非流式一次返回完整消息
                return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": reason}]})  # 保留结束原因
            chunks = [{"delta": part} for part in (message, *extra)]  # 按次序提供增量片段
            chunks[-1]["finish_reason"] = reason  # 仅在最后一片标记结束
            events = "".join("data: " + json.dumps({"choices": [item]}) + "\n\n" for item in chunks)  # 按事件分隔
            return httpx.Response(200, text=events + "data: [DONE]\n\n")  # 结束整个响应流

        self.output = []  # 检查指定工具时是否误输出正文
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:  # 全程使用内存传输
            model = Model(http, Config("https://example.test/v1", "test", "mock"))  # 仅使用测试凭据
            return await model.chat(  # 请求一次模型决策
                [{"role": "user", "content": "现在几点？"}], tools=[get_current_time.wire()],  # 传入函数声明
                required_tool=required, stream=stream, write=self.output.append,  # 选择响应模式并收集正文
            )  # 返回实际助手消息

    async def test_required_clock(self):  # 流式和普通响应都能指定时钟工具
        for stream in (False, True):  # 分别检查两种协议格式
            call = {**CALL, "index": 0} if stream else CALL  # 序号只出现在流式增量中
            answer = await self.ask(stream, {"tool_calls": [call]}, required=NAME)  # 触发首轮工具约束
            self.assertEqual(self.body["tool_choice"], {"type": "function", "function": {"name": NAME}})  # 请求明确指定函数
            self.assertEqual(self.body["tools"], [get_current_time.wire()])  # 模型接收到真实声明
            self.assertEqual(answer["tool_calls"], [CALL])  # 回填时不带临时序号
        self.assertIsNotNone(datetime.fromisoformat(await get_current_time.run({})).tzinfo)  # 时间带有时区

    async def test_interleaved_fragments(self):  # 两个调用的片段交错返回
        first = {**CALL, "index": 0, "function": {"name": NAME, "arguments": "{"}}  # 第一个调用只给出左括号
        second = {**CALL, "id": "second"}  # 第二个调用独立编号
        extra = ({"tool_calls": [{"index": 0, "function": {"arguments": "}"}}]},)  # 后续片段按序号补全第一个
        answer = await self.ask(True, {"tool_calls": [first, {**second, "index": 1}]}, extra=extra)  # 中间插入完整的第二个调用
        self.assertEqual(answer["tool_calls"], [CALL, second])  # 按序号合并，不能把右括号追加到第二个调用

    async def test_ignored_choice_stays_silent(self):  # 服务忽略指定工具时拒绝误导性正文
        for stream in (False, True):  # 覆盖一次性正文和分片输出
            with self.assertRaises(RuntimeError):  # 模型必须按要求发起调用
                await self.ask(stream, {"content": "猜测时间"}, reason="stop", required=NAME)  # 服务仅给出文字
            self.assertEqual(self.output, [])  # 校验前不向用户输出未调用工具的回答

    async def test_reject_invalid_calls(self):  # 错误调用不能进入会话
        cases = [([CALL, CALL], "tool_calls"), ([{**CALL, "id": ""}], "tool_calls"), ([CALL], "length")]  # 重号、空号、截断
        for stream in (False, True):  # 两种模式使用相同的校验规则
            for calls, reason in cases:  # 为流式测试补上连续序号
                parts = [{**call, "index": i} for i, call in enumerate(calls)] if stream else calls  # 编号问题与分片序号分开验证
                with self.subTest(stream=stream, calls=calls, reason=reason), self.assertRaises(RuntimeError):  # 明确指出失败场景
                    await self.ask(stream, {"tool_calls": parts}, reason=reason)  # 避免指定工具数量约束掩盖重号
        with self.assertRaises(RuntimeError):  # 流式序号缺少第零项
            await self.ask(True, {"tool_calls": [{**CALL, "index": 1}]})  # 禁止按到达顺序错配调用
