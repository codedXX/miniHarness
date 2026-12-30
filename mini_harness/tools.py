from collections.abc import Awaitable, Callable  # 工具实现可异步执行
from dataclasses import dataclass  # 区分工具声明与本地实现
from datetime import UTC, datetime  # 生成带时区的时间字符串


@dataclass(frozen=True)  # 注册后不修改工具的名称和执行函数
class Tool:  # 模型只能看到声明，执行函数留在本地
    name: str  # 模型调用的工具名
    description: str  # 工具用途
    parameters: dict  # 输入参数的 JSON Schema
    run: Callable[[dict], Awaitable[str]]  # 工具返回交给模型的文本

    def wire(self):  # 转换为兼容接口的函数声明
        spec = {"name": self.name, "description": self.description, "parameters": self.parameters}  # 只取公开字段
        return {"type": "function", "function": spec}  # 组装工具清单项


async def current_time(args):  # 无参数时钟
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")  # 对齐原文的 UTC 毫秒格式


get_current_time = Tool(  # 第一个内置工具
    "get_current_time", "获取当前时间，返回 ISO 8601 字符串",  # 名称与模型说明
    {"type": "object", "properties": {}, "required": []}, current_time,  # 不需要任何参数
)  # 时间工具声明完成
