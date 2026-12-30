import asyncio  # 同一审批通道同时只展示一个请求
import re  # 限制工具名称

from jsonschema.validators import validator_for  # 使用工具声明对应的 JSON Schema 版本

from .pipeline import Context, run_pipeline  # 具体步骤与注册逻辑分离


def serial_approval(ask):  # 主、子工具表共用同一个排队入口
    lock = asyncio.Lock()  # 不阻塞已经通过审批的工具

    async def approve(call):  # 只串行化用户决定
        async with lock:  # 异常或取消时自动释放
            return await ask(call)  # 返回本次审批决定

    return approve  # 交给注册表复用


class Registry:  # 保存可执行工具与对应校验器
    def __init__(self, tools=(), *, approval=None, requires_approval=None, timeout_ms=30000):  # 宿主提供执行策略
        self.by_name, self.validators = {}, {}  # 同名工具只注册一次
        self.approval = approval  # 主子任务可以共享一个串行审批入口
        self.requires_approval = requires_approval or (lambda name: True)  # 默认所有工具都需要同意
        self.timeout_ms = timeout_ms  # 独立于 MCP 服务超时
        for tool in tools:  # 初始化时可直接提供一组本地工具
            self.register(tool)  # 与动态注册共用检查

    def register(self, tool):  # 添加一个工具并返回注销函数
        name = tool.name  # 固定本次注册的名称
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):  # 兼容模型函数名限制
            raise ValueError(f"工具名无效 {name}")  # 在请求模型之前发现错误
        if name in self.by_name:  # 禁止覆盖原实现
            raise ValueError(f"工具重名 {name}")  # 指明冲突
        schema = validator_for(tool.parameters)  # 按工具声明选择规范
        schema.check_schema(tool.parameters)  # 启动阶段检查非法定义
        validator = schema(tool.parameters)  # 每个工具创建一次校验器
        self.by_name[name], self.validators[name] = tool, validator  # 校验成功后同时生效

        def unregister():  # 只撤销当前注册
            if self.validators.get(name) is validator:  # 旧函数不能删除同名新注册
                del self.by_name[name], self.validators[name]  # 同步撤销校验器

        return unregister  # 供插件失败回滚或动态卸载

    def list(self):  # 获取本地可执行工具
        return list(self.by_name.values())  # 返回独立列表

    @property  # 仅公开模型能识别的字段
    def tools(self):  # 始终使用当前工具清单
        return [tool.wire() for tool in self.list()]  # 不发送本地函数

    async def execute(self, call):  # 输入来自已校验的助手消息
        ctx = Context(call, call["function"]["name"])  # 各调用独立传递状态
        return await run_pipeline(ctx, self)  # 统一执行和错误处理
