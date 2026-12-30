import json  # 每行编码一个事件
import re  # 限定会话编号
from dataclasses import dataclass  # 绑定会话编号与文件
from datetime import UTC, datetime  # 使用统一时间戳
from pathlib import Path  # 处理本地会话目录
from uuid import uuid4  # 生成独立会话编号


@dataclass(frozen=True)  # 同一会话始终指向同一个文件
class Session:  # 日志是对话历史的唯一来源
    id: str  # 外部可恢复的会话编号
    path: Path  # 事件文件位置


def append_event(session, kind, **fields):  # 与 TypeScript 共用事件字段和命名
    ts = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")  # 记录 UTC 时间
    event = {"ts": ts, "type": kind, **fields}  # 合并事件负载
    with session.path.open("a", encoding="utf-8", newline="\n") as log:  # 每次写完立即关闭文件
        log.write(json.dumps(event, ensure_ascii=False) + "\n")  # 一条事件占一行


def read_events(session, recover=False):  # 正常读取不修改历史
    raw = session.path.read_bytes()  # 用字节定位中断时最后一次写入
    if recover and raw and not raw.endswith(b"\n"):  # 启动时检查缺少换行的末条记录
        tail = raw.rsplit(b"\n", 1)[-1]  # 仅尝试修复尾部
        try:  # 完整 JSON 可能只缺行尾换行
            json.loads(tail)  # 核对 UTF-8 和 JSON
        except (ValueError, UnicodeError):  # 保存无法解析的残片
            session.path.with_suffix(f".jsonl.partial-{uuid4()}").write_bytes(tail)  # 先备份再截断
            raw = raw[:-len(tail)]  # 保留完整前缀
            with session.path.open("r+b") as log:  # 不重写已有事件
                log.truncate(len(raw))  # 去掉损坏的结尾
        else:  # 恢复有效末行的分隔符
            with session.path.open("ab") as log:  # 下次追加从新行开始
                log.write(b"\n")  # 补上换行
    return [json.loads(line) for line in raw.splitlines() if line.strip()]  # 中间损坏必须报错


def events_to_messages(events):  # 将事件流重放为模型协议消息
    out, start = [], 0  # 保存可见消息和当前提问的起点
    for event in events:  # 只按写入顺序恢复
        match event["type"]:  # 按事件类型转换
            case "user_message":  # 新的用户提问
                start = len(out)  # 记住回滚位置
                out.append({"role": "user", "content": event["content"]})  # 原样恢复问题
            case "assistant_message":  # 模型回复可能携带多个调用
                answer = {"role": "assistant", "content": event["content"]}  # 仅保留正文
                if calls := event["toolCalls"]:  # 不发送空调用列表
                    answer["tool_calls"] = calls  # 保留调用编号
                out.append(answer)  # 恢复模型决策
            case "tool_result":  # 工具输出紧随声明
                out.append({"role": "tool", "tool_call_id": event["toolCallId"], "content": event["output"]})  # 按编号配对
            case "compacted":  # 压缩只替换已总结的消息前缀
                out[:event["shadowedMessages"]] = [{"role": "user", "content": event["content"]}]  # 新提问仍保留原文
            case "turn_cancelled":  # 显式取消或启动恢复
                del out[event.get("keep", start):]  # 只撤销本轮
    return out  # 诊断事件不进入模型上下文


def find_incomplete_round(events, in_progress=False):  # 找出没有正确结束的第一轮
    start, pending, broken = None, set(), False  # 当前起点、待配对编号及错误状态
    for index, event in enumerate(events):  # 使用事件位置而非消息数
        kind = event["type"]  # 读取事件类型
        if kind == "turn_cancelled":  # 已有回滚记录
            start, pending, broken = None, set(), False  # 上轮不再影响之后的记录
        elif broken:  # 保留原始故障位置直到回滚
            continue  # 不接受后续的补写
        elif kind == "user_message":  # 新一轮不能覆盖未完成的问题
            if start is None:  # 上一轮正常结束
                start = index  # 登记起点
            else:  # 仍然缺少最终答案
                broken = True  # 等待撤销
        elif kind == "assistant_message":  # 一个助手回复对应一批调用
            ids = [call.get("id") for call in event["toolCalls"]]  # 提取模型编号
            broken = start is None or bool(pending) or not all(ids) or len(set(ids)) != len(ids)  # 拒绝重复和遗漏
            pending = set(ids)  # 逐项等待回填
            if not broken and not pending:  # 没有工具调用即为最终回答
                start = None  # 本次提问完整结束
        elif kind == "tool_result":  # 每个结果只能出现一次
            key = event["toolCallId"]  # 按原编号查找
            broken = key not in pending  # 检测孤立或重复结果
            pending.discard(key)  # 已配对的调用不再等待
        if broken and start is None:  # 单独出现的错误事件
            start = index  # 完整历史不受影响
    if in_progress and not pending and not broken:  # 请求期间允许最后一条是用户输入或工具结果
        return None  # 当前可继续发给模型
    return start  # 启动时还需撤销没有最终回答的提问


def read_messages(session):  # 模型读取前验证配对完整性
    events = read_events(session)  # 只读一次文件
    if find_incomplete_round(events, in_progress=True) is not None:  # 不发送残缺工具调用
        raise RuntimeError("工具调用与结果不匹配")  # 报告无效上下文
    return events_to_messages(events)  # 返回最新状态


def open_session(session_id=None, directory=".sessions"):  # 新建或恢复会话
    key = str(uuid4()) if session_id is None else session_id  # 每次新建使用唯一编号
    if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", key):  # 不允许目录分隔符
        raise ValueError("会话编号无效")  # 阻止访问目录外文件
    path = Path(directory) / f"{key}.jsonl"  # 与已有日志共享文件名
    path.parent.mkdir(parents=True, exist_ok=True)  # 按需建立目录
    if not path.exists():  # 恢复时无需更改原文件的时间
        path.touch(mode=0o600)  # 新建私有日志
    session = Session(key, path)  # 绑定持久化位置
    events = read_events(session, recover=True)  # 仅在打开时修复损坏末尾
    if (start := find_incomplete_round(events)) is not None:  # 首个残轮可能从零开始
        keep = len(events_to_messages(events[:start]))  # 计算仍可见的消息数
        append_event(session, "turn_cancelled", keep=keep)  # 追加一次回滚事件
    return session  # 可安全继续提问
