import json  # 检查实际发出的请求体
from unittest import IsolatedAsyncioTestCase  # 每个用例使用独立的事件循环

import httpx  # 通过内存传输模拟模型服务

from mini_harness.llm import Config, Model  # 使用实际模型客户端


class ModelTests(IsolatedAsyncioTestCase):  # 所有请求都由本地替身响应
    async def asyncSetUp(self):  # 复用连接配置和输入
        transport = httpx.MockTransport(self.respond)  # 不访问外部服务
        http = await self.enterAsyncContext(httpx.AsyncClient(transport=transport))  # 用例结束自动关闭
        self.model = Model(http, Config("https://example.test/v1", "test", "mock"))  # 仅使用虚构密钥
        self.messages = [{"role": "user", "content": "你好"}]  # 固定一条用户消息

    def respond(self, request):  # 记录客户端实际发送的内容
        self.request = request  # 保留请求供断言
        return self.response  # 响应由各用例指定

    async def test_plain_request(self):  # 普通对话只发送必要的协议字段
        self.response = httpx.Response(200, json={"choices": [{"message": {"content": "收到"}}]})  # 服务一次返回正文
        answer = await self.model.chat(self.messages, stream=False)  # 显式选择非流式请求
        self.assertEqual(self.request.method, "POST")  # 使用请求体提交对话
        self.assertEqual(str(self.request.url), "https://example.test/v1/chat/completions")  # 保留接口版本路径
        self.assertEqual(self.request.headers["authorization"], "Bearer test")  # 令牌前缀与密钥之间需要空格
        self.assertEqual(json.loads(self.request.content), {"model": "mock", "messages": self.messages, "stream": False})  # 不携带流式选项
        self.assertEqual(answer, {"role": "assistant", "content": "收到"})  # 返回可加入历史的消息

    async def test_separate_stream_outputs(self):  # 分开处理正文、推理和用量
        self.response = httpx.Response(200, text=(  # 每个事件以空行结束
            'data: {"choices":[{"delta":{"reasoning_content":"分析"}}]}\n\n'  # 推理仅进入回调
            'data: {"choices":[{"delta":{"content":"收"}}]}\n\n'  # 首个正文片段
            'data: {"choices":[{"delta":{"content":"到"},"finish_reason":"stop"}]}\n\n'  # 最后一个正文片段
            'data: {"choices":[],"usage":{"total_tokens":7}}\n\n'  # 尾片没有候选消息
            'data: [DONE]\n\n'  # 正常结束
        ))  # 模拟事件流构造完成
        text, reasoning, usage = [], [], []  # 独立记录各通道输出
        answer = await self.model.chat(  # 使用真实的流式解析逻辑
            self.messages, stream=True, write=text.append, reasoning=reasoning.append, usage=usage.append,  # 各回调只收自己的数据
        )  # 等待流结束
        self.assertEqual(text, ["收", "到"])  # 按顺序增量输出
        self.assertEqual(reasoning, ["分析"])  # 推理没有混入正文
        self.assertEqual(usage, [{"total_tokens": 7}])  # 不丢失用量尾片
        self.assertEqual(answer, {"role": "assistant", "content": "收到"})  # 历史仅保留完整正文

    async def test_failed_or_truncated_stream(self):  # 中断或错误不得伪装成完整回答
        partial = 'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'  # 先收到正常文本
        for tail in ("", 'data:{"error":{"message":"Bearer test"}}\n\ndata: [DONE]\n\n'):  # 模拟缺失结束标记和服务自报错误
            with self.subTest(tail=tail):  # 独立报告两种异常
                self.response = httpx.Response(200, text=partial + tail)  # 即使状态正常也要检查流内容
                with self.assertRaises(RuntimeError) as error:  # 不接受残缺的回复
                    await self.model.chat(self.messages, stream=True)  # 无需提供可选回调
                self.assertNotIn("test", str(error.exception))  # 不将令牌回显给调用方
