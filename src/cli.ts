import { createInterface } from 'node:readline'; // 按行读取用户输入
import { openSession } from './session.ts'; // 新建或恢复会话
import { config } from './llm.ts'; // 引入接口配置和消息类型
import { runTurn } from './turn.ts'; // 每次提交完整的一轮对话

async function main() { // 支持单次提问和持续会话
  const cfg = config(); // 复用同一服务配置
  const session = openSession(process.env.SESSION_ID); // 通过环境变量指定历史会话
  console.error('[session]', session.id); // 保留供下次恢复
  const question = process.argv.slice(2).join(' ').trim(); // 有参数时只回答一次
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '你 > ' }); // 建立终端输入通道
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
        await runTurn(session, input, { cfg, signal: turn.signal, write: text => process.stdout.write(text), log: console.error }); // 输出当前回答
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
