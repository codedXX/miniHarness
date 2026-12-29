import test from 'node:test'; // 验证多轮会话
import assert from 'node:assert/strict'; // 比对消息序列
import { runTurn } from '../src/turn.ts'; // 引入单轮执行逻辑
import { readMessages } from '../src/session.ts'; // 核对磁盘重建消息
import { testSession, registry } from './helpers.ts'; // 独立的临时会话

test('第二轮能看到历史，取消的第三轮不进入历史', async t => { // 不依赖真实模型
  const session = testSession(t); // 初始会话为空
  const cfg = { baseUrl: '', model: 'mock', apiKey: 'test' }; // 使用测试配置
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 检查每轮发出的历史
    const req = JSON.parse(String(init.body)); // 读取应用层消息
    assert.deepEqual(req.messages.slice(1), readMessages(session)); // 本轮之前的问答完整保留
    const data = { choices: [{ delta: { content: '收到' }, message: { content: '收到' } }] }; // 同时模拟两种响应
    return req.stream ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`) : Response.json(data); // 根据配置返回
  }); // 自动还原请求函数
  const ac = new AbortController(); // 控制测试取消时机
  const ask = (text: string) => runTurn(session, text, { registry, cfg, signal: ac.signal, write: () => {} }); // 静默执行提问
  await ask('我叫小明'); // 写入第一轮
  await ask('我叫什么'); // 携带第一轮消息
  ac.abort(); // 模拟用户取消
  await assert.rejects(ask('取消'), { name: 'AbortError' }); // 中断向外传递
  assert.deepEqual(readMessages(session).map(m => m.content), ['我叫小明', '收到', '我叫什么', '收到']); // 确认没有半轮残留
}); // 多轮测试结束

test('分片工具参数拼接后按编号回填', async t => { // 验证完整工具链路
  const session = testSession(t); // 建立独立会话
  const call = { index: 0, type: 'function', id: 't1', function: { name: 'get_current_time', arguments: '{}' } }; // 模拟模型调用
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 模拟两次模型响应
    const req = JSON.parse(String(init.body)); // 检查真实发出的请求
    const first = req.messages.length === 2; // 首轮请求工具
    const message = first ? { content: null, tool_calls: [call] } : { content: '结束' }; // 第二轮返回正文
    if (!req.stream) return Response.json({ choices: [{ message }] }); // 兼容非流式
    const pieces = first ? [{ tool_calls: [{ ...call, function: { ...call.function, arguments: '{' } }] }, { tool_calls: [{ index: 0, function: { arguments: '}' } }] }] : [message]; // 拆成两个参数片段
    return new Response(pieces.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join('') + 'data: [DONE]\n\n'); // 输出完整事件
  }); // 模型替身结束
  await runTurn(session, '几点', { registry, cfg: { baseUrl: '', model: 'mock', apiKey: 'test' }, signal: new AbortController().signal, write: () => {} }); // 发起问题
  const history = readMessages(session); // 重放工具调用链
  assert.equal(history[2].tool_call_id, 't1'); // 工具编号未丢失
  assert.match(history[2].content!, /^\d{4}-/); // 确认实际执行了时间工具
  assert.equal(history[3].content, '结束'); // 成功回到模型得到最终回复
}); // 工具测试完成
