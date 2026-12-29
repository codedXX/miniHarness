import { randomUUID } from 'node:crypto'; // 为新会话生成独立编号
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'; // 同步追加本地小型日志
import { join } from 'node:path'; // 拼接会话文件地址
import type { Call, Message } from './llm.ts'; // 重建模型需要的消息

export type Session = { id: string, file: string }; // 会话仅保存文件位置
type Event = // 每行只记录一次变化
  | { type: 'user_message', content: string } // 用户输入
  | { type: 'assistant_message', content: string | null, toolCalls: Call[] } // 助手回复和工具请求
  | { type: 'tool_result', toolCallId: string, name: string, output: string } // 同一调用对应一条结果
  | { type: 'compacted', shadowedMessages: number, content: string } // 摘要替代已完成的旧消息
  | { type: 'turn_cancelled' }; // 回退本轮事件

export function appendEvent(session: Session, event: Event) { // 原始记录只追加
  appendFileSync(session.file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n'); // 每行独立带时间戳
} // 事件持久化完成

function readLog(file: string, recover: boolean) { // 启动时检查意外退出留下的最后一行
  const bytes = readFileSync(file); // 用原始字节定位末行，避免中文被截断时位置偏移
  const start = bytes.lastIndexOf(10) + 1; // 最近一个换行之后才可能存在未写完的事件
  if (!recover || start === bytes.length) return bytes.toString(); // 正常读取不修改文件
  try { JSON.parse(bytes.subarray(start).toString()); } catch { // 仅处理未换行且无效的末行
    writeFileSync(file + '.partial-' + randomUUID(), bytes.subarray(start), { mode: 0o600 }); // 先独立保存原始残片
    truncateSync(file, start); // 保留所有完整行
    return bytes.subarray(0, start).toString(); // 从可解析的日志继续恢复
  } // 合法末行只缺分隔符
  appendFileSync(file, '\n'); // 防止下一个事件粘到上一行
  return bytes.toString(); // 本次读取仍可直接解析末行
} // 日志读取完成

function replay(session: Session, recover = false) { // 重放日志并追踪未完成的轮次
  const out: Message[] = []; // 不包含系统提示
  const pending = new Set<string>(); // 跟踪还未配对的工具编号
  let turnStart = 0; // 当前提问之前的消息数
  let active = false; // 是否还在等待最终回答
  let broken = false; // 标记不成对的结果
  for (const line of readLog(session.file, recover).split('\n')) { // 严格按写入顺序回放
    if (!line.trim()) continue; // 忽略文件末尾空行
    const event: Event = JSON.parse(line); // 还原事件结构
    if (event.type === 'turn_cancelled') { // 清除当前未完成轮次
      out.length = turnStart; // 恢复上一轮的结束位置
      pending.clear(); // 清空未配对记录
      active = broken = false; // 下一轮可以继续
    } else if (broken) continue; // 损坏之后只接受取消事件
    else if (event.type === 'compacted') { // 摘要事件只在轮次之间产生
      out.splice(0, event.shadowedMessages, { role: 'user', content: event.content }); // 保留最近的完整问答
    } else if (event.type === 'user_message') { // 新问题开始
      if (active) { broken = true; continue; } // 禁止覆盖上一轮缺失的结果
      turnStart = out.length; // 保存回滚位置
      active = true; // 等待模型完成
      out.push({ role: 'user', content: event.content }); // 重建用户输入
    } else if (event.type === 'assistant_message') { // 模型返回正文或调用
      if (!active || pending.size) { broken = true; continue; } // 先前调用应已完成
      for (const call of event.toolCalls) if (call?.id) pending.add(call.id); // 按编号登记调用
      if (pending.size !== event.toolCalls.length) broken = true; // 拦截缺失与重复编号
      active = pending.size > 0; // 无工具时完成本轮
      out.push({ role: 'assistant', content: event.content, ...(active && { tool_calls: event.toolCalls }) }); // 恢复完整助手消息
    } else if (event.type === 'tool_result') { // 工具执行完毕
      if (!pending.delete(event.toolCallId)) { broken = true; continue; } // 拦截未知和重复结果
      out.push({ role: 'tool', tool_call_id: event.toolCallId, content: event.output }); // 与原调用配对
    } // 完成事件处理
  } // 日志重放结束
  return { messages: out, active, broken, pending }; // 恢复和请求采用不同校验时机
} // 事件转换结束

export function readMessages(session: Session) { // 请求前重新读取历史
  const { messages, pending, broken } = replay(session); // 文件是唯一数据源
  if (broken || pending.size) throw new Error('工具调用与结果不匹配'); // 禁止发送不完整消息
  return messages; // 允许末尾是本轮用户输入或工具结果
} // 消息读取结束

export function openSession(id: string = randomUUID(), dir = '.sessions'): Session { // 指定编号可恢复已有对话
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('会话编号无效'); // 阻止路径越界
  mkdirSync(dir, { recursive: true }); // 首次使用创建目录
  const session = { id, file: join(dir, id + '.jsonl') }; // 一份日志对应一个会话
  appendFileSync(session.file, '', { mode: 0o600 }); // 新建或打开且不截断旧日志
  const { active, broken } = replay(session, true); // 检查上次意外退出的记录
  if (active || broken) appendEvent(session, { type: 'turn_cancelled' }); // 保留原始日志并撤销残轮
  return session; // 返回可继续写入的会话
} // 会话就绪
