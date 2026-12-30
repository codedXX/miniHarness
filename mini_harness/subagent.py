from .loop import run_turn  # 主子任务共用模型循环和失败回滚
from .plugins import Plugin, PluginContainer, builtin_plugins  # 只在宿主初始化插件
from .registry import Registry  # 子任务使用单独的注册表
from .session import open_session  # 每次委派建立独立的事件日志
from .tools import Tool  # 对主模型表现为普通工具

SUBAGENT_TOOL_NAME = "subagent"  # 用于注册和过滤递归委派
CHILD_PROMPT = "你是独立的子智能体。完成交付的任务，只返回最终结果。"  # 子会话独有的角色


def create_subagent_tool(  # 将独立的智能体循环封装成工具
    model, registry, *, directory=".sessions", instructions="",  # 共享连接和外部工具说明
    child_system=CHILD_PROMPT, max_rounds=5, timeout_ms=None,  # 子任务单独控制轮次与总时间
):  # 返回可供注册的工具定义
    system = "\n".join(filter(None, [child_system, instructions]))  # 不复制主会话的角色和历史

    async def run(args):  # 主任务批准委派后才创建子会话
        session = open_session(directory=directory)  # 使用新编号记录每一次委派
        tools = [tool for tool in registry.list() if tool.name != SUBAGENT_TOOL_NAME]  # 禁止再次委派
        child_registry = Registry(  # 独立工具清单和参数校验器
            tools, approval=registry.approval, requires_approval=registry.requires_approval,  # 继承主任务的审批通道与策略
            timeout_ms=registry.timeout_ms,  # 继承单个工具的时间上限
        )  # 子注册表装配完成
        return await run_turn(  # 通过统一会话入口运行同一个智能体循环
            model, session, args["prompt"], child_registry,  # 只传入自包含的任务正文
            system=system, max_rounds=max_rounds,  # 不传任何输出回调，静默完成子任务
        )  # 只把最终文本作为工具结果

    return Tool(  # 按原文声明委派用途与约束
        name=SUBAGENT_TOOL_NAME,  # 模型可见的工具名称
        description=(  # 说明何时适合使用独立上下文
            "把一个自包含的任务委派给子 agent，用于调研、范围明确的实现或分析。"  # 聚焦独立任务
            "子 agent 只返回最终结果，看不到当前对话的历史，所以 prompt 必须包含它需要的全部信息。"  # 强调上下文隔离
        ),  # 委派说明结束
        parameters={  # 参数使用工具管线的统一校验
            "type": "object", "additionalProperties": False,  # 只接收任务简述和正文
            "properties": {  # 声明模型需要提供的字段
                "description": {"type": "string", "minLength": 1, "description": "被委派任务的简短描述，供审批与记录使用"},  # 留在主任务
                "prompt": {"type": "string", "minLength": 1, "description": "交给子 agent 的完整、自包含的任务"},  # 传给子任务
            },  # 参数声明结束
            "required": ["description", "prompt"],  # 两项都不可省略
        },  # 任务结构结束
        run=run, timeout_ms=timeout_ms,  # 未指定时使用宿主工具时限
    )  # 生成普通工具


def create_agent(model, approval, plugins=(), instructions="", directory=".sessions"):  # 两种入口共用装配顺序
    registry = Registry(approval=approval)  # 所有工具共用宿主审批通道

    def setup(ctx):  # 只有主注册表安装委派能力
        tool = create_subagent_tool(model, registry, directory=directory, instructions=instructions)  # 共享已建立的连接
        ctx.register_tool(tool)  # 沿用插件启动回滚机制

    delegation = Plugin("builtin.subagent", setup)  # 将委派看作普通内置插件
    container = PluginContainer([*builtin_plugins, *plugins, delegation], registry)  # 先装配基础工具和 MCP
    container.start()  # 启动失败由容器撤销注册
    return registry, container.names  # 返回注册表及调试所需的插件名称
