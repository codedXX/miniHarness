from collections.abc import Callable  # 描述插件提供的初始化函数
from contextlib import ExitStack  # 启动失败时逆序撤销本次注册
from dataclasses import dataclass  # 插件和初始化上下文只保存声明
from graphlib import CycleError, TopologicalSorter  # 按依赖关系计算启动顺序

from .registry import Registry  # 宿主提供共享注册表
from .tools import Tool, get_current_time, sleep_ms  # 内置工具实现


@dataclass(frozen=True)  # 插件只能通过此入口注册工具
class PluginContext:  # 隐藏宿主注册表以保证回滚完整
    register_tool: Callable[[Tool], None]  # 注册一个本地工具


@dataclass(frozen=True)  # 固定插件的依赖和初始化逻辑
class Plugin:  # 每个插件可注册多个工具
    name: str  # 唯一插件名
    setup: Callable[[PluginContext], None]  # 前置插件就绪后调用
    dependencies: tuple[str, ...] = ()  # 默认没有依赖


class PluginContainer:  # 管理插件启动与工具注册
    def __init__(self, plugins, registry: Registry):  # 使用已有注册表，保留宿主工具
        self._plugins = tuple(plugins)  # 保存声明顺序，失败后允许重试
        self._registry = registry  # 注册和查询使用同一个工具表
        self.names = ()  # 成功启动后才公布插件名

    def start(self):  # 先验证依赖，再执行初始化
        if self.names:  # 避免同一容器重复注册
            return  # 已经启动
        plugins = {plugin.name: plugin for plugin in self._plugins}  # 以名称解析依赖
        if len(plugins) != len(self._plugins):  # 防止同名插件互相覆盖
            raise ValueError("插件重名")  # 在启动前拒绝冲突
        graph = {name: plugin.dependencies for name, plugin in plugins.items()}  # 每个插件对应所需前置项
        try:  # 先完整计算顺序，避免依赖出错时执行部分插件
            order = tuple(TopologicalSorter(graph).static_order())  # 共享依赖只初始化一次
        except CycleError as error:  # 报告构成循环的插件
            raise ValueError("插件循环依赖 " + " → ".join(error.args[1])) from error  # 保留原始错误
        for name in order:  # 排序结果也包含未声明的依赖名
            if name not in plugins:  # 禁止跳过缺失的插件
                raise ValueError(f"缺少插件 {name}")  # 提示具体缺项

        with ExitStack() as undo:  # 只追踪本次启动新增的工具
            def register_tool(tool):  # 对插件公开唯一注册入口
                undo.callback(self._registry.register(tool))  # 注册成功后保存对应的注销函数

            context = PluginContext(register_tool)  # 不暴露其他注册方式
            for name in order:  # 按前置依赖顺序依次初始化
                plugins[name].setup(context)  # 任何异常都会触发逆序回滚
            undo.pop_all()  # 全部成功后保留注册结果
            self.names = order  # 公布实际启动顺序

    def tools(self):  # 返回当前可用的本地工具
        return self._registry.list()  # 工具清单由注册表统一维护


builtin_plugins = (  # 内置插件使用同一套注册入口
    Plugin("builtin.time", lambda ctx: ctx.register_tool(get_current_time)),  # 时钟能力
    Plugin("builtin.sleep", lambda ctx: ctx.register_tool(sleep_ms)),  # 等待能力
)  # 内置插件清单结束
