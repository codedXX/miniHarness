import unittest  # 使用标准库测试框架
from importlib import import_module  # 验证依赖实际可用


class SetupTests(unittest.TestCase):  # 检查 Python 分支的启动环境
    def test_imports(self):  # 导入过程不需要模型凭据
        for name in ("mini_harness", "httpx", "dotenv", "jsonschema", "mcp"):  # 核对直接依赖
            with self.subTest(module=name):  # 失败时指出缺少哪个包
                import_module(name)  # 按实际包名验证导入
