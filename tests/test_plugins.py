from unittest import TestCase  # 插件启动为同步操作
from unittest.mock import Mock  # 验证依赖错误发生在初始化之前

from mini_harness.plugins import Plugin, PluginContainer, builtin_plugins  # 验证容器和默认插件
from mini_harness.registry import Registry  # 复用真实工具表
from mini_harness.tools import get_current_time, sleep_ms  # 核对本地工具实例


class PluginTests(TestCase):  # 逐项验证插件生命周期
    def test_dependency_order_and_repeated_start(self):  # 依赖顺序优先于声明顺序
        clock, sleep = builtin_plugins  # 使用真实内置插件
        dependent = Plugin(sleep.name, sleep.setup, (clock.name,))  # 将等待插件设置为依赖时钟
        container = PluginContainer([dependent, clock], Registry())  # 故意倒序传入
        container.start()  # 首次启动按依赖排序
        container.start()  # 再次启动不应重复注册
        self.assertEqual(container.names, (clock.name, sleep.name))  # 公布真实初始化顺序
        self.assertEqual(container.tools(), [get_current_time, sleep_ms])  # 本地工具只出现一次

    def test_failed_start_keeps_host_tools(self):  # 启动失败不能删除宿主工具
        def fail(ctx):  # 模拟已注册部分工具后发生错误
            ctx.register_tool(sleep_ms)  # 该工具属于本次启动
            raise RuntimeError("启动失败")  # 触发容器回滚

        host = Registry([get_current_time])  # 在插件启动前已存在的工具
        container = PluginContainer([Plugin("broken", fail)], host)  # 宿主共享同一个注册表
        with self.assertRaisesRegex(RuntimeError, "启动失败"):  # 原始异常应向调用方传播
            container.start()  # 部分注册后发生异常
        self.assertEqual(host.list(), [get_current_time])  # 仅撤销本批新增注册
        self.assertEqual(container.names, ())  # 不公布未成功启动的插件

    def test_invalid_dependencies_never_run_setup(self):  # 依赖图不合法时禁止执行插件
        setup = Mock()  # 记录是否有插件意外启动
        first = Plugin("a", setup, ("b",))  # 第一个插件需要第二个
        second = Plugin("b", setup, ("a",))  # 构成双向依赖
        for plugins in ([first, second], [first], [second, second]):  # 分别验证循环、缺失与重名
            with self.subTest(plugins=plugins), self.assertRaises(ValueError):  # 所有错误都应在启动前发现
                PluginContainer([Plugin("ready", setup), *plugins], Registry()).start()  # 无依赖项也必须等待整张图通过校验
        setup.assert_not_called()  # 即使部分插件可运行也不应启动
