import asyncio  # 工具执行超时与用户取消
import json  # 解析工具调用参数
from dataclasses import dataclass  # 保存本次调用状态

from .tools import Tool  # 已注册工具的公开类型


@dataclass  # 每个并行调用独享一个上下文
class Context:  # 步骤间只传递本次调用的中间结果
    call: dict  # 原始调用保留编号和参数文本
    name: str  # 待查找的工具名
    tool: Tool | None = None  # 查找成功后填入实现
    args: dict | None = None  # 解析后得到的对象
    output: str | None = None  # 执行完成后得到的结果


async def lookup_step(ctx, registry):  # 第一步按名称查找
    ctx.tool = registry.by_name.get(ctx.name)  # 不缓存可被卸载的工具
    if ctx.tool is None:  # 未注册时告诉模型可用名称
        raise ValueError(f"未知工具 {ctx.name}，可用工具 {', '.join(registry.by_name)}")  # 阻止后续步骤


def reject_constant(value):  # Python 默认接受 JSON 规范以外的特殊浮点值
    raise ValueError(f"非法 JSON 数值 {value}")  # 禁止 NaN 和无穷大到达工具


async def parse_step(ctx, registry):  # 第二步解析参数
    raw = ctx.call["function"]["arguments"]  # 原始参数仍保留用于审批
    ctx.args = json.loads(raw.strip() or "{}", parse_constant=reject_constant)  # 兼容空字符串表示无参
    if not isinstance(ctx.args, dict):  # 工具输入必须是对象
        raise ValueError("工具参数必须是 JSON 对象")  # 拒绝数组和空值


async def validate_step(ctx, registry):  # 第三步验证参数
    validator = registry.validators[ctx.name]  # 复用注册时准备的校验器
    error = next(validator.iter_errors(ctx.args), None)  # 只报告首个错误
    if error:  # 不为非法参数询问用户
        raise ValueError(error.message)  # 由主循环回填给模型


async def approval_step(ctx, registry):  # 第四步按策略申请批准
    if registry.requires_approval(ctx.name):  # 宿主可以显式豁免某些工具
        if not registry.approval or not await registry.approval(ctx.call):  # 没有审批入口时默认拒绝
            raise PermissionError(f"用户拒绝执行 {ctx.name}")  # 拒绝不会中止整轮对话


async def timeout_step(ctx, registry):  # 第五步在批准之后开始计时
    seconds = (ctx.tool.timeout_ms or registry.timeout_ms) / 1000  # 毫秒转换为秒
    try:  # 执行超时和用户主动取消分开处理
        async with asyncio.timeout(seconds):  # 到期时取消异步工具
            ctx.output = await ctx.tool.run(ctx.args)  # 执行已经批准的工具
    except TimeoutError as error:  # 给模型提供可理解的反馈
        raise TimeoutError(f"工具 {ctx.name} 执行超时") from error  # 用户取消仍向上传递


STEPS = (lookup_step, parse_step, validate_step, approval_step, timeout_step)  # 顺序与原文一致


async def run_pipeline(ctx, registry):  # 一条管线服务所有工具
    try:  # 任一步失败都会跳过其余步骤
        for step in STEPS:  # 依次查找、解析、校验、审批、执行
            await step(ctx, registry)  # 当前调用共享上下文
        if not isinstance(ctx.output, str):  # 只允许文本返回模型
            raise TypeError("工具没有返回文本结果")  # 不把缺失结果当作成功
        return ctx.output  # 正常返回工具输出
    except Exception as error:  # CancelledError 不属于普通异常
        return f"error: {error}"  # 允许模型下一轮根据错误修正
