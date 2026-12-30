import asyncio  # 让取消和审批消息可以与提问同时处理
import json  # 每行一个协议对象
import sys  # 默认使用进程标准流

from .approvals import ApprovalChannel  # 独立的审批等待通道
from .loop import DEFAULT_SYSTEM, run_turn  # 与命令行共用模型循环
from .session import open_session  # 按请求编号选择会话


async def stdin_lines():  # 把阻塞读取移出事件循环
    while line := await asyncio.to_thread(sys.stdin.buffer.readline):  # 支持管道输入
        yield line  # JSON 解析器按 UTF-8 解码


def send_json(frame):  # stdout 只写协议消息
    data = json.dumps(frame, ensure_ascii=False) + "\n"  # 保留中文
    sys.stdout.buffer.write(data.encode("utf-8"))  # 固定标准流编码
    sys.stdout.buffer.flush()  # 审批通知必须立即到达


async def serve_stdio(model, registry, approvals: ApprovalChannel, lines, send, *, directory=".sessions", system=DEFAULT_SYSTEM):  # 宿主注入依赖
    active, task = None, None  # 同一通道同时只有一个提问
    approvals.notify = lambda item: send({"id": active, "method": "approval", **item})  # 绑定提问编号

    async def prompt(key, params):  # 独立任务处理一个提问
        nonlocal active  # 结束后允许下一次提问
        try:  # 任何单轮错误都返回给对应的调用方
            text = params.get("message")  # 提取用户问题
            if not isinstance(text, str) or not text.strip():  # 拒绝空输入
                raise ValueError("问题不能为空")  # 不建立无效日志
            session = open_session(params.get("sessionId"), directory)  # 恢复指定会话
            answer = await run_turn(model, session, text, registry, system=system, required_tool=params.get("tool"))  # 静默运行
            send({"id": key, "result": {"sessionId": session.id, "text": answer}})  # 返回最终文本
        except asyncio.CancelledError:  # 会话层此时已执行回滚
            send({"id": key, "error": "已取消"})  # 确认原提问结束
        except Exception as error:  # 独立请求失败不终止服务
            send({"id": key, "error": str(error)})  # 最外层报告错误
        finally:  # 无论成功失败都释放当前请求
            active = None  # 等待下一个提问

    try:  # 正常退出和输入关闭都要处理未决任务
        async for line in lines:  # 每一行是一条控制帧
            key = None  # 损坏的消息可能无法读取编号
            try:  # 单帧错误不影响其他请求
                msg = json.loads(line)  # 解码请求
                if not isinstance(msg, dict) or type(msg.get("id")) not in (int, str):  # 仅支持整数和字符串编号
                    raise ValueError("缺少请求编号")  # 拒绝无法关联的帧
                key, params = msg["id"], msg.get("params", {})  # 允许省略参数
                if not isinstance(params, dict):  # 参数必须是对象
                    raise ValueError("请求参数无效")  # 不进入分派
                match msg.get("method"):  # 按方法分派
                    case "prompt":  # 提交新问题
                        if active is not None:  # 防止同时写同一会话
                            raise ValueError("已有请求正在运行")  # 保持原任务继续运行
                        active = key  # 先登记再启动
                        task = asyncio.create_task(prompt(key, params))  # 后台执行
                        await asyncio.sleep(0)  # 确保立即取消也能进入任务的清理逻辑
                    case "approval":  # 响应当前审批
                        approvals.respond(params.get("approvalId"), params.get("outcome"))  # 检查编号和决定
                        send({"id": key, "result": "accepted"})  # 确认已接收
                    case "cancel":  # 取消对应的问题
                        target = params.get("requestId")  # 原始提问编号
                        if active is None or type(target) is not type(active) or target != active:  # 严格匹配请求
                            raise ValueError("请求不存在")  # 拒绝过期取消
                        task.cancel()  # 向模型、审批或工具传播取消
                        send({"id": key, "result": "cancelled"})  # 先确认指令
                    case "shutdown":  # 停止服务
                        if active is not None:  # 关闭时先撤销当前提问
                            task.cancel()  # 触发会话清理
                            await task  # 回滚完成后再回复
                        send({"id": key, "result": "shutdown"})  # 允许客户端退出
                        break  # 停止接收控制帧
                    case _:  # 未知方法
                        raise ValueError("未知方法")  # 向客户端报错
            except ValueError as error:  # 解析和校验失败
                send({"id": key, "error": str(error)})  # 继续读取下一帧
    finally:  # 输入结束后收尾
        approvals.close()  # 断开时解除待审批请求
        if task:  # 保证管道输入结束后还能得到最终回复
            await task  # 等待最后一个问题结束
