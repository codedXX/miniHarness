import { appendFileSync, readdirSync } from 'node:fs'; // 模拟文件写入时异常中断
import test from 'node:test'; // 测试重启后的会话
import assert from 'node:assert/strict'; // 检查恢复结果
import { dirname } from 'node:path'; // 获取临时日志目录
import { appendEvent, findIncompleteRound, openSession, readEvents, readMessages } from '../src/session.ts'; // 核对事件与重放结果
import { testSession } from './helpers.ts'; // 创建临时会话

test('恢复只保留完整轮次，未配对的并行调用整轮撤销', t => { // 模拟工具运行中意外退出
  const s = testSession(t); // 独立测试环境
  appendEvent(s, { type: 'user_message', content: '我叫小明' }); // 完整的第一轮
  appendEvent(s, { type: 'assistant_message', content: '收到', toolCalls: [] }); // 正常结束
  appendEvent(s, { type: 'user_message', content: '查时间' }); // 新一轮尚未完成
  const toolCalls = ['a', 'b'].map(id => ({ id, type: 'function' as const, function: { name: 'time', arguments: '{}' } })); // 两个请求
  appendEvent(s, { type: 'assistant_message', content: null, toolCalls }); // 模型触发并行调用
  appendEvent(s, { type: 'tool_result', name: 'time', toolCallId: 'b', output: '12' }); // 只有第二项完成
  assert.equal(findIncompleteRound(readEvents(s)), 2); // 回退到第二个问题的事件序号
  assert.throws(() => readMessages(s), /不匹配/); // 禁止发出半轮结果
  const restored = openSession(s.id, dirname(s.file)); // 模拟进程重启
  assert.deepEqual(readMessages(restored).map(m => m.content), ['我叫小明', '收到']); // 第一轮仍可继续
  appendEvent(restored, { type: 'user_message', content: '撤销这轮' }); // 重新开始对话
  appendEvent(restored, { type: 'turn_cancelled' }); // 用户正常取消
  const cancelled = readEvents(restored); // 保存重启前的全部事件
  assert.deepEqual(readEvents(openSession(s.id, dirname(s.file))), cancelled); // 已取消的轮次不重复回滚
  assert.throws(() => openSession('../bad', dirname(s.file)), /编号无效/); // 编号不能传入路径
}); // 恢复测试结束

test('孤立工具结果触发回滚，取消后重复恢复不再写入', t => { // 覆盖未声明的调用编号
  const s = testSession(t); // 使用独立会话
  const restore = () => openSession(s.id, dirname(s.file)); // 重复打开同一份日志
  appendEvent(s, { type: 'user_message', content: '时间' }); // 尚未发起工具请求
  appendEvent(s, { type: 'tool_result', name: 'time', toolCallId: 'unknown', output: '12' }); // 结果没有对应调用
  assert.equal(findIncompleteRound(readEvents(s)), 0); // 首个事件就是回滚起点
  assert.deepEqual(readMessages(restore()), []); // 清除整轮无效消息
  const events = readEvents(s); // 记录恢复后的日志
  assert.deepEqual(events.map(e => e.type), ['user_message', 'tool_result', 'turn_cancelled']); // 只追加一次取消事件
  assert.equal(findIncompleteRound(events), null); // 取消已消除坏轮次
  assert.deepEqual(readEvents(restore()), events); // 再次启动不重复取消
}); // 孤立结果恢复验证完成

test('日志末行缺换行符时补齐，半行写入时隔离残片', t => { // 模拟不同中断时机
  const s = testSession(t); // 建立临时日志
  const dir = dirname(s.file); // 复用相同路径恢复
  appendEvent(s, { type: 'user_message', content: '第一轮' }); // 已完成输入写入
  appendFileSync(s.file, JSON.stringify({ type: 'assistant_message', content: '收到', toolCalls: [] })); // 写入完整对象但尚未换行
  openSession(s.id, dir); // 自动补齐末尾换行
  appendEvent(s, { type: 'user_message', content: '第二轮' }); // 后续追加不会与上一行粘连
  appendFileSync(s.file, '{"type":"assistant_mes'); // 模拟助手回复只写了一半
  const restored = openSession(s.id, dir); // 原始残片单独保存
  assert.deepEqual(readMessages(restored).map(m => m.content), ['第一轮', '收到']); // 回滚未写完的第二轮
  assert.ok(readdirSync(dir).some(name => name.includes('.partial-'))); // 残片仍可检查
}); // 末行恢复验证完成
