import { reply, type Config, type Message } from './llm.ts'; // 接收正文和工具请求
import { executeTool, tools } from './tools.ts'; // 本地工具实现

type Options = { cfg: Config, signal: AbortSignal, write: (text: string) => void, log?: (text: string) => void }; // 分开正文输出与调试信息

export async function runTurn(history: Message[], input: string, options: Options) { // 一次用户输入对应一个事务
  const messages: Message[] = [...history, { role: 'user', content: input }]; // 本轮暂存，失败时不污染历史
  const result = await runAgentLoop(messages, options); // 独立执行工具循环
  history.push(...messages.slice(history.length)); // 成功时提交所有新增消息
  return result; // 只返回最后的正文
} // 一轮用户对话结束

export async function runAgentLoop(messages: Message[], { cfg, signal, write, log }: Options, maxRounds = 5) { // 控制最大调用次数
  const wireTools = tools.map(({ run, ...definition }) => ({ type: 'function', function: definition })); // 隐藏本地执行代码
  for (let round = 1; round <= maxRounds; round++) { // 文档示例限定五次模型请求
    signal.throwIfAborted(); // 取消后不继续请求
    log?.(`[round ${round}/${maxRounds}]`); // 记录本轮进度
    const answer = await reply({ messages, tools: wireTools, signal }, cfg, write); // 获取下一步决策
    signal.throwIfAborted(); // 取消后不执行工具
    messages.push(answer); // 必须先保存工具调用声明
    if (!answer.tool_calls?.length) return answer.content ?? ''; // 没有工具时直接结束
    if (round === maxRounds) break; // 无法再次请求时不执行额外操作
    const results = await Promise.all(answer.tool_calls.map(async call => ({ // 同轮工具并发执行
      call, output: await executeTool(call, signal), // 保存原始编号和输出
    }))); // 所有调用结束后按原序处理
    for (const { call, output } of results) { // 完成先后不影响编号配对
      log?.(`[tool] ${call.function.name} → ${output}`); // 输出观察信息
      messages.push({ role: 'tool', tool_call_id: call.id, content: output }); // 回填模型需要的消息
    } // 带上所有结果再次请求
  } // 防止模型反复请求工具
  throw new Error('已达到模型请求轮次上限'); // 让调用者知道本轮未完成
} // 智能体循环结束
