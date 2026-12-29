import { compactHistory } from './compact.ts'; // 长会话在新一轮前压缩
import { reply, type Config } from './llm.ts'; // 接收正文和工具请求
import type { Registry } from './registry.ts'; // 调用者控制可用工具集合
import { appendEvent, readMessages, type Session } from './session.ts'; // 同步读写事件日志

export type Options = { // 单次任务的模型与运行环境
  cfg: Config, registry: Registry, signal: AbortSignal, // 必需的连接、工具与取消信号
  system?: string, instructions?: string, // 角色提示和外部服务说明
  requiredTool?: string, // 仅首轮要求模型请求指定工具
  onReasoning?: (text: string) => void, // 仅交互入口显示服务返回的附加字段
  write: (text: string) => void, log?: (text: string) => void, // 正文和调试输出分离
}; // 轮次配置结束

export async function runTurn(session: Session, input: string, options: Options) { // 以一次用户输入为回滚单位
  options.signal.throwIfAborted(); // 已取消的输入不进入日志
  const { requiredTool, registry } = options; // 先核对当前智能体的工具范围
  if (requiredTool !== undefined && !registry.tools.some(tool => tool.function.name === requiredTool)) { // 同时拒绝未知名称和非法类型
    throw new Error('指定工具未注册'); // 避免产生无效请求与会话记录
  } // 入口检查结束
  await compactHistory(session, options.cfg, options.signal); // 压缩只影响已结束的轮次
  options.signal.throwIfAborted(); // 等待摘要期间可能取消
  appendEvent(session, { type: 'user_message', content: input }); // 持久化本轮起点
  try { // 无论中断还是失败都要回滚
    return await runAgentLoop(session, options); // 开始多轮工具循环
  } catch (error) { // 记录未完成状态
    appendEvent(session, { type: 'turn_cancelled' }); // 重放时忽略本轮
    throw error; // 交由调用端报告
  } // 本轮事务结束
} // 一轮用户对话结束

async function runAgentLoop(session: Session, options: Options, maxRounds = 5) { // 文档默认五次请求
  const { registry, cfg, signal, write, log, instructions, system = 'You are a helpful assistant.' } = options; // 复用本轮配置
  let requiredTool = options.requiredTool; // 首次有效决策前保留指定工具
  let retried = false; // 每个问题最多重试一次连接中断
  for (let round = 1; round <= maxRounds; round++) { // 同一问题允许多轮工具调用
    signal.throwIfAborted(); // 取消后不继续请求
    log?.(`[round ${round}/${maxRounds}]`); // 记录本轮进度
    const messages = readMessages(session); // 每次请求前重建消息
    messages.unshift({ role: 'system', content: [system, instructions].filter(Boolean).join('\n') }); // 系统提示不写入会话
    let emitted = false; // 已对外显示的文字不可撤回
    let answer; // 只有完整响应才写入日志
    try { // 仅保护模型请求，绝不重新执行上一轮工具
      answer = await reply({ messages, tools: registry.tools, signal, requiredTool }, cfg, text => { // 获取下一步决策
        emitted = true; // 禁止重试造成重复输出
        write(text); // 正常转发正文
      }, options.onReasoning); // 模型响应完整
    } catch (error) { // 网络层可能在响应头之前或读取正文时断开
      signal.throwIfAborted(); // 中断和超时不重试
      const cause = error instanceof TypeError ? error.cause as NodeJS.ErrnoException | undefined : undefined; // 读取网络错误码
      if (cause?.code !== 'UND_ERR_SOCKET' && cause?.code !== 'ECONNRESET') throw error; // 不重试协议、鉴权或业务错误
      if (retried || emitted || round === maxRounds) throw new Error('模型连接中断，本轮已取消', { cause: error }); // 不超出请求预算
      retried = true; // 本轮仍计入五次上限
      log?.('[retry] 模型连接中断，重试当前请求'); // 告知终端用户
      continue; // 使用相同会话及工具选择重建请求
    } // 重试处理结束
    requiredTool = undefined; // 工具结果回填后恢复自动选择
    signal.throwIfAborted(); // 取消后不执行工具
    if (!answer.tool_calls?.length && !answer.content?.trim()) throw new Error('模型没有返回正文或工具调用'); // 不记录空答案
    appendEvent(session, { type: 'assistant_message', content: answer.content, toolCalls: answer.tool_calls ?? [] }); // 必须先保存工具调用声明
    if (!answer.tool_calls?.length) return answer.content ?? ''; // 没有工具时直接结束
    if (round === maxRounds) break; // 无法再次请求时不执行额外操作
    const results = await Promise.all(answer.tool_calls.map(async call => ({ // 同轮工具并发执行
      call, output: await registry.execute(call, signal), // 保存原始编号和输出
    }))); // 所有调用结束后按原序处理
    for (const { call, output } of results) { // 完成先后不影响编号配对
      log?.(`[tool] ${call.function.name} → ${output}`); // 输出观察信息
      appendEvent(session, { type: 'tool_result', toolCallId: call.id, name: call.function.name, output }); // 回填模型需要的消息
    } // 带上所有结果再次请求
  } // 防止模型反复请求工具
  throw new Error('已达到模型请求轮次上限'); // 让调用者知道本轮未完成
} // 智能体循环结束
