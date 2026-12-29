import test from 'node:test'; // 使用内置测试器
import assert from 'node:assert/strict'; // 检查消息及请求参数
import { chat, parseSse, reply, streamChat } from '../src/llm.ts'; // 通过公开接口验证解析和输出
import { readMessages } from '../src/session.ts'; // 确认失败的回复未进入历史
import { runTurn } from '../src/turn.ts'; // 验证错误响应不会执行工具
import { testSession, registry, useStream, cfg } from './helpers.ts'; // 使用隔离日志和真实注册表

test('普通请求不发送本地信号和流式参数', async t => { // 用本地替身捕获请求体
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 拦截网络调用
    assert.deepEqual(JSON.parse(String(init.body)), { model: 'mock', messages: [], stream: false }); // 精确核对请求字段
    return Response.json({ choices: [{ message: { content: '收到' } }] }); // 模拟完整响应
  }); // 测试结束自动恢复网络函数
  assert.equal((await chat({ messages: [], signal: new AbortController().signal }, cfg)).content, '收到'); // 验证正文提取
}); // 普通请求检查完成

test('事件名只作用于当前事件，多行数据按换行合并', async () => { // 区分命名事件和普通数据
  const body = new Response('event: delta\r\ndata: 你\r\ndata: 好\r\n\r\ndata: [DONE]\n\n').body!; // 同一分片包含两个事件
  assert.deepEqual(await Array.fromAsync(parseSse(body)), [ // 检查解析器的原始输出
    { event: 'delta', data: '你\n好' }, // 保留事件名和数据边界
    { event: undefined, data: '[DONE]' }, // 结束标记不继承前一个事件名
  ]); // 完整事件序列应与输入一致
}); // 事件解析检查完成

test('流式正文、推理和用量分别输出，助手消息只保留正文', async t => { // 避免辅助字段进入下一次对话
  useStream(t, true); // 固定启用流式模式
  const frames = [ // 依次模拟推理、正文和用量
    { choices: [{ delta: { reasoning_content: '分析' } }] }, // 首片没有正文
    { choices: [{ delta: { content: '收到' }, finish_reason: 'stop' }] }, // 正文结束
    { choices: [], usage: { total_tokens: 7 } }, // 尾片只有用量
  ]; // 事件序列准备完成
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 用本地响应代替网络
    assert.equal(JSON.parse(String(init.body)).stream_options.include_usage, true); // 请求必须显式启用用量
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n'); // 正常结束流
  }); // 模拟接口就绪
  const text: string[] = [], reasoning: string[] = [], totals: number[] = []; // 分别记录各个通道
  const message = await reply({ messages: [] }, cfg, // 直接调用响应归并入口
    part => text.push(part), part => reasoning.push(part), usage => totals.push(usage.total_tokens), // 保留调用顺序和次数
  ); // 等待用量尾片处理完成
  assert.deepEqual(text, ['收到']); // 正文不含推理
  assert.deepEqual(reasoning, ['分析']); // 推理不含正文
  assert.deepEqual(totals, [7]); // 用量仅报告一次
  assert.deepEqual(message, { role: 'assistant', content: '收到' }); // 历史消息不含额外字段
}); // 分流检查完成

test('流式响应支持汉字拆分、心跳和用量尾片', async t => { // 每次仅送入一个字节
  const data = ': ping\r\n\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n'; // 多种事件混排
  const body = new ReadableStream({ start(controller) { // 构造分片响应
    for (const byte of Buffer.from(data)) controller.enqueue(Uint8Array.of(byte)); // 模拟最小分片
    controller.close(); // 结束字节输入
  } }); // 响应流准备完成
  t.mock.method(globalThis, 'fetch', async () => new Response(body)); // 防止访问远端
  const chunks = await Array.fromAsync(streamChat({ messages: [] }, cfg)); // 收集所有有效事件
  assert.equal(chunks[0].choices[0].delta?.content, '你好'); // 验证字节重组
  assert.equal(chunks[1].usage?.total_tokens, 3); // 用量事件未被丢弃
}); // 流式请求检查完成

for (const stream of [false, true]) { // 固定覆盖普通与流式两条解析路径
  test(`${stream ? '流式' : '非流式'}拒绝截断、缺失和旧版调用`, async t => { // 防止残缺调用被执行
    useStream(t, stream); // 独立覆盖对应协议
    const session = testSession(t); // 复用同一个会话验证失败回滚
    const execute = t.mock.method(registry, 'execute'); // 不得运行工具
    const call = { index: 0, id: 't', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 看似完整的工具调用
    const cases = [ // 结束原因与正文共同决定有效性
      { finish_reason: 'length', message: { tool_calls: [call] }, error: /length/ }, // 被截断时即使参数能解析也不执行
      { finish_reason: 'tool_calls', message: {}, error: /完整的工具调用/ }, // 缺少实际调用
      { finish_reason: 'function_call', message: { function_call: call.function }, error: /旧版/ }, // 旧版结构不应变成空答案
    ]; // 异常响应列表结束
    for (const { finish_reason, message, error } of cases) { // 逐个模拟供应方异常
      const data = { choices: [{ finish_reason, delta: message }] }; // 流式的实际结束片段
      const mock = t.mock.method(globalThis, 'fetch', async () => stream // 用量尾片不能清掉结束状态
        ? new Response(`data: ${JSON.stringify(data)}\n\ndata: {"choices":[]}\n\ndata: [DONE]\n\n`) // 流式事件序列
        : Response.json({ choices: [{ finish_reason, message }] })); // 普通调用结构
      await assert.rejects(runTurn(session, '时间', { cfg, registry, signal: new AbortController().signal, write: () => {} }), error); // 准确报告错误
      assert.equal(mock.mock.callCount(), 1); // 不重试协议错误
      mock.mock.restore(); // 允许替换下一组模拟响应
    } // 遍历完成
    assert.equal(execute.mock.callCount(), 0); // 不产生工具副作用
  }); // 协议校验完成
} // 两种模式均已覆盖

test('已输出部分正文后断开连接不再重试', async t => { // 避免重复输出
  useStream(t, true); // 强制走流式路径
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ // 发送一片正文后断开
    start(controller) { controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n')); }, // 首片立即可读
    pull(controller) { controller.error(new TypeError('terminated', { cause: { code: 'ECONNRESET' } })); }, // 下一片连接重置
  }))); // 模拟中途断流
  let output = ''; // 累积用户看到的正文
  const write = (text: string) => { output += text; }; // 观察输出次数
  await assert.rejects(runTurn(testSession(t), '问题', { cfg, registry, signal: new AbortController().signal, write }), /连接中断/); // 应抛出明确错误
  assert.equal(output, '部分'); // 正文只输出一次
  assert.equal(mock.mock.callCount(), 1); // 没有重复发送
}); // 断流测试结束

test('工具分片之后收到错误时不执行工具，也不保留半轮历史', async t => { // 即使服务随后发送正常结束标记也应失败
  useStream(t, true); // 固定使用流式响应
  const session = testSession(t); // 两种错误都应回滚
  const execute = t.mock.method(registry, 'execute'); // 检查是否出现工具副作用
  const call = { index: 0, id: 't', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 以完整的调用开头
  const first = JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] }); // 暂无结束原因
  for (const error of ['data: {"error":{"message":"failed"}}', 'event: error\ndata: failed']) { // 兼容事件名与响应体报错
    const http = t.mock.method(globalThis, 'fetch', async () => new Response(`data: ${first}\n\n${error}\n\ndata: [DONE]\n\n`)); // 模拟失败后仍有结束帧
    const options = { cfg, registry, signal: new AbortController().signal, write: () => {} }; // 禁止输出模拟数据
    await assert.rejects(runTurn(session, '查时间', options), /模型服务返回错误/); // 明确报告服务端异常
    assert.equal(execute.mock.callCount(), 0); // 上游失败时不执行工具
    assert.deepEqual(readMessages(session), []); // 再次提问不会看见残缺调用
    http.mock.restore(); // 下一种错误使用独立响应
  } // 错误场景结束
}); // 回滚验证完成
