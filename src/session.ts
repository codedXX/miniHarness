import { randomUUID } from 'node:crypto'; // 为新会话生成独立编号
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'; // 同步追加本地小型日志
import { join } from 'node:path'; // 拼接会话文件地址
import type { Call, Message } from './llm.ts'; // 重建模型需要的消息

export type Session = { id: string, file: string }; // 会话仅保存文件位置
export type SessionEvent = // 每行只记录一次变化
  | { type: 'user_message', content: string } // 用户输入
  | { type: 'assistant_message', content: string | null, toolCalls: Call[] } // 助手回复和工具请求
  | { type: 'tool_result', toolCallId: string, name: string, output: string } // 同一调用对应一条结果
  | { type: 'compacted', shadowedMessages: number, content: string } // 摘要替代已完成的旧消息
  | { type: 'max_rounds_reached' } // 用于区分达到轮次上限和用户取消
  | { type: 'turn_cancelled', keep?: number }; // 回退本轮事件

export function appendEvent(session: Session, event: SessionEvent) { // 原始记录只追加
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

export function readEvents(session: Session, recover = false): SessionEvent[] { // 读取原始事件，保留取消记录
  const lines = readLog(session.file, recover).split('\n'); // 每一行都是独立的 JSON
  return lines.filter(line => line.trim()).map(line => JSON.parse(line)); // 文件末尾允许空行
} // 读取完成

export function eventsToMessages(events: readonly SessionEvent[]): Message[] { // 第 6.2 节只负责消息格式转换
  const out: Message[] = []; // 系统提示由模型请求层补入
  let turnStart = 0; // 上一段完整历史的末尾
  for (const event of events) { // 严格按照发生顺序回放
    switch (event.type) { // 不同事件对历史的影响不同
      case 'user_message': // 开始新一轮
        turnStart = out.length; // 记下回滚位置
        out.push({ role: 'user', content: event.content }); // 用户问题
        break; // 处理下一条事件
      case 'assistant_message': // 模型输出可能包含工具请求
        out.push(event.toolCalls.length > 0 // 无工具时省略多余字段
          ? { role: 'assistant', content: event.content, tool_calls: event.toolCalls } // 完整保留工具请求
          : { role: 'assistant', content: event.content }); // 纯文本回答
        break; // 处理下一条事件
      case 'tool_result': // 关联工具输出
        out.push({ role: 'tool', tool_call_id: event.toolCallId, content: event.output }); // 编号对应原始声明
        break; // 处理下一条事件
      case 'turn_cancelled': // 取消或重启恢复
        out.length = event.keep ?? turnStart; // 恢复损坏日志时可跨过多个残缺轮次
        break; // 处理下一条事件
      case 'max_rounds_reached': // 超限事件只用于诊断
        break; // 由后续取消事件撤销本轮
      case 'compacted': // 第 9 章按原始消息数覆盖历史
        out.splice(0, event.shadowedMessages, { role: 'user', content: event.content }); // 最近消息保留原文
        break; // 继续重放新消息
    } // 当前事件转换结束
  } // 历史重放完成
  return out; // 调用方按需添加系统提示
} // 消息转换结束

export function findIncompleteRound(events: readonly SessionEvent[], inProgress = false): number | null { // 第 6.3 节按编号核对调用
  let roundStart: number | null = null; // 未完成的用户轮次起点
  let pending = new Set<string>(); // 仍需返回结果的工具编号
  let broken = false; // 发现异常后等待已有的取消标记
  for (const [index, event] of events.entries()) { // 起点使用事件下标
    if (event.type === 'turn_cancelled') { // 已撤销的故障不用再次恢复
      pending.clear(); // 丢弃残留编号
      roundStart = null; // 回到两轮之间
      broken = false; // 后续消息可正常读取
      continue; // 不再处理该标记
    } // 已处理回滚
    if (broken) continue; // 只允许后续取消事件解除损坏状态
    switch (event.type) { // 配对检查独立于消息格式转换
      case 'user_message': // 不能在工具尚未结束时开始新问题
        if (roundStart !== null) broken = true; // 仍保留更早的故障起点
        else roundStart = index; // 记下本轮开始事件
        break; // 处理模型回复
      case 'assistant_message': // 上一批工具必须已经配对
        if (roundStart === null || pending.size > 0) broken = true; // 拒绝缺少输入或工具结果的回复
        pending = new Set(event.toolCalls.map(call => call?.id)); // 登记本次调用编号
        if (pending.size !== event.toolCalls.length || event.toolCalls.some(call => !call?.id)) broken = true; // 排除重复或空编号
        if (!broken && !pending.size) roundStart = null; // 收到最终回答
        break; // 继续核对
      case 'tool_result': // 每个结果只能抵消一次调用
        if (!pending.delete(event.toolCallId)) broken = true; // 找不到编号说明结果孤立或重复
        break; // 等待剩余结果
      case 'max_rounds_reached': // 诊断事件不改变调用配对
      case 'compacted': // 压缩仅影响模型看到的内容
        break; // 继续核对原始事件
    } // 本条记录已检查
    if (broken && roundStart === null) roundStart = index; // 孤立事件不应撤销已完成的问答
  } // 检查结束
  if (inProgress && !broken && !pending.size) return null; // 在线请求允许末尾是用户消息或已配对的工具结果
  return roundStart; // 重新启动时还应撤销没有最终答案的一轮
} // 返回首个未恢复的故障起点

export function readMessages(session: Session) { // 请求模型前从日志构建消息
  const events = readEvents(session); // 同一份事件用于校验与转换
  if (findIncompleteRound(events, true) !== null) throw new Error('工具调用与结果不匹配'); // 禁止发出未配对的工具请求
  return eventsToMessages(events); // 恢复本次需要的对话
} // 读取会话结束

export function openSession(id: string = randomUUID(), dir = '.sessions'): Session { // 指定编号可恢复已有对话
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('会话编号无效'); // 阻止路径越界
  mkdirSync(dir, { recursive: true }); // 首次使用创建目录
  const session = { id, file: join(dir, id + '.jsonl') }; // 一份日志对应一个会话
  appendFileSync(session.file, '', { mode: 0o600 }); // 新建或打开且不截断旧日志
  const events = readEvents(session, true); // 启动时处理文件尾部残片
  const start = findIncompleteRound(events); // 找出还没跑完的一轮
  if (start !== null) { // 原始日志只追加，不重写历史内容
    const keep = eventsToMessages(events.slice(0, start)).length; // 保留故障前已完成的消息
    appendEvent(session, { type: 'turn_cancelled', keep }); // 以后重放直接回到该位置
  } // 恢复完成
  return session; // 返回可继续写入的会话
} // 会话就绪
