import { reply, type Config, type Message, type Definition, type Usage } from './llm.ts'; // 复用普通与流式请求

export type Sink = { // 宿主选择接收哪些输出
  write: (text: string) => void; // 显示正文
  log?: (text: string) => void; // 调试日志
  onReasoning?: (text: string) => void; // 服务返回的附加输出
  onUsage?: (usage: Usage) => void; // 流式用量尾片
}; // 输出通道结束

export type ChatOptions = Sink & { // 一次用户提问期间不变的模型配置
  cfg: Config; // 接口地址、凭据和模型名
  requiredTool?: string; // 首次有效响应需要选择的工具
}; // 对话选项结束

function isDisconnect(error: unknown) { // 只识别真实连接重置
  if (!(error instanceof TypeError)) return false; // 不重试业务或协议错误
  const cause = error.cause as NodeJS.ErrnoException | undefined; // 读取底层网络错误
  return cause?.code === 'UND_ERR_SOCKET' || cause?.code === 'ECONNRESET'; // 限定允许重试的错误码
} // 网络错误分类完成

export function createChat(options: ChatOptions) { // 每个用户问题独立记录一次重试机会
  let requiredTool = options.requiredTool; // 断线时保留首轮约束
  let retried = false; // 重试仍计入主循环上限
  return async function chat(messages: Message[], signal: AbortSignal, tools: { type: string, function: Definition }[]) { // 一次模型请求
    let emitted = false; // 已显示的正文不可撤回
    const onText = (text: string) => { // 跟踪本次请求的输出
      emitted = true; // 防止重复输出
      options.write(text); // 正常转发正文
    }; // 正文通道就绪
    try { // 只处理模型请求，绝不重放工具执行
      const req = { messages, tools, signal, requiredTool }; // 构造本轮请求
      const answer = await reply(req, options.cfg, onText, options.onReasoning, options.onUsage); // 接收完整回复
      signal.throwIfAborted(); // 取消后不执行工具
      const { content: text, tool_calls: toolCalls = [] } = answer; // 转成原文循环使用的字段
      if (!toolCalls.length && !text?.trim()) throw new Error('模型没有返回正文或工具调用'); // 不记录空答案
      requiredTool = undefined; // 收到有效回复后恢复自动选择
      return { text, toolCalls }; // 调用者只关心正文和工具请求
    } catch (error) { // 检查是否可以安全重发本次请求
      signal.throwIfAborted(); // 用户取消或上层超时不重试
      if (!isDisconnect(error)) throw error; // 其他异常交给会话层
      if (retried || emitted) throw new Error('模型连接中断，本轮已取消', { cause: error }); // 避免重复计费和重复输出
      retried = true; // 只允许一次重试
      return null; // 本次无回复，由主循环消耗一次请求预算
    } // 异常处理完成
  }; // 返回绑定配置的对话函数
} // 每次提问重新创建
