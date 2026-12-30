import json  # 估算消息和工具声明的序列化开销
import os  # 读取用户设置的预算
import re  # 匹配中文及全角字符

from .session import append_event, read_messages  # 压缩只追加事件

CJK = re.compile(r"[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]")  # 原文采用的字符范围
INSTRUCTION = "请总结之前的对话，保留目标、约束、关键事实和未完成事项。只返回摘要，不要调用任何工具。"  # 限制摘要任务


def estimate_tokens(text):  # 在发出模型请求前估算文本开销
    cjk = len(CJK.findall(text))  # 中文字符每个按一个词元估算
    return cjk + (len(text) - cjk + 3) // 4  # 其余字符按每四个一个词元向上取整


def message_tokens(message):  # 包含角色、工具编号和参数
    return estimate_tokens(json.dumps(message, ensure_ascii=False, separators=(",", ":")))  # 使用紧凑格式


def find_compaction_cut(messages, keep):  # 从最近的消息向前累计
    latest = next((i for i in reversed(range(len(messages))) if messages[i]["role"] == "user"), -1)  # 最近一次提问
    if latest <= 0:  # 至少保留一个完整问答
        return 0  # 没有足够的旧历史可压缩
    cut = len(messages)  # 切点之前的消息交给摘要模型
    while cut > 0:  # 尽量保留预算内的原文
        keep -= message_tokens(messages[cut - 1])  # 加入更早的一条消息
        if keep < 0:  # 这一条超过保留预算
            break  # 不再扩大保留区
        cut -= 1  # 接受这一条消息
    cut = min(cut, latest)  # 不拆分最近的问答
    while cut and messages[cut]["role"] == "tool":  # 多条结果可对应同一个调用声明
        cut -= 1  # 回退到助手发起调用的位置
    if cut and messages[cut]["role"] == "assistant" and not messages[cut].get("tool_calls"):  # 普通答案应与旧问题一起总结
        cut += 1  # 避免只留下孤立答案
    return cut  # 不包含请求时附加的系统提示


async def compact_history(model, session):  # 仅在新一轮开始前运行
    threshold = int(os.getenv("COMPACT_THRESHOLD", "12000"))  # 超过阈值才触发
    keep = int(os.getenv("COMPACT_KEEP", "4000"))  # 最近消息的保留预算
    if not threshold > keep >= 0:  # 校验预算的顺序
        raise ValueError("压缩阈值应大于非负的保留预算")  # 提醒调整配置
    messages = read_messages(session)  # 只读可见历史
    costs = [message_tokens(message) for message in messages]  # 同一份估值用于比较新旧开销
    if sum(costs) <= threshold:  # 短会话无需额外请求
        return  # 保持历史不变
    cut = find_compaction_cut(messages, keep)  # 调用和结果必须配对
    if cut < 2:  # 只有极少旧消息
        return  # 不为一条摘要再次生成摘要
    instruction = {"role": "user", "content": INSTRUCTION}  # 追加专用摘要要求
    answer = await model.chat([*messages[:cut], instruction], stream=False)  # 不发送工具清单
    summary = (answer.get("content") or "").strip()  # 忽略无意义空白
    if not summary or answer.get("tool_calls"):  # 只接受有效的纯文本摘要
        return  # 不覆盖原始上下文
    content = "历史摘要\n" + summary  # 标明摘要来源
    if message_tokens({"role": "user", "content": content}) < sum(costs[:cut]):  # 仅在确实缩短时替换
        append_event(session, "compacted", shadowedMessages=cut, content=content)  # 保存一条可重放的压缩事件
