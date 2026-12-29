import { createInterface } from 'node:readline/promises'; // 按行读取用户输入
import { openSession } from './session.ts'; // 新建或恢复会话
import { connectMcp, type Extensions } from './mcp.ts'; // 按本地配置启动扩展
import { config, type Config } from './llm.ts'; // 引入接口配置与类型
import { createAgentRegistry } from './subagent.ts'; // 建立含委派能力的工具表
import type { Approval } from './registry.ts'; // 在执行前串行询问用户
import { ApprovalChannel } from './approvals.ts'; // 外部客户端负责审批决定
import { serveStdio } from './stdio.ts'; // 切换到结构化通信模式
import { repl } from './repl.ts'; // 逐行输入和会话控制
import { runTurn } from './turn.ts'; // 每次提交完整的一轮对话

async function main() { // 支持单次提问和持续会话
  const cfg = config(); // 复用同一服务配置
  const extensions = await connectMcp(); // 没有配置时不启动子进程
  try { // 两种入口共用连接生命周期
    if (process.argv[2] === '--stdio') { // 标准流模式只输出 JSON 协议帧
      const approvals = new ApprovalChannel(); // 模型循环和通信层共享审批通道
      const registry = createAgentRegistry(cfg, approvals.ask, extensions); // 由宿主装配工具
      await serveStdio({ // 输入和输出均可替换
        input: process.stdin, // 接收客户端指令
        output: process.stdout, // 发送服务响应
        cfg, registry, approvals, extensions, // 注入应用依赖
      }); // 服务结束
    } else await interactive(cfg, extensions); // 普通终端会话
  } finally { await extensions.close(); } // 正常退出和异常退出都关闭客户端
} // 应用入口结束

async function interactive(cfg: Config, extensions: Extensions) { // 启动终端交互
  const args = process.argv.slice(2); // 只识别开头的工具选项，保留问题原文
  if (args[0] === '--repl') args.shift(); // 支持文档中的显式交互入口
  const specified = args[0] === '--tool'; // 仅为单次提问指定工具
  const requiredTool = specified ? args[1] : undefined; // 普通聊天仍由模型选择
  const question = args.slice(specified ? 2 : 0).join(' ').trim(); // 剩余参数组成问题
  if (specified && (!requiredTool || !question || question === '/exit')) throw new Error('用法：npm start -- --tool 工具名 "问题"'); // 不把工具选择带入下一轮
  const session = openSession(process.env.SESSION_ID); // 通过环境变量指定历史会话
  console.error('[session]', session.id); // 保留供下次恢复
  const approve: Approval = async (call, signal) => { // 所有工具默认都需同意
    if (!process.stdin.isTTY || closed.signal.aborted) return false; // 非交互输入不能替用户批准
    const prompt = `允许执行 ${call.function.name}(${call.function.arguments})？[y/N] `; // 展示工具与完整参数
    const answer = await rl.question(prompt, { signal: AbortSignal.any([signal, closed.signal]) }); // 等待决定或取消
    return /^y(es)?$/i.test(answer.trim()); // 默认拒绝
  }; // 审批通道就绪
  const registry = createAgentRegistry(cfg, approve, extensions, undefined, console.error); // 启动时校验插件和工具
  const rl = createInterface({ input: process.stdin, output: process.stdout }); // 插件启动成功后再监听输入，避免失败时挂起
  const closed = new AbortController(); // 终端关闭时不再等待用户输入
  rl.once('close', () => closed.abort()); // 处理输入流提前结束
  const ask = (input: string, signal: AbortSignal) => runTurn(session, input, { // 历史和工具在输入循环外创建
    cfg, registry, signal, requiredTool, instructions: extensions.instructions, // 复用当前会话环境
    onReasoning: text => process.stderr.write(text), // 服务附加输出只走标准错误
    write: text => process.stdout.write(text), log: console.error, // 正文和调试信息分开输出
  }); // 一次用户输入只启动一个轮次
  await repl(rl, ask, question); // 终端负责中断与退出
} // 主程序结束

main().catch(error => { // 统一处理启动和请求异常
  console.error(error.name === 'AbortError' ? '已取消' : error.message); // 给出简短原因
  process.exitCode = 1; // 通知调用者执行失败
}); // 结束异常处理
