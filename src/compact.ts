import { chat, type Message, type Config } from './llm.ts'; // 单次非流式请求生成摘要
import { appendEvent, readMessages, type Session } from './session.ts'; // 压缩也使用追加式事件

const CJK = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g; // 文档中的中日韩字符范围
export function estimateTokens(text: string) { // 粗估请求前的历史开销
  const cjk = text.match(CJK)?.length ?? 0; // 每个中文字符按一个计
  return cjk + Math.ceil((text.length - cjk) / 4); // 其余每四个字符按一个计
} // 估算完成

const COMPACTION_INSTRUCTION = '请只总结前面的对话，保留目标、约束、关键事实和未完成事项。不要调用任何工具。'; // 交给下一轮模型的摘要要求

function messageTokens(message: Message) { // 用相同规则衡量每条消息
  return estimateTokens(JSON.stringify(message)); // 同时计入工具声明和结果内容
} // 消息开销估算完成

export function findCompactionCut(messages: readonly Message[], keep: number): number { // 不包含单独注入的系统提示
  const latest = messages.findLastIndex(message => message.role === 'user'); // 最新问题保留完整问答
  if (latest <= 0) return 0; // 尚无可以压缩的旧历史
  let cut = messages.length; // 从最后一条开始向前累加
  let used = 0; // 已保留的估算用量
  while (cut > 0) { // 每次尝试多留一条消息
    used += messageTokens(messages[cut - 1]); // 下一条也计入保留预算
    if (used > keep) break; // 超出预算时停止
    cut--; // 此条仍在预算内
  } // 预算切分结束
  cut = Math.min(cut, latest); // 即使超预算也不拆开最近一次问答
  while (cut > 0 && messages[cut].role === 'tool') cut--; // 切进并行结果时前移至对应的调用声明
  if (cut > 0 && messages[cut].role === 'assistant' && !messages[cut].tool_calls?.length) { // 避免只留下旧问题的答案
    cut++; // 把孤立的旧答案一并送去总结
  } // 保证摘要之后从完整的消息组开始
  return cut; // 此位置之前的消息才需要总结
} // 压缩区间计算结束

async function summarize(messages: Message[], cfg: Config, signal: AbortSignal) { // 只向模型提交旧历史和总结指令
  const instruction: Message = { role: 'user', content: COMPACTION_INSTRUCTION }; // 原文使用额外用户消息
  const result = await chat({ messages: [...messages, instruction], signal }, cfg); // 单次非流式请求，不提供工具
  signal.throwIfAborted(); // 取消时不写入摘要
  if (result.tool_calls?.length) return ''; // 意外工具请求不能作为交接内容
  return result.content?.trim() ?? ''; // 忽略无效空白
} // 摘要请求结束

export async function compactHistory(session: Session, cfg: Config, signal: AbortSignal) { // 在新一轮开始之前检查历史
  const threshold = Number(process.env.COMPACT_THRESHOLD ?? 12000); // 触发阈值
  const keep = Number(process.env.COMPACT_KEEP ?? 4000); // 原文保留预算
  if (!(threshold > keep && keep >= 0)) throw new Error('压缩阈值应大于非负的保留预算'); // 防止无效配置
  const messages = readMessages(session); // 系统提示单独添加
  const costs = messages.map(messageTokens); // 计算原始开销
  if (costs.reduce((sum, cost) => sum + cost, 0) <= threshold) return; // 短对话无需额外请求
  const cut = findCompactionCut(messages, keep); // 先保护工具调用配对
  if (cut < 2) return; // 避免反复总结单独一条摘要
  const summary = await summarize(messages.slice(0, cut), cfg, signal); // 最近历史无需发给摘要模型
  if (!summary) return; // 保留原始记录
  const content = '历史摘要\n' + summary; // 显式标识交接内容
  const previous = costs.slice(0, cut).reduce((sum, cost) => sum + cost, 0); // 比较实际替换区间
  if (messageTokens({ role: 'user', content }) >= previous) return; // 避免压缩反而增大上下文
  appendEvent(session, { type: 'compacted', shadowedMessages: cut, content }); // 按原文重放代码直接使用事件内容
} // 压缩完成
