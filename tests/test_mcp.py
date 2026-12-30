import asyncio  # 控制并发调用与取消
import json  # 生成临时配置
import tempfile  # 测试不使用用户的服务设置
import unittest  # 验证真实协议交互
from pathlib import Path  # 定位演示程序

from mini_harness.mcp import connect_mcp  # 真实 SDK 客户端
from mini_harness.plugins import PluginContainer  # 通过插件装配工具
from mini_harness.registry import Registry  # 测试统一执行管线


class McpTests(unittest.IsolatedAsyncioTestCase):  # 启动真实本地子进程
    async def test_demo(self):  # 全程无需外部模型
        root = Path(__file__).resolve().parents[1]  # 从仓库读取演示配置
        config = json.loads((root / "mcp.python.example.json").read_text(encoding="utf-8"))  # 只运行内置示例
        demo = config["mcpServers"]["demo"]  # 使用当前解释器
        demo.update(cwd=str(root), toolCallTimeoutMs=300)  # 缩短测试等待
        file = Path(self.enterContext(tempfile.TemporaryDirectory())) / "mcp.json"  # 隔离本地配置
        file.write_text(json.dumps(config), encoding="utf-8")  # 写入临时配置
        async with connect_mcp(file) as (plugins, notes):  # 握手与发现
            self.assertIn("回声", notes)  # 系统提示收到服务说明
            registry = Registry(requires_approval=lambda name: False)  # 示例工具仅在本测试豁免
            PluginContainer(plugins, registry).start()  # 按真实启动方式注册
            self.assertEqual(len(registry.tools), 3)  # 三个工具均已发现

            def call(name, **args):  # 构造模型调用
                fn = {"name": "mcp__demo__" + name, "arguments": json.dumps(args)}  # 同一命名规则
                return registry.execute({"id": "demo", "function": fn})  # 通过真实执行管线转发

            self.assertEqual(await call("echo", text="你好"), "echo:你好")  # 中文跨进程传输
            self.assertEqual(await call("slow", ms=5), "slept 5ms")  # 短延时正常结束
            self.assertIn("error: boom", await call("boom"))  # 服务自报失败
            self.assertIn("超时", await call("slow", ms=3000))  # 服务超时早于总超时
            task = asyncio.create_task(call("slow", ms=3000))  # 准备中途中断
            await asyncio.sleep(0.03)  # 让请求送达
            task.cancel()  # 模拟用户取消
            with self.assertRaises(asyncio.CancelledError):  # 用户取消需要向上传播
                await task  # 等待通知结束
            self.assertEqual(await call("echo", text="继续"), "echo:继续")  # 不影响后续请求

    async def test_preserve_user_error(self):  # 验证子进程退出时不包装业务错误
        folder = self.enterContext(tempfile.TemporaryDirectory())  # 避免读取用户的服务配置
        file = Path(folder) / "mcp.json"  # 仅配置受控演示服务
        server = Path(__file__).resolve().parents[1] / "scripts" / "mcp_server.py"  # 使用演示程序绝对路径
        demo = {"command": "python", "args": [str(server)]}  # 在虚拟环境运行
        file.write_text(json.dumps({"mcpServers": {"demo": demo}}), encoding="utf-8")  # 临时配置
        with self.assertRaisesRegex(ValueError, "指定工具未注册"):  # 应保留原错误类型和消息
            async with connect_mcp(file):  # 确保已经建立连接
                raise ValueError("指定工具未注册")  # 模拟宿主请求失败
