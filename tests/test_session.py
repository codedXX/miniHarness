import tempfile  # 每个测试使用单独目录
import unittest  # 对照完整轮次和异常轮次

from mini_harness.session import append_event, open_session, read_events, read_messages  # 使用真实日志


class SessionTests(unittest.TestCase):  # 检查启动恢复和重放
    def setUp(self):  # 测试目录与用户会话隔离
        self.folder = self.enterContext(tempfile.TemporaryDirectory())  # 测试后自动清理
        self.session = open_session("demo", self.folder)  # 固定编号便于重启验证

    def test_missing_parallel_result(self):  # 两个工具只写入一个结果
        append_event(self.session, "user_message", content="查询")  # 开始一轮
        append_event(self.session, "assistant_message", content=None, toolCalls=[{"id": "a"}, {"id": "b"}])  # 登记两次调用
        append_event(self.session, "tool_result", toolCallId="b", output="完成")  # 缺少第一个结果
        with self.assertRaises(RuntimeError):  # 未修复前不能提交给模型
            read_messages(self.session)  # 检查配对
        for _ in range(2):  # 重复打开不能重复回滚
            self.assertEqual(read_messages(open_session("demo", self.folder)), [])  # 只移除残缺轮次
        self.assertEqual(len(read_events(self.session)), 4)  # 仅增加一次取消标记

    def test_partial_utf8(self):  # 正常历史后附加损坏的字节
        append_event(self.session, "user_message", content="问")  # 历史问题
        append_event(self.session, "assistant_message", content="答", toolCalls=[])  # 历史答案
        with self.session.path.open("ab") as log:  # 模拟写到一半退出
            log.write(b'{"content":"\xe4')  # 截断一个汉字
        restored = open_session("demo", self.folder)  # 再次打开
        self.assertEqual([m["content"] for m in read_messages(restored)], ["问", "答"])  # 保留完整部分
        self.assertEqual(len(list(restored.path.parent.glob("*.partial-*"))), 1)  # 原始字节已备份

    def test_invalid_id(self):  # 会话编号不得越过工作目录
        with self.assertRaises(ValueError):  # 拒绝路径分隔符
            open_session("../other", self.folder)  # 不创建文件
