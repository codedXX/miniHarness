import json  # 编码模型交付的任务参数
from pathlib import Path  # 找到独立的子会话
from tempfile import TemporaryDirectory  # 隔离测试日志
from unittest import IsolatedAsyncioTestCase  # 真实运行两层异步循环
from unittest.mock import AsyncMock  # 只替换模型接口和人工审批

from mini_harness.loop import run_turn  # 主会话入口
from mini_harness.registry import Registry, serial_approval  # 共享审批队列
from mini_harness.session import Session, open_session, read_events, read_messages  # 检查实际持久化结果
from mini_harness.subagent import create_subagent_tool  # 将子智能体注册为工具
from mini_harness.tools import get_current_time  # 子任务使用真实的内置工具


def call(name, **args):  # 构造标准工具调用
    function = {"name": name, "arguments": json.dumps(args)}  # 参数作为字符串传递
    return {"id": name, "type": "function", "function": function}  # 用不同工具名区分调用编号


DELEGATE = call("subagent", description="查时间", prompt="独立查询时间")  # 主模型委派独立任务
CLOCK = call(get_current_time.name)  # 子模型调用时钟


class SubagentTests(IsolatedAsyncioTestCase):  # 验证父子上下文隔离
    def setUp(self):  # 每项测试单独建立会话和工具表
        self.directory = Path(self.enterContext(TemporaryDirectory()))  # 自动回收所有测试日志
        self.parent = open_session("main", self.directory)  # 主会话有固定编号
        self.model = AsyncMock()  # 不访问外部服务
        self.ask = AsyncMock(return_value=True)  # 允许并记录每次工具审批
        self.registry = Registry([get_current_time], approval=serial_approval(self.ask))  # 初始只有时钟

    def child_session(self):  # 不执行恢复逻辑，避免自动修复掩盖遗漏
        child, = set(self.directory.glob("*.jsonl")) - {self.parent.path}  # 主会话以外应恰有一个日志
        return Session(child.stem, child)  # 直接读取子会话

    async def test_isolated_tool_loop(self):  # 主子各两次模型请求
        tool = create_subagent_tool(self.model, self.registry, directory=self.directory, instructions="外部工具说明")  # 注入服务说明
        self.registry.register(tool)  # 委派工具只应在主循环出现
        output = []  # 收集用户实际看到的内容
        replies = iter([DELEGATE, CLOCK, "子任务完成", "主任务完成"])  # 固定场景，防止错误委派导致无限递归

        def answer(messages, *, write, **options):  # 按真实调用顺序返回决策
            reply = next(replies)  # 主模型与子模型共享一个接口
            if isinstance(reply, dict):  # 每个智能体先使用工具
                return {"role": "assistant", "content": None, "tool_calls": [reply]}  # 请求委派或时钟
            write(reply)  # 模拟真实的增量输出
            return {"role": "assistant", "content": reply}  # 交给各自的会话保存

        self.model.chat.side_effect = answer  # 接入本地模型
        await run_turn(self.model, self.parent, "只供主会话", self.registry, write=output.append)  # 发起委派
        main, start, finish, final = self.model.chat.await_args_list  # 调用次序应为主、子、子、主
        self.assertEqual(main.kwargs["tools"], self.registry.tools)  # 主会话拥有委派工具
        self.assertEqual(start.kwargs["tools"], [get_current_time.wire()])  # 子会话只有时钟
        self.assertIn("外部工具说明", start.args[0][0]["content"])  # 子提示保留服务说明
        self.assertEqual(start.args[0][1:], [{"role": "user", "content": "独立查询时间"}])  # 不复制主历史
        self.assertRegex(finish.args[0][-1]["content"], r"^\d{4}-\d{2}-\d{2}T.*Z$")  # 子循环拿到真实时间
        self.assertEqual(final.args[0][-1], {"role": "tool", "tool_call_id": "subagent", "content": "子任务完成"})  # 只回传最终答案
        self.assertEqual([item.args[0] for item in self.ask.await_args_list], [DELEGATE, CLOCK])  # 子调用不能绕过审批
        self.assertEqual(output, ["主任务完成"])  # 终端没有子任务输出
        child_messages = read_messages(self.child_session())  # 检查独立的子日志
        self.assertEqual(child_messages[:-1], finish.args[0][1:])  # 只有子会话保留时钟结果
        self.assertEqual(child_messages[-1]["content"], "子任务完成")  # 最终答案正常落盘
        parent_text = [m["content"] for m in read_messages(self.parent)]  # 主日志只记录委派与返回值
        self.assertEqual(parent_text, ["只供主会话", None, "子任务完成", "主任务完成"])  # 不含时钟结果

    async def test_child_budget_rolls_back(self):  # 独立限制子任务轮数
        tool = create_subagent_tool(self.model, self.registry, directory=self.directory, max_rounds=1)  # 只允许一次请求
        self.registry.register(tool)  # 通过真实工具管线运行
        self.model.chat.return_value = {"role": "assistant", "content": None, "tool_calls": [CLOCK]}  # 最后一轮仍请求时钟
        result = await self.registry.execute(DELEGATE)  # 直接执行一次委派
        self.assertRegex(result, r"^error: .*上限")  # 失败作为普通工具错误回传
        self.ask.assert_awaited_once_with(DELEGATE)  # 超出预算后不再申请时钟审批
        child = self.child_session()  # 读取子日志中的失败轨迹
        self.assertEqual([e["type"] for e in read_events(child)[-2:]], ["max_rounds_reached", "turn_cancelled"])  # 主动回滚
        self.assertEqual(read_messages(child), [])  # 未配对的请求不会保留
