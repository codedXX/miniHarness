import asyncio  # 在读取输入期间并行处理延时请求
import json  # 每行对应一条协议消息
import sys  # 使用标准输入输出与宿主通信

INSTRUCTIONS = "演示工具提供回声、主动失败和延时，用于验证工具执行。"  # 握手后加入宿主系统提示
TOOLS = [  # 向模型公开的三个工具
    {  # 回声工具
        "name": "echo",  # 服务内名称
        "description": "把 text 原样回声返回",  # 说明文本用途
        "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},  # 必填文本
    },  # 回声声明结束
    {  # 主动失败工具
        "name": "boom",  # 服务内名称
        "description": "总是失败，用来观察工具自报失败（isError）时模型看到什么",  # 观察错误透传
        "inputSchema": {"type": "object", "properties": {}},  # 无需参数
    },  # 失败工具声明结束
    {  # 延时工具
        "name": "slow",  # 服务内名称
        "description": "先睡 ms 毫秒再返回，用来观察 MCP 自己的超时先于注册表超时",  # 观察超时与取消
        "inputSchema": {"type": "object", "properties": {"ms": {"type": "number"}}, "required": ["ms"]},  # 必填毫秒数
    },  # 延时声明结束
]  # 工具清单结束


def send(key, **payload):  # 标准输出只写协议响应
    message = {"jsonrpc": "2.0", "id": key, **payload}  # 保留原始请求编号
    print(json.dumps(message, ensure_ascii=False), flush=True)  # 换行并立即交付给宿主


def text(value):  # 将工具结果包装为标准文本内容
    return {"content": [{"type": "text", "text": value}]}  # 兼容客户端的多段内容格式


async def main():  # 逐行处理请求和通知
    sys.stdin.reconfigure(encoding="utf-8")  # 不依赖终端默认编码
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")  # 统一使用单个换行符
    loop = asyncio.get_running_loop()  # 定时器回调与普通响应在同一线程发送
    sleeping = {}  # 按请求编号保存未完成的定时器

    def finish(key, ms):  # 使用安排定时器时的请求编号
        sleeping.pop(key)  # 及时释放已完成的请求
        duration = int(ms) if ms == int(ms) else ms  # 整毫秒不附加小数后缀
        send(key, result=text(f"slept {duration}ms"))  # 报告等待时长

    try:  # 输入结束或服务退出时清理未完成的等待
        while line := await asyncio.to_thread(sys.stdin.readline):  # 阻塞读行不妨碍慢工具返回
            try:  # 损坏的行不影响下一条请求
                message = json.loads(line)  # 解析单行协议消息
            except ValueError:  # 空行或非法数据
                continue  # 继续读取
            if not isinstance(message, dict):  # 只接受对象形式的消息
                continue  # 忽略其他数据
            key, method = message.get("id"), message.get("method")  # 取出编号与方法
            params = message.get("params", {})  # 无参数方法允许省略该字段
            if not isinstance(params, dict):  # 避免对无效参数进行字段查询
                continue  # 跳过不符合协议的消息
            if method == "notifications/cancelled":  # 客户端取消某个慢工具
                target = params.get("requestId")  # 取消通知自身没有请求编号
                if type(target) in (int, str) and target in sleeping:  # 忽略已完成或无效的编号
                    sleeping.pop(target).cancel()  # 不再发送该请求的结果
                continue  # 通知无需响应
            if type(key) not in (int, str):  # 过滤其他通知和无效请求
                continue  # 不启动工具
            if method == "initialize":  # 与客户端协商服务能力
                send(key, result={  # 返回握手结果
                    "protocolVersion": "2025-06-18",  # 示例使用的协议版本
                    "capabilities": {"tools": {}},  # 只支持工具
                    "serverInfo": {"name": "mini-harness-demo", "version": "0.0.1"},  # 标识示例服务
                    "instructions": INSTRUCTIONS,  # 服务级别使用说明
                })  # 握手结束
            elif method == "tools/list":  # 发现服务工具
                send(key, result={"tools": TOOLS})  # 单页返回全部声明
            elif method == "tools/call":  # 执行指定工具
                name, args = params.get("name"), params.get("arguments", {})  # 提取服务内名称和参数
                if not isinstance(args, dict):  # 只接受对象参数
                    send(key, error={"code": -32602, "message": "invalid arguments"})  # 参数错误
                elif name == "echo":  # 带固定前缀回传文本
                    send(key, result=text("echo:" + str(args.get("text", ""))))  # 支持中文内容
                elif name == "boom":  # 模拟工具主动失败
                    send(key, result={**text("boom failed on purpose"), "isError": True})  # 保留失败标志
                elif name == "slow":  # 延迟回复，不阻塞其他请求
                    ms = args.get("ms", 0)  # 等待时间以毫秒计
                    if key in sleeping or type(ms) not in (int, float) or not 0 <= ms <= 2147483647:  # 避免覆盖已有计时器或无效延时
                        send(key, error={"code": -32602, "message": "invalid delay or request id"})  # 非法延时请求
                    else:  # 保存定时器以响应独立取消
                        sleeping[key] = loop.call_later(ms / 1000, finish, key, ms)  # 以秒为单位安排回调
                else:  # 无此工具
                    send(key, error={"code": -32602, "message": f"unknown tool: {name}"})  # 报告未知名称
            else:  # 其他请求沿用原文行为
                send(key, result={})  # 返回空结果
    finally:  # 客户端断开后无需继续等待
        for timer in sleeping.values():  # 清理未完成的请求
            timer.cancel()  # 不再向已关闭的管道发送响应


if __name__ == "__main__":  # 仅作为独立子进程启动
    asyncio.run(main())  # 由标准库管理事件循环
