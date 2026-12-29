import { chat, config, streamChat, type Message } from './llm.ts'; // 复用两种请求方式

async function main() { // 从命令行发起单次对话
  const cfg = config(); // 读取模型配置
  const ac = new AbortController(); // 本次请求独立控制
  process.once('SIGINT', () => ac.abort()); // 首次中断请求，再次退出进程
  const input = process.argv.slice(2).join(' '); // 合并命令行问题
  if (!input) throw new Error('请在 npm start -- 后输入问题'); // 防止误发空消息
  const messages: Message[] = [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: input }]; // 设置系统角色和问题
  const req = { messages, signal: ac.signal }; // 中断信号传到网络层
  if (process.env.STREAM === '0') return console.log(await chat(req, cfg)); // 可切换为一次性响应
  for await (const chunk of streamChat(req, cfg)) { // 边接收边显示
    const text = chunk.choices[0]?.delta.content; // 用量分片没有候选答案
    if (text) process.stdout.write(text); // 只输出回答正文
  } // 流结束后统一换行
  console.log(); // 保持终端提示符独占一行
} // 单次对话结束

main().catch(error => { // 统一处理启动和请求异常
  console.error(error.name === 'AbortError' ? '已取消' : error.message); // 给出简短原因
  process.exitCode = 1; // 通知调用者执行失败
}); // 结束异常处理
