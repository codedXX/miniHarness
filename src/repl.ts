import type { Interface } from 'node:readline/promises'; // 复用终端的逐行输入和审批通道

const USER_PREFIX = '你 > '; // 提示用户提问
const ASSISTANT_PREFIX = '助手 > '; // 标识流式回复
type Ask = (input: string, signal: AbortSignal) => Promise<unknown>; // 具体对话和历史由调用者维护

export async function repl(rl: Interface, ask: Ask, question = '', output: NodeJS.WritableStream = process.stdout) { // 单次与多轮共用取消逻辑
  let turn: AbortController | null = null; // 空闲时没有进行中的请求
  let quitArmed = false; // 空闲状态连续两次中断才退出

  const onSigint = (): void => { // 第 3.2 节的会话控制
    if (turn !== null) { // 正在生成或审批时只取消本轮
      turn.abort(); // 信号会传到模型和工具
      return; // 保留会话
    } // 空闲时处理退出
    if (quitArmed) { // 第二次中断已确认退出
      rl.close(); // 让输入循环正常结束
      return; // 不再显示提示符
    } // 首次中断只提示
    quitArmed = true; // 等待确认
    output.write('\n再按一次 Ctrl-C 退出，或输入 /exit\n'); // 显示退出方式
    output.write(USER_PREFIX); // 也可以继续提问
  }; // 中断处理结束

  rl.on('SIGINT', onSigint); // 交互终端传来的按键
  process.on('SIGINT', onSigint); // 进程收到的系统信号
  try { // 确保异常退出时释放输入通道
    if (!question) output.write(USER_PREFIX); // 单次命令不输出提示符
    for await (const line of question ? [question] : rl) { // 逐个接收问题
      const input = line.trim(); // 忽略首尾空白
      quitArmed = false; // 新输入取消退出意图
      if (input === '/exit') break; // 主动结束会话
      if (input === '') { // 空行不发送给模型
        output.write(USER_PREFIX); // 再次提示输入
        continue; // 不创建新轮次
      } // 开始一次完整问答
      turn = new AbortController(); // 每轮使用独立信号
      try { // 单轮失败允许继续对话
        if (!question) output.write(ASSISTANT_PREFIX); // 标明接下来的回答
        await ask(input, turn.signal); // 回调持有循环外的会话
        output.write('\n'); // 完整回答结束再换行
      } catch (error) { // 单次模式需要向外报告失败状态
        if (question) throw error; // 交给入口统一处理
        output.write(turn.signal.aborted ? '\n已取消\n' : String(error) + '\n'); // 保留之前的完整历史
      } finally { // 无论成功或失败都回到空闲状态
        turn = null; // 下一次中断不再针对上轮
      } // 本轮完成
      if (!question) output.write(USER_PREFIX); // 等待下一轮输入
    } // 用户结束输入
  } finally { // 释放本次会话监听器
    rl.off('SIGINT', onSigint); // 移除终端事件监听
    process.off('SIGINT', onSigint); // 移除进程级监听
    rl.close(); // 关闭读取器
  } // 终端资源已释放
} // 会话控制结束
