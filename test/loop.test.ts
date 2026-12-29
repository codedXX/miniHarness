import test from 'node:test'; // 验证循环的边界行为
import assert from 'node:assert/strict'; // 检查并发与调用上限
import { runTurn } from '../src/turn.ts'; // 通过完整一轮验证回滚
import { readEvents, readMessages } from '../src/session.ts'; // 核对事件和会话历史
import { cfg, modelResponse, testSession, registry } from './helpers.ts'; // 创建隔离会话
import { createRegistry } from '../src/plugins.ts'; // 使用可控的测试工具

test('工具并发启动，循环第五次请求后停止', { timeout: 3000 }, async t => { // 避免使用依赖机器负载的耗时判断
  const calls = ['a', 'b'].map((id, index) => ({ id, index, type: 'function', function: { name: 'sleep_ms', arguments: '{"ms":1}' } })); // 一次发出两个调用
  let requests = 0; // 统计模型调用次数
  let started = 0; // 统计真正执行的工具数
  let pair = Promise.withResolvers<void>(); // 每轮用独立信号确认另一个调用已开始
  const run = async () => { // 两个工具共享并发计数
    const order = ++started; // 记录开始序号
    if (order % 2 === 1) await pair.promise; // 第一项等待第二项实际进入执行阶段
    else { // 第二项已单独通过审批
      pair.resolve(); // 唤醒同轮第一项
      pair = Promise.withResolvers<void>(); // 准备下一轮并发验证
    } // 不依赖审批耗费的微任务次数
    return String(started - order); // 第一个工具应当看到另一个工具也已启动
  }; // 并发探针结束
  const tool = { name: 'sleep_ms', description: '并发探针', parameters: { type: 'object' }, run }; // 本测试独占工具
  const registry = createRegistry([{ name: 'test', setup: ctx => ctx.registerTool(tool) }], async () => true); // 隔离并发测试
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 模拟模型一直要求调用工具
    const req = JSON.parse(String(init.body)); // 检查前轮结果
    if (requests++) assert.deepEqual(req.messages.slice(-2).map((m: { tool_call_id: string, content: string }) => [m.tool_call_id, m.content]), [['a', '1'], ['b', '0']]); // 同轮并发且顺序稳定
    const message = { tool_calls: calls }; // 每次都请求新一轮
    return modelResponse(req.stream, message); // 兼容两种模型响应
  }); // 模型替身结束
  const session = testSession(t); // 保留会话以核对上限事件
  await assert.rejects(runTurn(session, '循环', { registry, cfg, signal: new AbortController().signal, write: () => {} }), /上限/); // 不允许无限调用
  assert.equal(requests, 5); // 限制模型请求次数
  assert.equal(started, 8); // 最后一轮不再触发工具副作用
  assert.deepEqual(readEvents(session).slice(-2).map(e => e.type), ['max_rounds_reached', 'turn_cancelled']); // 先记录超限再回滚
  assert.deepEqual(readMessages(session), []); // 未完成的工具调用不进入下一次请求
}); // 循环测试完成

function disconnect() { // 模拟实际观察到的连接重置
  return new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }); // 与运行时错误码一致
} // 网络替身结束

test('回填时断线只重试当前模型请求，工具只执行一次', async t => { // 不重新开始整个任务
  const session = testSession(t); // 每次测试新建会话
  const execute = t.mock.method(registry, 'execute'); // 跟踪工具执行
  const name = 'get_current_time'; // 真实时间工具
  const bodies: string[] = []; // 记录所有请求
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 第二次请求模拟连接断开
    bodies.push(String(init.body)); // 保留请求以比对重试
    const req = JSON.parse(String(init.body)); // 按实际模式返回数据
    if (bodies.length === 2) throw disconnect(); // 工具完成后获取答案失败
    if (bodies.length === 3) return modelResponse(req.stream, { content: req.messages.at(-1).content }); // 重试成功
    const call = { id: 'clock', index: 0, type: 'function', function: { name, arguments: '{}' } }; // 只要求一次工具调用
    return modelResponse(req.stream, { tool_calls: [call] }); // 首轮工具请求
  }); // 模拟服务就绪
  const result = await runTurn(session, '时间', { cfg, registry, requiredTool: name, signal: new AbortController().signal, write: () => {} }); // 执行完整任务
  assert.equal(bodies.length, 3); // 共消耗三次模型请求
  assert.equal(bodies[1], bodies[2]); // 重试携带相同的工具结果
  assert.equal(execute.mock.callCount(), 1); // 工具副作用不重复
  assert.equal(readMessages(session)[2].content, result); // 最终答案仍能配对
}); // 断线重试测试结束

test('首轮重试保留指定工具，连续断线只重试一次并回滚', async t => { // 不允许无限重试
  const session = testSession(t); // 单独记录失败轮次
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 模拟持续断线
    assert.equal(JSON.parse(String(init.body)).tool_choice.function.name, 'get_current_time'); // 不丢失工具约束
    throw disconnect(); // 请求未完成
  }); // 网络替身就绪
  const options = { cfg, registry, requiredTool: 'get_current_time', signal: new AbortController().signal, write: () => {} }; // 明确指定工具
  await assert.rejects(runTurn(session, '时间', options), /连接中断/); // 显式报告失败
  assert.equal(fetch.mock.callCount(), 2); // 仅一次额外请求
  assert.deepEqual(readMessages(session), []); // 失败问题不污染下一轮
}); // 重试上限测试结束
