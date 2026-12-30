import json  # 还原模型工具参数


class Registry:  # 将模型声明和本地执行分开
    def __init__(self, tools):  # 由宿主传递工具清单
        self.by_name = {tool.name: tool for tool in tools}  # 按名称查找工具

    @property  # 不发送本地函数
    def tools(self):  # 生成模型需要的清单
        return [tool.wire() for tool in self.by_name.values()]  # 统一声明

    async def execute(self, call):  # 一次调用的执行边界
        fn = call["function"]  # 名称和参数字符串
        try:  # 工具错误作为文本反馈给模型
            tool = self.by_name[fn["name"]]  # 查找工具
            args = json.loads(fn["arguments"].strip() or "{}")  # 无参数时使用空对象
            return await tool.run(args)  # 可并行执行
        except Exception as error:  # 用户取消不在普通异常范围内
            return f"error: {error}"  # 保留失败原因
