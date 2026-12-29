import test from 'node:test'; // 验证摘要替换范围
import assert from 'node:assert/strict'; // 比对历史消息
import { dirname } from 'node:path'; // 获取临时会话目录
import { compactHistory, estimateTokens, findCompactionCut } from '../src/compact.ts'; // 压缩与边界选择
import type { Message } from '../src/llm.ts'; // 构造不含系统提示的历史
import { appendEvent, readMessages, openSession } from '../src/session.ts'; // 检查重放结果
import { cfg, testSession } from './helpers.ts'; // 使用临时日志

test('压缩保留完整工具轮次，空摘要不改历史，重启不重复摘要', async t => { // 同时验证预算、配对和恢复
  assert.equal(estimateTokens('现在几点？abc'), 6); // 对照文档示例
  const s = testSession(t); // 新建会话
  appendEvent(s, { type: 'user_message', content: '旧问题'.repeat(5000) }); // 超过默认触发值
  appendEvent(s, { type: 'assistant_message', content: '旧回复', toolCalls: [] }); // 可被替换的旧轮次
  appendEvent(s, { type: 'user_message', content: '时间' }); // 最新问题应保留
  const call = { id: 'a', type: 'function' as const, function: { name: 'clock', arguments: '{}' } }; // 工具调用
  appendEvent(s, { type: 'assistant_message', content: null, toolCalls: [call] }); // 保存调用
  appendEvent(s, { type: 'tool_result', toolCallId: 'a', name: 'clock', output: '结果'.repeat(2500) }); // 预算落在工具结果中
  appendEvent(s, { type: 'assistant_message', content: '完成', toolCalls: [] }); // 完整问答结束
  const before = readMessages(s); // 记录原始历史
  let summary = ''; // 首次模型返回空摘要
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 摘要模型替身
    const req = JSON.parse(String(init.body)); // 检查压缩请求
    assert.equal(req.tools, undefined); // 压缩时不传工具
    assert.deepEqual(req.messages.slice(0, -1), before.slice(0, 2)); // 旧轮次之后只有总结指令
    assert.equal(req.messages.at(-1).role, 'user'); // 以用户指令请求摘要
    assert.match(req.messages.at(-1).content, /不要调用任何工具/); // 明确禁止摘要阶段调用工具
    return Response.json({ choices: [{ message: { content: summary } }] }); // 返回指定摘要
  }); // 摘要模型就绪
  const compact = () => compactHistory(s, cfg, new AbortController().signal); // 重用请求配置
  await compact(); // 第一次为空
  assert.deepEqual(readMessages(s), before); // 不应破坏历史
  summary = '旧问题已解决'; // 第二次返回有效摘要
  await compact(); // 写入压缩事件
  const restored = readMessages(openSession(s.id, dirname(s.file))); // 重启后重新读取
  assert.equal(restored[0].content, '历史摘要\n' + summary); // 只保留一条摘要
  assert.deepEqual(restored.slice(1), before.slice(2)); // 最近完整问答逐条不变
}); // 压缩测试完成

test('预算落在两条并行结果之间时，切点退到共同的工具调用', () => { // 避免保留孤立的工具结果
  const tool_calls = ['a', 'b'].map(id => ({ id, type: 'function' as const, function: { name: 'clock', arguments: '{}' } })); // 同轮发出两次请求
  const messages: Message[] = [ // 前两轮可压缩，最新问答须完整保留
    { role: 'user', content: '你好' }, { role: 'assistant', content: '你好' }, // 更早的完整问答
    { role: 'user', content: '查两次时间' }, // 早一轮的问题
    { role: 'assistant', content: null, tool_calls }, // 两个结果都依赖这条消息
    { role: 'tool', tool_call_id: 'a', content: '第一次' }, // 首条结果超出保留预算
    { role: 'tool', tool_call_id: 'b', content: '第二次' }, // 第二条结果仍在预算内
    { role: 'assistant', content: '已查两次' }, // 结束工具轮次
    { role: 'user', content: '谢谢' }, { role: 'assistant', content: '不客气' }, // 最近一轮
  ]; // 模拟历史就绪
  const keep = messages.slice(5).reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0); // 从第二条结果算到末尾
  assert.equal(findCompactionCut(messages, keep), 3); // 连同工具声明和两条结果一起保留
}); // 并行配对检查完成

test('旧轮次过长且最近一轮较短时仍会压缩', async t => { // 大段旧内容不能被全部划进保留区
  const s = testSession(t); // 创建历史
  for (const content of ['旧'.repeat(13000), '新']) { // 总量超过阈值，最近问答远小于保留预算
    appendEvent(s, { type: 'user_message', content }); // 分别加入两次输入
    appendEvent(s, { type: 'assistant_message', content: '收到', toolCalls: [] }); // 正常结束每轮
  } // 历史写入完成
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: '概要' } }] })); // 提供短摘要
  await compactHistory(s, cfg, new AbortController().signal); // 压缩旧问答
  assert.deepEqual(readMessages(s).map(m => m.content), ['历史摘要\n概要', '新', '收到']); // 只保留最近一轮原文
}); // 大段旧消息回归测试完成
