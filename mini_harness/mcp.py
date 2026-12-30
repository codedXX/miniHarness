import asyncio  # 控制单次调用时间和主动取消
import json  # 读取本地服务清单
import sys  # 示例服务使用当前虚拟环境
from contextlib import AsyncExitStack, asynccontextmanager, suppress  # 逆序释放客户端及其子进程
from contextvars import ContextVar  # 并发调用独立保存协议编号
from pathlib import Path  # 定位用户配置

from mcp import ClientSession, StdioServerParameters, types  # 官方协议客户端与消息类型
from mcp.client.stdio import stdio_client  # 启动子进程并接管标准流

from .plugins import Plugin  # 每个服务注册为一个插件
from .tools import Tool  # 外部工具和内置工具使用相同接口

request_id = ContextVar("mcp_request_id", default=None)  # 取消时需要实际发送的协议编号


class RequestStream:  # 观察出站工具请求，不依赖 SDK 的私有计数器
    def __init__(self, stream):  # 仅包装发送端
        self.stream = stream  # 原始传输由 SDK 管理

    async def __aenter__(self):  # 客户端进入读写循环
        await self.stream.__aenter__()  # 复用原传输生命周期
        return self  # 通过当前包装对象发送

    async def __aexit__(self, *exc):  # 客户端退出读写循环
        return await self.stream.__aexit__(*exc)  # 释放底层资源

    async def send(self, packet):  # 在发送前记录本次调用的编号
        message = packet.message.root  # 取出实际的 JSON-RPC 消息
        if isinstance(message, types.JSONRPCRequest) and message.method == "tools/call":  # 不跟踪普通通知
            request_id.set(message.id)  # 每个任务独立记录
        await self.stream.send(packet)  # 原样发送


def local_tool(client, server, spec, timeout_ms):  # 把外部声明包装为本地工具
    async def run(args):  # 已通过统一审批
        token = request_id.set(None)  # 避免沿用上次调用编号
        try:  # 服务独立的超时优先于宿主的总时限
            async with asyncio.timeout(timeout_ms / 1000):  # 按配置限制一次调用
                result = await client.call_tool(spec.name, args)  # 使用服务端原始名称
        except (TimeoutError, asyncio.CancelledError):  # 工具超时与用户取消都要通知服务端
            if (key := request_id.get()) is not None:  # 仅取消已发出的请求
                params = types.CancelledNotificationParams(requestId=key)  # 与模型生成的工具编号区分
                notice = types.ClientNotification(types.CancelledNotification(params=params))  # 构造协议通知
                with suppress(Exception):  # 服务断开时保留原始异常
                    async with asyncio.timeout(1):  # 避免清理阶段长时间阻塞
                        await client.send_notification(notice)  # 结束远端等待
            raise  # 保留用户取消语义
        finally:  # 立即清理当前调用的编号
            request_id.reset(token)  # 还原之前的上下文
        parts = [part.text if part.type == "text" else part.model_dump_json() for part in result.content]  # 合并多段内容
        text = "\n".join(parts) if parts else json.dumps(result.structuredContent, ensure_ascii=False)  # 兼容纯结构化结果
        return "error: " + text if result.isError else text  # 区分服务自报错误

    name = f"mcp__{server}__{spec.name}"  # 不同服务的同名工具互不覆盖
    return Tool(name, spec.description or spec.name, spec.inputSchema, run)  # 保留服务的参数约束


async def discover(client, name, timeout_ms):  # 支持分页获取服务工具
    tools, params = [], None  # 第一页无需游标
    while True:  # 依次读取后续页
        page = await client.list_tools(params=params)  # 获取声明
        tools.extend(local_tool(client, name, spec, timeout_ms) for spec in page.tools)  # 绑定当前服务
        if not page.nextCursor:  # 已到最后一页
            break  # 注册全部工具
        params = types.PaginatedRequestParams(cursor=page.nextCursor)  # 传入下一页游标

    def setup(ctx):  # 注册时才写入宿主工具表
        for tool in tools:  # 按发现顺序注册
            ctx.register_tool(tool)  # 与本地插件共用回滚逻辑

    return Plugin(f"mcp.{name}", setup)  # 返回当前服务的插件


@asynccontextmanager  # 退出时释放已经建立的全部连接
async def connect_mcp(file="mcp.json"):  # 缺少配置时只使用内置工具
    path = Path(file)  # 从启动目录定位配置
    data = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {"mcpServers": {}}  # 兼容带签名的 UTF-8 文件
    if not isinstance(data, dict) or not isinstance(data.get("mcpServers"), dict):  # 检查配置入口
        raise ValueError("MCP 配置需要 mcpServers 对象")  # 不打印可能含密钥的配置
    servers = data["mcpServers"]  # 按名称读取各服务
    plugins, notes = [], []  # 收集插件与系统说明
    stack = AsyncExitStack()  # 记录每个成功建立的连接
    try:  # 业务异常直接向外传播，避免由 SDK 任务组重复包装
        for name, config in servers.items():  # 每个服务使用独立子进程
            if not isinstance(config, dict) or not isinstance(config.get("command"), str) or not config["command"].strip():  # 检查启动命令
                raise ValueError(f"MCP 服务 {name} 缺少有效的 command")  # 只报告服务名称
            command = config["command"]  # 只执行用户明确配置的程序
            params = StdioServerParameters(  # 使用 SDK 管理标准输入输出
                command=sys.executable if command == "python" else command,  # 复用当前解释器
                args=config.get("args", []), env=config.get("env"), cwd=config.get("cwd"),  # 可选参数和工作目录
            )  # 服务启动参数结束
            reader, writer = await stack.enter_async_context(stdio_client(params))  # 建立进程通道
            client = await stack.enter_async_context(ClientSession(reader, RequestStream(writer)))  # 绑定会话
            async with asyncio.timeout(30):  # 防止服务启动后一直没有回应
                info = await client.initialize()  # 进行初始化握手
                if info.instructions:  # 服务级注意事项放入系统提示
                    notes.append(f"[MCP {name}] {info.instructions}")  # 标注来源
                plugins.append(await discover(client, name, config.get("toolCallTimeoutMs", 5000)))  # 获取工具清单
        yield plugins, "\n".join(notes)  # 交给宿主装配
    finally:  # 无论启动失败、正常退出或中断，都由同一任务释放资源
        await stack.aclose()  # 按连接顺序逆序关闭客户端和子进程
