import { createInterface } from 'node:readline/promises'; // 按行读取用户输入
import { openSession } from './session.ts'; // 新建或恢复会话
import { connectMcp, type Extensions } from './mcp.ts'; // 按本地配置启动扩展
import { config, type Config } from './llm.ts'; // 引入接口配置与类型
import { createAgentRegistry } from './subagent.ts'; // 建立含委派能力的工具表
import { serialApproval } from './registry.ts'; // 在执行前串行询问用户
import { serveStdio } from './stdio.ts'; // 切换到结构化通信模式
import { runTurn } from './turn.ts'; // 每次提交完整的一轮对话

async function main() { // 支持单次提问和持续会话
  const cfg = config(); // 复用同一服务配置
  const extensions = await connectMcp(); // 没有配置时不启动子进程
  try { // 两种入口共用连接生命周期
    if (process.argv[2] === '--stdio') await serveStdio({ input: process.stdin, output: process.stdout, cfg, extensions }); // 结构化通信
    else await interactive(cfg, extensions); // 普通终端会话
  } finally { await extensions.close(); } // 正常退出和异常退出都关闭客户端
} // 应用入口结束

async function interactive(cfg: Config, extensions: Extensions) { // 启动终端交互
  const args = process.argv.slice(2); // 只识别开头的工具选项，保留问题原文
  const specified = args[0] === '--tool'; // 仅为单次提问指定工具
  const requiredTool = specified ? args[1] : undefined; // 普通聊天仍由模型选择
  const question = args.slice(specified ? 2 : 0).join(' ').trim(); // 剩余参数组成问题
  if (specified && (!requiredTool || !question || question === '/exit')) throw new Error('用法：npm start -- --tool 工具名 "问题"'); // 不把工具选择带入下一轮
  const session = openSession(process.env.SESSION_ID); // 通过环境变量指定历史会话
  console.error('[session]', session.id); // 保留供下次恢复
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '你 > ' }); // 建立终端输入通道
  const closed = new AbortController(); // 终端关闭时不再等待用户输入
  rl.once('close', () => closed.abort()); // 处理输入流提前结束
  const approve = serialApproval(async (call, signal) => { // 所有工具默认都需同意
    if (!process.stdin.isTTY || closed.signal.aborted) return false; // 非交互输入不能替用户批准
    const prompt = `允许执行 ${call.function.name}(${call.function.arguments})？[y/N] `; // 展示工具与完整参数
    const answer = await rl.question(prompt, { signal: AbortSignal.any([signal, closed.signal]) }); // 等待决定或取消
    return /^y(es)?$/i.test(answer.trim()); // 默认拒绝
  }); // 审批通道就绪
  const registry = createAgentRegistry(cfg, approve, extensions); // 启动时校验插件和工具
  let turn: AbortController | undefined; // 空闲时没有正在执行的请求
  let quitArmed = false; // 空闲状态连续两次中断才退出
  const onSigint = () => { // 同时支持终端按键和进程信号
    if (turn) return turn.abort(); // 只取消当前一轮
    if (quitArmed) return rl.close(); // 二次确认后退出
    quitArmed = true; // 等待第二次中断
    console.log('\n再按一次 Ctrl-C 退出，或输入 /exit'); // 提示退出方式
    rl.prompt(); // 允许继续提问
  }; // 中断处理结束
  rl.on('SIGINT', onSigint); // 交互终端通过行读取器分发中断
  process.on('SIGINT', onSigint); // 非交互进程通过系统信号中断
  try { // 确保关闭输入通道
    if (!question) rl.prompt(); // 交互模式显示提示符
    for await (const line of question ? [question] : rl) { // 顺序处理问题
      quitArmed = false; // 新输入取消退出意图
      const input = line.trim(); // 忽略首尾空白
      if (input === '/exit') break; // 主动退出会话
      if (!input) { rl.prompt(); continue; } // 空行不发给模型
      turn = new AbortController(); // 每个问题可独立取消
      try { // 失败时保留已有历史
        await runTurn(session, input, { // 主循环与终端输入解耦
          registry, cfg, requiredTool, signal: turn.signal, instructions: extensions.instructions, // 携带当前模型和工具环境
          onReasoning: text => process.stderr.write(text), // 服务附加输出只走标准错误
          write: text => process.stdout.write(text), log: console.error, // 正文和调试信息分开输出
        }); // 等待本轮完成
        console.log(); // 答案结束换行
      } catch (error) { // 区分单次退出与交互重试
        if (question) throw error; // 单次失败返回非零状态
        console.error(turn.signal.aborted ? '\n已取消' : String(error)); // 说明失败原因
      } finally { // 清理当前请求
        turn = undefined; // 切回空闲状态
      } // 本轮处理完成
      if (!question) rl.prompt(); // 等待下一个问题
    } // 用户结束输入
  } finally { // 释放资源
    process.off('SIGINT', onSigint); // 移除进程监听
    rl.close(); // 关闭终端读取器
  } // 退出对话
} // 主程序结束

main().catch(error => { // 统一处理启动和请求异常
  console.error(error.name === 'AbortError' ? '已取消' : error.message); // 给出简短原因
  process.exitCode = 1; // 通知调用者执行失败
}); // 结束异常处理
