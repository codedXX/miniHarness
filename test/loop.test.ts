import test from 'node:test'; // 验证循环的边界行为
import assert from 'node:assert/strict'; // 检查并发与调用上限
import { runTurn } from '../src/turn.ts'; // 通过完整一轮验证回滚
import { testSession } from './helpers.ts'; // 创建隔离会话
import { createRegistry } from '../src/registry.ts'; // 使用可控的测试工具

test('工具并发启动，循环第五次请求后停止', async t => { // 避免使用依赖机器负载的耗时判断
  const calls = ['a', 'b'].map((id, index) => ({ id, index, type: 'function', function: { name: 'sleep_ms', arguments: '{"ms":1}' } })); // 一次发出两个调用
  let requests = 0; // 统计模型调用次数
  let started = 0; // 统计真正执行的工具数
  const run = async () => { // 两个工具共享并发计数
    const order = ++started; // 记录开始序号
    await Promise.resolve(); // 让同轮另一个工具启动
    return String(started - order); // 第一个工具应当看到另一个工具也已启动
  }; // 并发探针结束
  const tool = { name: 'sleep_ms', description: '并发探针', parameters: { type: 'object' }, run }; // 本测试独占工具
  const registry = createRegistry([{ name: 'test', setup: ctx => ctx.registerTool(tool) }], async () => true); // 隔离并发测试
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 模拟模型一直要求调用工具
    const req = JSON.parse(String(init.body)); // 检查前轮结果
    if (requests++) assert.deepEqual(req.messages.slice(-2).map((m: { tool_call_id: string, content: string }) => [m.tool_call_id, m.content]), [['a', '1'], ['b', '0']]); // 同轮并发且顺序稳定
    const message = { tool_calls: calls }; // 每次都请求新一轮
    const data = { choices: [{ delta: message, message }] }; // 兼容两种返回格式
    return req.stream ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`) : Response.json(data); // 返回调用
  }); // 模型替身结束
  const cfg = { baseUrl: '', model: 'mock', apiKey: 'test' }; // 保持离线
  await assert.rejects(runTurn(testSession(t), '循环', { registry, cfg, signal: new AbortController().signal, write: () => {} }), /上限/); // 不允许无限调用
  assert.equal(requests, 5); // 限制模型请求次数
  assert.equal(started, 8); // 最后一轮不再触发工具副作用
}); // 循环测试完成
