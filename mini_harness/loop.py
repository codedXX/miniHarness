import asyncio  # 并发执行同一轮的工具

import httpx  # 区分连接中断和协议错误

from .compact import compact_history  # 对已经结束的历史执行摘要
from .session import append_event, read_messages  # 从会话读取历史并追加结果

DEFAULT_SYSTEM = "You are a helpful assistant."  # 原文默认角色


async def run_turn(model, session, text, registry, **options):  # 一次用户输入作为提交单位
    required_tool = options.get("required_tool")  # 在任何模型请求之前核对工具
    if required_tool is not None and not any(t["function"]["name"] == required_tool for t in registry.tools):  # 禁用未注册的工具
        raise ValueError("指定工具未注册")  # 不触发摘要或写入无效问题
    await compact_history(model, session)  # 先处理旧消息，再记录本次提问
    append_event(session, "user_message", content=text)  # 记录本轮提问
    try:  # 成功时保留完整问答
        return await run_agent_loop(model, session, registry, **options)  # 交给核心循环
    except (Exception, asyncio.CancelledError):  # 中断或失败都要移除残轮
        append_event(session, "turn_cancelled")  # 重放时撤销失败轮次
        raise  # 由调用者处理错误


async def execute_batch(registry, calls):  # 并行启动同一批调用，整轮取消时一并回收
    parent = asyncio.current_task()  # 保留本轮任务，便于传播子工具主动中止

    async def execute(call):  # 工具或审批可以首先收到用户取消
        try:  # 普通失败已经由执行管线转为文本
            return await registry.execute(call)  # 保留同一轮的并发能力
        except asyncio.CancelledError:  # 单个子任务被取消时同步停止兄弟任务
            if not parent.cancelling():  # 避免重复中断已经在清理的父任务
                for sibling in tasks:  # 未开始的审批也必须跳过
                    if sibling is not asyncio.current_task() and not sibling.cancelling():  # 不打断自身清理
                        sibling.cancel()  # 立即撤销尚未完成的调用
            raise  # 保留取消状态

    async with asyncio.TaskGroup() as group:  # 离开时等待全部任务完成清理
        tasks = [group.create_task(execute(call)) for call in calls]  # 创建顺序与模型声明相同
    return [task.result() for task in tasks]  # 按原始顺序取结果，取消时向上传播


async def run_agent_loop(  # 每轮根据模型的响应决定下一步
    model, session, registry, *, system=DEFAULT_SYSTEM, required_tool=None,  # 模型、历史和工具
    max_rounds=5, write=None, reasoning=None, log=None,  # 轮次上限与输出通道
):  # 仅返回最终文本
    tools = registry.tools  # 固定本轮工具清单
    retried = False  # 一次用户提问最多允许一次重试

    def on_text(part):  # 跟踪本次模型请求是否已向外输出
        nonlocal emitted  # 避免中途重试导致重复展示
        if write:  # 子任务可以静默运行
            emitted = True  # 一旦输出就不能撤回
            write(part)  # 转发给宿主

    for round_no in range(1, max_rounds + 1):  # 包含断线重试的总请求预算
        if log:  # 仅在需要时显示轮次
            log(f"[round {round_no}/{max_rounds}]")  # 便于定位请求顺序
        messages = [{"role": "system", "content": system}, *read_messages(session)]  # 每次都加入最新历史
        emitted = False  # 只检查当前请求的正文
        try:  # 自动重试只覆盖模型调用
            answer = await model.chat(messages, tools=tools, required_tool=required_tool, write=on_text, reasoning=reasoning)  # 请求下一步
        except (httpx.ReadError, httpx.RemoteProtocolError) as error:  # 连接在产生完整响应之前中断
            if retried or emitted or round_no == max_rounds:  # 拒绝重复输出或越过请求预算
                raise RuntimeError("模型连接中断，本轮已取消") from error  # 保留原始异常
            retried = True  # 已使用唯一一次重试
            if log:  # 调试时标明断线
                log("[retry] 模型连接中断，重试当前请求")  # 不会重放工具
            continue  # 用同样的历史和首轮约束再次请求
        required_tool = None  # 有效响应后恢复自动选择
        calls = answer.get("tool_calls", [])  # 一批工具共享同一轮模型决策
        if not calls and not (answer.get("content") or "").strip():  # 摘要可为空，普通问答需要有效结果
            raise RuntimeError("模型没有返回正文或工具调用")  # 回滚无效回复
        append_event(session, "assistant_message", content=answer["content"], toolCalls=calls)  # 记录调用声明
        if not calls:  # 无工具则交付最终文本
            return answer["content"]  # 返回本轮回答
        if round_no == max_rounds:  # 最后一轮无法再次回填
            break  # 不执行无机会使用的工具
        results = await execute_batch(registry, calls)  # 并发启动，保持调用顺序
        for call, output in zip(calls, results, strict=True):  # 按原编号配对
            fn = call["function"]  # 工具元数据
            if log:  # 记录工具输出
                log(f"[tool] {fn['name']}({fn['arguments']}) → {output}")  # 与原文日志一致
            append_event(session, "tool_result", toolCallId=call["id"], name=fn["name"], output=output)  # 按编号回填
    append_event(session, "max_rounds_reached")  # 记录停止原因
    raise RuntimeError("已达到模型请求轮次上限")  # 由外层撤销未完成的问答
