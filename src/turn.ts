import { reply, type Config, type Message } from './llm.ts'; // 接收正文和工具请求
import { executeTool, tools } from './tools.ts'; // 本地工具实现

export async function runTurn(history: Message[], input: string, cfg: Config, signal: AbortSignal, write: (text: string) => void) { // 一轮可多次请求模型
  const messages: Message[] = [...history, { role: 'user', content: input }]; // 本轮暂存，失败时不污染历史
  const wireTools = tools.map(({ run, ...definition }) => ({ type: 'function', function: definition })); // 隐藏本地执行代码
  for (let round = 1; round <= 5; round++) { // 文档示例限定五次模型请求
    signal.throwIfAborted(); // 取消后不继续请求
    const answer = await reply({ messages, tools: wireTools, signal }, cfg, write); // 获取下一步决策
    signal.throwIfAborted(); // 取消后不执行工具
    messages.push(answer); // 必须先保存工具调用声明
    if (!answer.tool_calls?.length) { // 模型已经给出最终答案
      history.push(...messages.slice(history.length)); // 提交完整一轮
      return answer.content; // 将最终正文交给调用者
    } // 本次还需要工具
    for (const call of answer.tool_calls) { // 逐个执行并配对
      const content = await executeTool(call, signal); // 获取工具结果
      messages.push({ role: 'tool', tool_call_id: call.id, content }); // 按原编号回填
    } // 带上所有结果再次请求
  } // 防止模型反复请求工具
  throw new Error('已达到模型请求轮次上限'); // 让调用者知道本轮未完成
} // 一轮用户对话结束
