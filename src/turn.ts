import { compactHistory } from './compact.ts'; // 长会话在新一轮前压缩
import { createChat, type Sink } from './chat.ts'; // 模型层负责请求和断线处理
import type { Config } from './llm.ts'; // 同一个模型接口可服务多个智能体
import type { Registry } from './registry.ts'; // 调用者控制可用工具集合
import { appendEvent, readMessages, type Session } from './session.ts'; // 同步读写事件日志

type AgentOptions = { // 每个智能体独立选择工具和调用上限
  cfg: Config; // 模型连接信息
  registry: Registry; // 当前智能体可用的工具
  signal: AbortSignal; // 传播用户取消
  requiredTool?: string; // 可要求首轮使用指定工具
  maxRounds?: number; // 可按智能体限制请求次数
}; // 智能体配置结束

export type Options = AgentOptions & Sink & { // 用户轮次支持自定义提示
  system?: string; // 主智能体的角色
  instructions?: string; // 外部工具使用说明
}; // 用户轮次配置结束

type LoopOptions = AgentOptions & { // 主子智能体共用的循环入口
  session: Session; // 当前会话
  input: string; // 本次任务
  systemPrompt: string; // 已合并工具说明的完整系统提示
  sink: Sink; // 各自的输出通道
}; // 循环配置结束

export async function runTurn(session: Session, input: string, options: Options) { // 为连续对话准备历史和提示
  const { system = 'You are a helpful assistant.', instructions, ...agent } = options; // 用户提示可由宿主覆盖
  const { cfg, registry, signal, requiredTool, maxRounds, ...sink } = agent; // 分离输出通道
  signal.throwIfAborted(); // 已取消的输入不进入日志
  if (requiredTool !== undefined && !registry.tools.some(tool => tool.function.name === requiredTool)) { // 先核对工具名称
    throw new Error('指定工具未注册'); // 避免产生无效请求与会话记录
  } // 入口检查结束
  await compactHistory(session, cfg, signal); // 只压缩已结束的对话
  const systemPrompt = [system, instructions].filter(Boolean).join('\n'); // 服务说明附加到系统提示
  return runAgentLoop({ session, input, systemPrompt, cfg, registry, signal, requiredTool, maxRounds, sink }); // 主任务和子任务运行同一个循环
} // 轮次准备结束

export async function runAgentLoop(options: LoopOptions) { // 每次任务独立处理失败和回滚
  const { session, input, systemPrompt, sink } = options; // 当前任务的上下文和输出
  const { cfg, registry, signal, requiredTool, maxRounds = 5 } = options; // 原文默认最多请求五次
  signal.throwIfAborted(); // 等待摘要或委派期间可能取消
  const { log } = sink; // 子任务可以静默运行
  const chat = createChat({ cfg, requiredTool, ...sink }); // 断线重试和输出通道在循环外绑定
  const wireTools = registry.tools; // 传给模型的工具清单
  appendEvent(session, { type: 'user_message', content: input }); // 持久化本轮起点
  try { // 无论中断还是失败都要回滚
    for (let round = 1; round <= maxRounds; round++) { // 第 5 章的主循环
      signal.throwIfAborted(); // 取消后不再请求
      log?.(`[round ${round}/${maxRounds}]`); // 轮次日志便于观察工具调用
      const messages = readMessages(session); // 第 6 章以会话文件为准
      messages.unshift({ role: 'system', content: systemPrompt }); // 系统提示始终放在首位
      const answer = await chat(messages, signal, wireTools); // 模型决定下一步
      if (!answer) { // 断线时不追加不完整消息
        if (round === maxRounds) throw new Error('模型连接中断，已达到请求上限'); // 不越过预算
        log?.('[retry] 模型连接中断，重试当前请求'); // 只重发上次模型请求
        continue; // 沿用原始会话
      } // 收到完整决策
      const { text, toolCalls } = answer; // 一条回复可包含多个调用
      appendEvent(session, { type: 'assistant_message', content: text, toolCalls }); // 先登记调用
      if (!toolCalls.length) return text ?? ''; // 没有调用时直接交付答案
      if (round === maxRounds) break; // 最后一次没有机会回填结果

      const results = await Promise.all( // 同一轮的工具并行执行
        toolCalls.map(async call => ({ call, output: await registry.execute(call, signal) })), // 结果保留调用编号
      ); // 等待全部工具结束
      for (const { call, output } of results) { // 按原始请求顺序回填
        log?.(`[tool] ${call.function.name}(${call.function.arguments}) → ${output}`); // 保留原文的工具日志格式
        appendEvent(session, { type: 'tool_result', toolCallId: call.id, name: call.function.name, output }); // 结果与调用配对
      } // 下一次请求带上全部结果
    } // 超过最大轮数仍未得到最终答案
    appendEvent(session, { type: 'max_rounds_reached' }); // 单独记录超限原因
    throw new Error('已达到模型请求轮次上限'); // 由会话层回滚未完成问答
  } catch (error) { // 记录未完成状态
    appendEvent(session, { type: 'turn_cancelled' }); // 重放时忽略本轮
    throw error; // 交由调用端报告
  } // 本轮事务结束
} // 智能体循环结束
