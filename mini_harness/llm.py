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


class Model:  # HTTP 客户端由宿主管理，测试可注入离线传输
    def __init__(self, http: httpx.AsyncClient, cfg: Config):  # 复用连接池
        self.http, self.cfg = http, cfg  # 保存连接和模型信息

    async def chat(self, messages, *, stream=None, write=None, reasoning=None, usage=None):  # 一次模型请求
        if stream is None:  # 调用方可以显式指定响应模式
            stream = os.getenv("STREAM") != "0"  # 默认开启流式输出
        body = {"model": self.cfg.model, "messages": messages, "stream": stream}  # 只发送协议字段
        if stream:  # 用量尾片只适用于流式接口
            body["stream_options"] = {"include_usage": True}  # 请求统计信息
        headers = {"Authorization": f"Bearer {self.cfg.api_key}"}  # 使用令牌鉴权
        url = f"{self.cfg.base_url}/chat/completions"  # 拼接聊天补全路径
        async with self.http.stream("POST", url, json=body, headers=headers) as response:  # 取消时自动关闭响应
            if not response.is_success:  # 不把服务端原始错误正文带进日志
                raise RuntimeError(f"模型请求失败 HTTP {response.status_code}")  # 报告状态码
            if stream:  # 按增量接收模型回复
                return await self._stream(response, write, reasoning, usage)  # 各类输出相互独立
            await response.aread()  # 普通请求一次读完
            data = response.json()  # 解析兼容格式
            if data.get("error") or not data.get("choices"):  # 服务可能以成功状态返回错误
                raise RuntimeError("模型响应缺少助手消息")  # 拒绝无结果的回复
            text = data["choices"][0]["message"].get("content")  # 仅回填正文
            if write and text:  # 非流式一次输出
                write(text)  # 交给调用方显示
            return {"role": "assistant", "content": text}  # 忽略额外字段

    async def _stream(self, response, write, reasoning, usage):  # 对照原文按事件拼接文本
        parts = []  # 累积正文，不保存额外推理输出
        async for event, raw in parse_sse(response.aiter_lines()):  # 从完整事件读取数据
            if event == "error":  # 错误帧不一定是 JSON
                raise RuntimeError("模型服务返回错误")  # 不回显敏感数据
            if raw == "[DONE]":  # 正常结束标记
                return {"role": "assistant", "content": "".join(parts)}  # 返回完整正文
            chunk = json.loads(raw)  # 解码单个数据块
            if chunk.get("error") is not None:  # 服务可能在响应中间报告失败
                raise RuntimeError("模型服务返回错误")  # 不提交未完成的回答
            if usage and chunk.get("usage"):  # 用量尾片可能没有候选
                usage(chunk["usage"])  # 交付独立统计
            if not chunk.get("choices"):  # 跳过无正文的数据块
                continue  # 继续等待结束标记
            delta = chunk["choices"][0].get("delta") or {}  # 本片内容可能为空
            if reasoning and delta.get("reasoning_content"):  # 服务额外字段单独处理
                reasoning(delta["reasoning_content"])  # 不写入会话
            if text := delta.get("content"):  # 累积有效文本
                parts.append(text)  # 保持原始顺序
                if write:  # 支持静默调用
                    write(text)  # 实时显示正文
        raise RuntimeError("模型响应流意外中断")  # 缺少结束标记时拒绝残缺结果
