import json  # 编码请求并解析事件数据
import os  # 读取模型配置
from dataclasses import dataclass, field  # 集中管理连接参数

import httpx  # 异步发送兼容接口请求
from dotenv import load_dotenv  # 复用仓库根目录的环境配置


@dataclass(frozen=True)  # 一次运行使用同一组连接配置
class Config:  # 字段顺序与请求构造一致
    base_url: str  # 服务根地址
    api_key: str = field(repr=False)  # 打印配置时隐藏密钥
    model: str  # 请求中的模型名称

    @classmethod  # 需要运行命令行时才加载配置
    def load(cls):  # 优先使用当前终端的环境变量
        load_dotenv(".env")  # 不覆盖已经存在的变量
        key, model = os.getenv("OPENAI_API_KEY"), os.getenv("OPENAI_MODEL")  # 读取必需参数
        if not key or not model:  # 在发送请求前报告缺项
            raise ValueError("请设置 OPENAI_API_KEY 和 OPENAI_MODEL")  # 不输出真实配置
        url = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1")  # 可替换为兼容服务
        return cls(url.rstrip("/"), key, model)  # 避免地址多余斜杠


async def parse_sse(lines):  # 网络字节解码和换行处理交给 HTTP 客户端
    event, data = "", []  # 事件名只作用于当前块
    async for line in lines:  # 空行标记一条完整事件
        if not line:  # 只提交完整的事件
            if data:  # 忽略空块与心跳
                yield event, "\n".join(data)  # 合并连续的数据行
            event, data = "", []  # 重置下一块
        elif line.startswith("event:"):  # 可选事件名
            event = line[6:].strip()  # 识别服务端错误通知
        elif line.startswith("data:"):  # 支持带或不带分隔空格的数据
            data.append(line[5:].removeprefix(" "))  # 保留正文中的空格


def assistant_message(message, finish, required_tool):  # 两种模式统一检查工具调用
    if finish not in (None, "stop", "tool_calls") or message.get("function_call"):  # 不接收截断或旧版调用
        raise RuntimeError(f"模型未正常完成（{finish}）")  # 禁止执行部分参数
    calls = message.get("tool_calls")  # 普通回复没有工具
    if calls is None:  # 空值等价于无调用
        calls = []  # 其他无效值由列表检查拒绝
    if not isinstance(calls, list) or finish == "tool_calls" and not calls:  # 结束原因应与内容一致
        raise RuntimeError("模型未提供完整的工具调用")  # 防止缺失工具被当成成功
    ids = set()  # 同批调用的编号必须唯一
    for call in calls:  # 在持久化之前校验全部调用
        key = call.get("id") if isinstance(call, dict) else None  # 读取模型分配的编号
        if not isinstance(key, str) or not key.strip() or key in ids:  # 拒绝空编号和重复编号
            raise RuntimeError("工具调用编号缺失或重复")  # 结果无法准确配对
        ids.add(key)  # 记住该编号
        fn = call.get("function")  # 读取工具名称和参数
        if call.get("type") != "function" or not isinstance(fn, dict):  # 只支持函数调用
            raise RuntimeError("工具调用类型无效")  # 不执行未知类型
        if not isinstance(fn.get("name"), str) or not fn["name"].strip() or not isinstance(fn.get("arguments"), str):  # 参数应为 JSON 字符串
            raise RuntimeError("工具调用格式无效")  # 参数内容在执行阶段检查
    if required_tool and (len(calls) != 1 or calls[0]["function"]["name"] != required_tool):  # 必须恰好一次同名调用
        raise RuntimeError(f"模型未按要求调用指定工具 {required_tool}")  # 避免误报成功
    text = message.get("content")  # 允许发起工具调用时正文为空
    if text is not None and not isinstance(text, str):  # 协议只允许文本或空值
        raise RuntimeError("模型正文格式无效")  # 不记录非文本内容
    result = {"role": "assistant", "content": text}  # 不向历史写入额外字段
    if calls:  # 工具声明须与后续结果配对
        result["tool_calls"] = calls  # 保留模型原始编号
    return result  # 返回规范消息


class Model:  # HTTP 客户端由宿主管理，测试可注入离线传输
    def __init__(self, http: httpx.AsyncClient, cfg: Config):  # 复用连接池
        self.http, self.cfg = http, cfg  # 保存连接和模型信息

    async def chat(self, messages, *, tools=None, required_tool=None, stream=None, write=None, reasoning=None, usage=None):  # 一次模型请求
        if stream is None:  # 调用方可以显式指定响应模式
            stream = os.getenv("STREAM") != "0"  # 默认开启流式输出
        body = {"model": self.cfg.model, "messages": messages, "stream": stream}  # 只发送协议字段
        if tools:  # 仅在有工具时发送声明
            body["tools"] = tools  # 不发送本地执行函数
        if required_tool:  # 可选首轮工具约束
            body["tool_choice"] = {"type": "function", "function": {"name": required_tool}}  # 精确指定名称
        if stream:  # 用量尾片只适用于流式接口
            body["stream_options"] = {"include_usage": True}  # 请求统计信息
        headers = {"Authorization": f"Bearer {self.cfg.api_key}"}  # 使用令牌鉴权
        url = f"{self.cfg.base_url}/chat/completions"  # 拼接聊天补全路径
        async with self.http.stream("POST", url, json=body, headers=headers) as response:  # 取消时自动关闭响应
            if not response.is_success:  # 不把服务端原始错误正文带进日志
                raise RuntimeError(f"模型请求失败 HTTP {response.status_code}")  # 报告状态码
            if stream:  # 按增量接收模型回复
                message, finish = await self._stream(response, None if required_tool else write, reasoning, usage)  # 校验前不展示强制工具轮
            else:  # 一次性读取普通响应
                await response.aread()  # 等待正文
                data = response.json()  # 解码响应
                if not isinstance(data, dict) or data.get("error") is not None or not data.get("choices"):  # 服务可能返回空响应
                    raise RuntimeError("模型响应缺少助手消息")  # 避免回显服务错误
                choice = data["choices"][0]  # 使用第一个候选
                message, finish = choice.get("message") or {}, choice.get("finish_reason")  # 提取助手消息
            answer = assistant_message(message, finish, required_tool)  # 统一检查完整性
            if not stream and write and answer["content"] and not required_tool:  # 普通回复一次显示
                write(answer["content"])  # 输出有效正文
            return answer  # 返回当前模型决策

    async def _stream(self, response, write, reasoning, usage):  # 对照原文按事件拼接文本
        calls, finish = {}, None  # 按序号合并交错到达的工具调用
        parts = []  # 累积正文，不保存额外推理输出
        async for event, raw in parse_sse(response.aiter_lines()):  # 从完整事件读取数据
            if event == "error":  # 错误帧不一定是 JSON
                raise RuntimeError("模型服务返回错误")  # 不回显敏感数据
            if raw == "[DONE]":  # 正常结束标记
                if sorted(calls) != list(range(len(calls))):  # 必须从零开始且连续
                    raise RuntimeError("工具分片编号不连续")  # 拒绝丢失片段的调用
                ordered = [calls[i] for i in range(len(calls))]  # 恢复调用顺序
                return {"content": "".join(parts), "tool_calls": ordered}, finish  # 正文与工具同时返回
            chunk = json.loads(raw)  # 解码单个数据块
            if not isinstance(chunk, dict) or chunk.get("error") is not None:  # 服务可能在响应中间报告失败
                raise RuntimeError("模型服务返回错误")  # 不提交未完成的回答
            if usage and chunk.get("usage"):  # 用量尾片可能没有候选
                usage(chunk["usage"])  # 交付独立统计
            if not chunk.get("choices"):  # 跳过无正文的数据块
                continue  # 继续等待结束标记
            choice = chunk["choices"][0]  # 仅处理第一个候选
            finish = choice.get("finish_reason") or finish  # 用量尾片不能抹掉结束原因
            delta = choice.get("delta") or {}  # 本片内容可能为空
            if delta.get("function_call"):  # 旧版调用没有配对编号
                raise RuntimeError("不支持旧版 function_call")  # 拒绝执行
            for part in delta.get("tool_calls") or []:  # 同一分片可包含多个工具
                index = part.get("index")  # 使用工具序号而非到达时间
                if type(index) is not int or index < 0 or part.get("type", "function") != "function":  # 只合并合法分片
                    raise RuntimeError("工具分片编号或类型无效")  # 停止处理当前响应
                if index not in calls:  # 初始化第一片
                    calls[index] = {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}  # 累加器
                call = calls[index]  # 获取该工具已收到的部分
                if part.get("id"):  # 编号通常只在首片出现
                    call["id"] = part["id"]  # 供结果回填
                for field in ("name", "arguments"):  # 参数可能被拆成任意多片
                    call["function"][field] += (part.get("function") or {}).get(field) or ""  # 完成后才解析 JSON
            if reasoning and delta.get("reasoning_content"):  # 服务额外字段单独处理
                reasoning(delta["reasoning_content"])  # 不写入会话
            if text := delta.get("content"):  # 累积有效文本
                parts.append(text)  # 保持原始顺序
                if write:  # 支持静默调用
                    write(text)  # 实时显示正文
        raise RuntimeError("模型响应流意外中断")  # 缺少结束标记时拒绝残缺结果
