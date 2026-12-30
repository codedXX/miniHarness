import asyncio  # 并发执行同一轮的工具

import httpx  # 区分连接中断和协议错误

DEFAULT_SYSTEM = "You are a helpful assistant."  # 原文默认角色


async def run_turn(model, history, text, registry, **options):  # 一次用户输入作为提交单位
    start = len(history)  # 保存取消时的恢复位置
    history.append({"role": "user", "content": text})  # 先加入用户问题
    try:  # 成功时保留完整问答
        return await run_agent_loop(model, history, registry, **options)  # 交给核心循环
    except (Exception, asyncio.CancelledError):  # 中断或失败都要移除残轮
        del history[start:]  # 恢复上一次完整问答
        raise  # 由调用者处理错误


async def run_agent_loop(  # 每轮根据模型的响应决定下一步
    model, history, registry, *, system=DEFAULT_SYSTEM, required_tool=None,  # 模型、历史和工具
    max_rounds=5, write=None, reasoning=None, log=None,  # 轮次上限与输出通道
):  # 仅返回最终文本
    tools = registry.tools  # 固定本轮工具清单
    if required_tool is not None and not any(t["function"]["name"] == required_tool for t in tools):  # 检查指定工具
        raise ValueError("指定工具未注册")  # 不发送无效请求
    retried = False  # 一次用户提问最多允许一次重试

    def on_text(part):  # 跟踪本次模型请求是否已向外输出
        nonlocal emitted  # 避免中途重试导致重复展示
        if write:  # 子任务可以静默运行
            emitted = True  # 一旦输出就不能撤回
            write(part)  # 转发给宿主

    for round_no in range(1, max_rounds + 1):  # 包含断线重试的总请求预算
        if log:  # 仅在需要时显示轮次
            log(f"[round {round_no}/{max_rounds}]")  # 便于定位请求顺序
        messages = [{"role": "system", "content": system}, *history]  # 每次都加入最新历史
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
        history.append(answer)  # 保存模型声明
        calls = answer.get("tool_calls", [])  # 一条回答可以要求多个工具
        if not calls:  # 无工具则交付最终文本
            return answer["content"]  # 返回本轮回答
        if round_no == max_rounds:  # 最后一轮无法再次回填
            break  # 不执行无机会使用的工具
        results = await asyncio.gather(*(registry.execute(call) for call in calls))  # 并发启动，保持调用顺序
        for call, output in zip(calls, results, strict=True):  # 按原编号配对
            fn = call["function"]  # 工具元数据
            if log:  # 记录工具输出
                log(f"[tool] {fn['name']}({fn['arguments']}) → {output}")  # 与原文日志一致
            history.append({"role": "tool", "tool_call_id": call["id"], "content": output})  # 回填模型
    raise RuntimeError("已达到模型请求轮次上限")  # 由外层撤销未完成的问答
