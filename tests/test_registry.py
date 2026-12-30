import asyncio  # 控制工具等待和用户取消
import unittest  # 异步单元测试
from unittest.mock import AsyncMock  # 核对审批调用

from mini_harness.registry import Registry, serial_approval  # 测试真实注册表
from mini_harness.tools import get_current_time, sleep_ms  # 使用实际内置工具


def call(raw):  # 构造等待工具请求
    return {"id": "t", "type": "function", "function": {"name": "sleep_ms", "arguments": raw}}  # 保留原始参数


class RegistryTests(unittest.IsolatedAsyncioTestCase):  # 验证工具系统的各个入口
    async def test_validation_and_timeout(self):  # 校验应在审批前完成
        ask = AsyncMock(side_effect=[False, True])  # 先拒绝再同意
        registry = Registry([sleep_ms], approval=ask, timeout_ms=10)  # 缩短测试时限
        for bad in ["[]", "{", '{"ms":-1}', '{"ms":NaN}', '{"ms":Infinity}']:  # 非对象、语法错误和结构错误
            self.assertTrue((await registry.execute(call(bad))).startswith("error:"))  # 仅回填错误
        ask.assert_not_called()  # 非法输入不得申请审批
        self.assertIn("拒绝", await registry.execute(call('{"ms":500}')))  # 第一次审批未同意
        self.assertIn("超时", await registry.execute(call('{"ms":500}')))  # 第二次超过时限

    async def test_serial_approval(self):  # 并行调用不同时弹出问题
        active = []  # 检查审批是否重叠

        async def ask(item):  # 主动交出事件循环
            active.append(item)  # 开始审批
            await asyncio.sleep(0)  # 允许另一项并发请求
            self.assertEqual(len(active), 1)  # 只有一个待处理决定
            active.pop()  # 本次审批完成
            return True  # 放行

        approve = serial_approval(ask)  # 共用审批锁
        await asyncio.gather(approve(1), approve(2))  # 两个工具同时请求确认

    def test_unregister(self):  # 注销应幂等
        registry = Registry()  # 从空表开始
        remove = registry.register(get_current_time)  # 注册时钟
        with self.assertRaises(ValueError):  # 禁止覆盖
            registry.register(get_current_time)  # 同名注册
        remove()  # 第一次卸载
        registry.register(get_current_time)  # 重新注册同一对象
        remove()  # 旧注销器不得移除新注册
        self.assertEqual(registry.list(), [get_current_time])  # 清单仍然正确
