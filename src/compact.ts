import { chat, type Message, type Config } from './llm.ts'; // 单次非流式请求生成摘要
import { appendEvent, readMessages, type Session } from './session.ts'; // 压缩也使用追加式事件

const CJK = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g; // 文档中的中日韩字符范围
export function estimateTokens(text: string) { // 粗估请求前的历史开销
  const cjk = text.match(CJK)?.length ?? 0; // 每个中文字符按一个计
  return cjk + Math.ceil((text.length - cjk) / 4); // 其余每四个字符按一个计
} // 估算完成

export async function compactHistory(session: Session, cfg: Config, signal: AbortSignal) { // 只处理已完成的历史轮次
  const threshold = Number(process.env.COMPACT_THRESHOLD ?? 12000); // 超过该值触发压缩
  const keep = Number(process.env.COMPACT_KEEP ?? 4000); // 最近历史的保留预算
  if (!(threshold > keep && keep >= 0)) throw new Error('压缩阈值应大于非负的保留预算'); // 拒绝无效配置
  const messages = readMessages(session); // 会话中不含系统提示
  const costs = messages.map(message => estimateTokens(JSON.stringify(message))); // 计入工具名、参数和结果
  if (costs.reduce((sum, cost) => sum + cost, 0) <= threshold) return; // 短对话不发额外请求
  let cut = messages.length; // 从末尾向前找保留区间
  let used = 0; // 已保留消息的开销
  for (let i = messages.length - 1; i >= 0; i--) { // 从最新一轮开始计算
    used += costs[i]; // 按完整消息累加
    if (used > keep && cut < messages.length) break; // 已保留一轮后不能再引入超预算的旧轮
    if (messages[i].role === 'user') cut = i; // 只在用户输入处切分，保留工具配对
  } // 至少保留最近的完整问答
  if (cut < 2) return; // 没有完整旧轮次时不重复压缩单条摘要
  const instruction: Message = { role: 'user', content: '请只总结前面的对话，保留目标、约束、关键事实和未完成事项。不要调用任何工具。' }; // 生成交接摘要
  const result = await chat({ messages: [...messages.slice(0, cut), instruction], signal }, cfg); // 不提供工具声明
  signal.throwIfAborted(); // 中断不能覆盖原始历史
  const content = result.content?.trim(); // 忽略空白摘要
  if (!content || result.tool_calls?.length) return; // 非法摘要保留原文
  if (estimateTokens(content) >= costs.slice(0, cut).reduce((sum, cost) => sum + cost, 0)) return; // 避免越压越长
  appendEvent(session, { type: 'compacted', shadowedMessages: cut, content: '历史摘要\n' + content }); // 重放时替换旧区间
} // 压缩结束
