import os  # 仅在测试期间覆盖压缩预算
from tempfile import TemporaryDirectory  # 隔离真实的会话日志
from unittest import IsolatedAsyncioTestCase  # 离线测试摘要请求
from unittest.mock import AsyncMock, patch  # 模拟模型并恢复环境变量

from mini_harness.compact import compact_history, estimate_tokens, find_compaction_cut  # 检查预算和切点
from mini_harness.session import append_event, open_session, read_events, read_messages  # 核对压缩前后实际存储


class CompactTests(IsolatedAsyncioTestCase):  # 压缩不能破坏工具配对或重复注入摘要
    def test_parallel_cut(self):  # 预算只能容纳第二条工具结果和其后消息
        self.assertEqual(estimate_tokens("现在几点？abc"), 6)  # 五个中文字符和三个英文字母
        messages = [  # 同一条助手消息声明两次并行调用
            {"role": "user", "content": "你好"},  # 更早的一轮完整对话可被总结
            {"role": "assistant", "content": "你好"},  # 先前答复
            {"role": "user", "content": "查两次时间"},  # 旧轮次起点
            {"role": "assistant", "content": None, "tool_calls": [{"id": "a"}, {"id": "b"}]},  # 共同调用声明
            {"role": "tool", "tool_call_id": "a", "content": "甲" * 500},  # 巨大的首条结果放不下
            {"role": "tool", "tool_call_id": "b", "content": "乙"},  # 第二条可完整保留
            {"role": "assistant", "content": "完成"},  # 结束工具轮次
            {"role": "user", "content": "谢谢"},  # 最近一轮须保留
            {"role": "assistant", "content": "不客气"},  # 最终回复
        ]  # 倒序累计的自然切点位于并行结果之间
        self.assertEqual(find_compaction_cut(messages, 100), 3)  # 切点应退到共同的调用声明

    @patch.dict(os.environ, COMPACT_THRESHOLD="500", COMPACT_KEEP="30")  # 旧长问答超过阈值
    async def test_summary_and_replay(self):  # 使用真实日志验证无效摘要与重启恢复
        directory = self.enterContext(TemporaryDirectory())  # 独立的会话目录
        session = open_session("demo", directory)  # 不读取用户日志
        for question in ("旧问题" * 500, "最近的问题"):  # 生成两轮已完成的问答
            append_event(session, "user_message", content=question)  # 写入问题
            append_event(session, "assistant_message", content="收到", toolCalls=[])  # 正常结束本轮
        before = read_messages(session)  # 记录原始历史
        model = AsyncMock()  # 仅替换模型接口
        for reply in ({"content": "  "}, {"content": "无效", "tool_calls": [{"id": "a"}]}):  # 拒绝空白和工具调用
            model.chat.return_value = {"role": "assistant", **reply}  # 模拟不合格的摘要
            await compact_history(model, session)  # 两种情况都应保留原文
            self.assertEqual(read_messages(session), before)  # 没有误替换旧历史
        model.chat.return_value = {"role": "assistant", "content": "旧问题已解决"}  # 提供有效短摘要
        await compact_history(model, session)  # 只压缩第一轮
        args, kwargs = model.chat.await_args  # 核对真实发出的摘要请求
        self.assertEqual(kwargs, {"stream": False})  # 非流式总结且不发送任何工具
        self.assertEqual(args[0][:-1], before[:2])  # 最近一轮没有交给模型总结
        self.assertEqual(args[0][-1]["role"], "user")  # 最后追加用户指令
        self.assertIn("不要调用任何工具", args[0][-1]["content"])  # 明确禁止模型调用工具
        events = [event for event in read_events(session) if event["type"] == "compacted"]  # 查找真正落盘的摘要
        self.assertEqual(len(events), 1)  # 无效响应不会写入额外事件
        self.assertEqual(events[0]["content"], "历史摘要\n旧问题已解决")  # 摘要直接存入压缩事件
        restored = open_session(session.id, directory)  # 模拟另一进程重启
        await compact_history(model, restored)  # 压缩后的短历史无需再次总结
        self.assertEqual(model.chat.await_count, 3)  # 只有先前的两次无效尝试和一次成功
        summary = {"role": "user", "content": events[0]["content"]}  # 唯一的历史摘要
        self.assertEqual(read_messages(restored), [summary, *before[2:]])  # 摘要只出现一次，最近问答保留原文
