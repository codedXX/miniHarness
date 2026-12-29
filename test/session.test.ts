import test from 'node:test'; // 测试重启后的会话
import assert from 'node:assert/strict'; // 检查恢复结果
import { dirname } from 'node:path'; // 获取临时日志目录
import { appendEvent, openSession, readMessages } from '../src/session.ts'; // 真实事件读写
import { testSession } from './helpers.ts'; // 创建临时会话

test('恢复只保留完整轮次，未配对的并行调用整轮撤销', t => { // 模拟工具运行中意外退出
  const s = testSession(t); // 独立测试环境
  appendEvent(s, { type: 'user_message', content: '我叫小明' }); // 完整的第一轮
  appendEvent(s, { type: 'assistant_message', content: '收到', toolCalls: [] }); // 正常结束
  appendEvent(s, { type: 'user_message', content: '查时间' }); // 新一轮尚未完成
  const toolCalls = ['a', 'b'].map(id => ({ id, type: 'function' as const, function: { name: 'time', arguments: '{}' } })); // 两个请求
  appendEvent(s, { type: 'assistant_message', content: null, toolCalls }); // 模型触发并行调用
  appendEvent(s, { type: 'tool_result', name: 'time', toolCallId: 'b', output: '12' }); // 只有第二项完成
  assert.throws(() => readMessages(s), /不匹配/); // 禁止发出半轮结果
  const restored = openSession(s.id, dirname(s.file)); // 模拟进程重启
  assert.deepEqual(readMessages(restored).map(m => m.content), ['我叫小明', '收到']); // 第一轮仍可继续
  assert.throws(() => openSession('../bad', dirname(s.file)), /编号无效/); // 编号不能传入路径
}); // 恢复测试结束
