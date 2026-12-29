import { chat, streamChat, type Config, type Message } from './llm.ts'; // 共用模型请求层

export async function runTurn(history: Message[], input: string, cfg: Config, signal: AbortSignal, write: (text: string) => void) { // 执行一轮对话
  const user: Message = { role: 'user', content: input }; // 构造本轮输入
  const req = { messages: [...history, user], signal }; // 请求成功前不修改历史
  let reply = ''; // 汇总本轮完整回复
  if (process.env.STREAM === '0') { // 一次性请求模式
    reply = await chat(req, cfg); // 获取完整文本
    write(reply); // 一次输出
  } else { // 流式请求模式
    for await (const chunk of streamChat(req, cfg)) { // 按顺序拼接正文
      const text = chunk.choices[0]?.delta.content ?? ''; // 跳过非正文分片
      reply += text; // 保存可供下轮使用的回复
      if (text) write(text); // 即时显示新增内容
    } // 收到完整回复
  } // 统一提交两种模式的结果
  signal.throwIfAborted(); // 取消时丢弃未提交的消息
  history.push(user, { role: 'assistant', content: reply }); // 成对保存问答
} // 对话轮次结束
