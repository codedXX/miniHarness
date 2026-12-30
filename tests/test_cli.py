import json  # 按兼容协议编解码聊天消息
import os  # 仅保留运行解释器必需的系统环境
import subprocess  # 启动独立的命令行进程
import sys  # 复用当前测试解释器
import unittest  # 管理测试和资源清理
from http.server import BaseHTTPRequestHandler, HTTPServer  # 仅监听本地回环地址
from pathlib import Path  # 定位仓库根目录
from tempfile import TemporaryDirectory  # 隔离用户会话和配置
from threading import Thread  # 在子进程运行期间响应本地请求


class CliTests(unittest.TestCase):  # 从真实入口验证两种响应模式
    def test_resume_across_processes(self):  # 同一编号跨进程恢复中文对话
        requests = []  # 按到达顺序保存模型请求

        class Handler(BaseHTTPRequestHandler):  # 模拟只会回显第一次提问的服务
            def log_message(self, *args):  # 关闭服务器默认日志
                pass  # 避免干扰测试输出

            def do_POST(self):  # 处理聊天补全请求
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))  # 读取实际发送的请求
                requests.append(body)  # 供主线程核对历史和工具选择
                stream = body["stream"]  # 按请求的模式回答
                answer = {"content": body["messages"][1]["content"]}  # 第二次必须从历史中读到名字
                data = json.dumps({"choices": [{"delta" if stream else "message": answer}]}, ensure_ascii=False)  # 中文原样编码
                self.send_response(200)  # 两种模式共用成功状态
                self.send_header("Content-Type", "text/event-stream" if stream else "application/json")  # 标识响应格式
                self.end_headers()  # 开始发送正文
                self.wfile.write((f"data: {data}\n\ndata: [DONE]\n\n" if stream else data).encode())  # 完整结束流

        cwd = self.enterContext(TemporaryDirectory())  # 每次测试使用空白工作目录
        server = self.enterContext(HTTPServer(("127.0.0.1", 0), Handler))  # 系统分配空闲端口
        Thread(target=server.serve_forever, daemon=True).start()  # 后台接收客户端请求
        self.addCleanup(server.shutdown)  # 断言失败也会停止服务
        env = {k: os.environ[k] for k in ("SYSTEMROOT", "PATH") if k in os.environ}  # 不继承用户的模型配置
        env.update(PYTHONPATH=str(Path(__file__).resolve().parents[1]), SESSION_ID="demo", NO_PROXY="*")  # 从临时目录加载项目
        env.update(OPENAI_BASE_URL=f"http://127.0.0.1:{server.server_port}/v1", OPENAI_API_KEY="test", OPENAI_MODEL="mock")  # 显式指定假服务

        def run(mode, *args):  # 每次使用全新的解释器
            return subprocess.run(  # 从终端入口发起单次提问
                [sys.executable, "-m", "mini_harness", *args], cwd=cwd, env={**env, "STREAM": mode},  # 共享临时日志
                capture_output=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=15,  # 不允许等待交互输入
            )  # 返回退出状态和分离的输出

        for mode, question in [("1", "我叫小明"), ("0", "我叫什么？")]:  # 首轮流式，恢复后非流式
            result = run(mode, question)  # 实际执行命令
            self.assertEqual(result.returncode, 0, result.stderr)  # 显示启动失败原因
            self.assertEqual(result.stdout.strip(), "我叫小明")  # 回显的是首次提问
        self.assertEqual([r["stream"] for r in requests], [True, False])  # 两次请求确实采用不同模式
        self.assertEqual([m["role"] for m in requests[1]["messages"]], ["system", "user", "assistant", "user"])  # 上轮问答完整恢复
        result = run("0", "--tool", "get_current_time", "现在几点？")  # 模拟服务忽略强制工具
        self.assertEqual(requests[-1]["tool_choice"]["function"]["name"], "get_current_time")  # 确认首轮约束已发送
        self.assertNotEqual(result.returncode, 0)  # 命令必须报告失败
        self.assertIn("未按要求", result.stderr)  # 提供明确的排错信息
        self.assertEqual(result.stdout, "")  # 不输出不符合要求的回答
