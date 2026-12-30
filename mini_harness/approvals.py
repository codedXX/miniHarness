import asyncio  # 等待外部客户端异步批准
from uuid import uuid4  # 每次审批使用唯一编号


class ApprovalChannel:  # 一个通道同时只处理一项待审批请求
    def __init__(self):  # 由协议入口提供通知函数
        self.notify = None  # 没有接收方时默认拒绝
        self.pending = None  # 保存编号和待完成的决定

    async def ask(self, call):  # 由共享的串行审批入口调用
        if self.notify is None:  # 客户端已经断开
            return False  # 不再发起审批
        if self.pending is not None:  # 串行策略失效时避免覆盖旧请求
            raise RuntimeError("上一项审批尚未结束")  # 暴露错误配置
        key = str(uuid4())  # 审批编号与模型调用编号分开
        decision = asyncio.get_running_loop().create_future()  # 异步等待客户端决定
        self.pending = key, decision  # 先登记再通知
        try:  # 取消提问时也要清理待审批项
            fn = call["function"]  # 只转发工具名称和参数
            self.notify({"approvalId": key, "name": fn["name"], "arguments": fn["arguments"]})  # 请求批准
            return await decision  # 不阻塞协议循环
        finally:  # 决定已经完成或被取消
            self.pending = None  # 防止过期批准误用

    def respond(self, key, outcome):  # 接收客户端的审批决定
        if not self.pending or key != self.pending[0] or self.pending[1].done():  # 核对待审批项
            raise ValueError("审批编号无效")  # 忽略过期或重复的决定
        if outcome not in ("allow", "deny"):  # 仅接受明确决定
            raise ValueError("审批决定无效")  # 客户端可再次发送
        self.pending[1].set_result(outcome == "allow")  # 唤醒等待的工具

    def close(self):  # 客户端关闭输入时释放等待
        self.notify = None  # 后续审批默认拒绝
        if self.pending and not self.pending[1].done():  # 只结束尚未处理的请求
            self.pending[1].set_result(False)  # 不代替用户授权
