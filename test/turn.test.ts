import test from 'node:test'; // 验证多轮会话
import assert from 'node:assert/strict'; // 比对消息序列
import { runTurn } from '../src/turn.ts'; // 引入单轮执行逻辑
import { readMessages } from '../src/session.ts'; // 核对磁盘重建消息
import { cfg, modelResponse, testSession, registry } from './helpers.ts'; // 独立的临时会话

test('第二轮能看到历史，取消的第三轮不进入历史', async t => { // 不依赖真实模型
  const session = testSession(t); // 初始会话为空
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 检查每轮发出的历史
    const req = JSON.parse(String(init.body)); // 读取应用层消息
    assert.deepEqual(req.messages.slice(1), readMessages(session)); // 本轮之前的问答完整保留
    return modelResponse(req.stream, { content: '收到' }); // 用固定回复验证历史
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
    const pieces = first ? [{ tool_calls: [{ ...call, function: { ...call.function, arguments: '{' } }] }, { tool_calls: [{ index: 0, function: { arguments: '}' } }] }] : [message]; // 拆成两个参数片段
    return modelResponse(req.stream, message, pieces); // 按指定片段返回
  }); // 模型替身结束
  await runTurn(session, '几点', { registry, cfg, signal: new AbortController().signal, write: () => {} }); // 发起问题
  const history = readMessages(session); // 重放工具调用链
  assert.equal(history[2].tool_call_id, 't1'); // 工具编号未丢失
  assert.match(history[2].content!, /^\d{4}-/); // 确认实际执行了时间工具
  assert.equal(history[3].content, '结束'); // 成功回到模型得到最终回复
}); // 工具测试完成

test('异常工具编号在执行和持久化之前被拒绝', async t => { // 包含缺失分片和重复调用
  const session = testSession(t); // 只写入可恢复的事件
  const call = { index: 1, id: 'dup', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 缺少序号零
  const execute = t.mock.method(registry, 'execute'); // 观察是否提前执行
  for (const calls of [[call], [{ ...call, index: 0 }, call]]) { // 第二组两个调用编号相同
    const delta = { tool_calls: calls }; // 模拟流式片段
    const message = { content: null, tool_calls: calls.length === 1 ? [null] : calls }; // 对应非流式异常
    const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => modelResponse(JSON.parse(String(init.body)).stream, message, [delta])); // 构造异常调用
    await assert.rejects(runTurn(session, '问题', { cfg, registry, signal: new AbortController().signal, write: () => {} }), /编号/); // 及时拒绝
    mock.mock.restore(); // 下一组使用独立响应
  } // 遍历异常情况结束
  assert.equal(execute.mock.callCount(), 0); // 工具没有产生副作用
  assert.deepEqual(readMessages(session), []); // 取消记录可正常重放
}); // 异常调用回归检查结束
