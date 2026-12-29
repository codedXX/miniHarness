import test from 'node:test'; // 通过真实流测试客户端交互
import assert from 'node:assert/strict'; // 检查每条响应
import { PassThrough } from 'node:stream'; // 双向内存通道
import { createInterface } from 'node:readline'; // 逐行接收服务输出
import { dirname } from 'node:path'; // 复用临时测试目录
import { cfg, modelResponse, testSession } from './helpers.ts'; // 创建隔离目录
import { serveStdio } from '../src/stdio.ts'; // 被测标准输入输出服务

test('服务可在运行中审批、恢复会话、取消并退出', { timeout: 5000 }, async t => { // 超时可发现控制消息死锁
  const input = new PassThrough(), output = new PassThrough(); // 避免占用进程标准流
  const lines = createInterface({ input: output }); // 客户端按行读取
  const iterator = lines[Symbol.asyncIterator](); // 保留提前到达的响应
  const next = async () => JSON.parse((await iterator.next()).value!); // 解析服务的下一条输出
  const send = (id: number, method: string, params = {}) => input.write(JSON.stringify({ id, method, params }) + '\n'); // 向服务写入指令
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 当工具结果返回时才回答
    const req = JSON.parse(String(init.body)); // 读取请求
    const expected = req.messages.length === 2 ? { type: 'function', function: { name: 'get_current_time' } } : undefined; // 后续轮次不沿用工具选择
    assert.deepEqual(req.tool_choice, expected); // 客户端参数传到了模型请求
    const call = { index: 0, id: 't', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 模拟查时间
    const message = req.messages.at(-1).role === 'tool' ? { content: '完成' } : { tool_calls: [call], content: null }; // 发起审批或给出答案
    return modelResponse(req.stream, message); // 兼容两种模型响应
  }); // 完成模型配置
  const service = serveStdio({ cfg, input, output, dir: dirname(testSession(t).file) }); // 启动异步读取
  send(1, 'prompt', { message: '时间', tool: 'get_current_time' }); // 等待审批
  const { approvalId } = await next(); // 获取一次性编号
  send(2, 'approval', { approvalId: 'bad', outcome: 'allow' }); // 发送无效编号
  assert.match((await next()).error, /审批编号/); // 保留真正待审批项
  send(3, 'approval', { approvalId, outcome: 'allow' }); // 正确批准工具调用
  assert.equal((await next()).result, 'accepted'); // 收到审批确认
  const { result } = await next(); // 获取最终结果
  assert.equal(result.text, '完成'); // 审批后自动恢复循环
  send(4, 'prompt', { message: '再查', sessionId: result.sessionId }); // 恢复已有会话
  assert.equal((await next()).method, 'approval'); // 第二次仍需审批
  send(5, 'cancel', { requestId: 4 }); // 待审批期间取消
  assert.equal((await next()).result, 'cancelled'); // 收到取消确认
  assert.equal((await next()).error, '已取消'); // 原始请求也有终态
  send(6, 'shutdown'); // 发送正常退出指令
  assert.equal((await next()).result, 'shutdown'); // 收到关闭确认
  await service; // 释放服务
  lines.close(); // 释放客户端读取器
}); // 协议测试完成
