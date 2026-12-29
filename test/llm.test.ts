import test from 'node:test'; // 使用内置测试器
import assert from 'node:assert/strict'; // 检查消息及请求参数
import { chat, streamChat } from '../src/llm.ts'; // 通过公开接口验证解析

const cfg = { baseUrl: 'https://example.invalid', apiKey: 'test', model: 'mock' }; // 不使用真实密钥
test('普通请求不发送本地信号和流式参数', async t => { // 用本地替身捕获请求体
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 拦截网络调用
    assert.deepEqual(JSON.parse(String(init.body)), { model: 'mock', messages: [], stream: false }); // 精确核对请求字段
    return Response.json({ choices: [{ message: { content: '收到' } }] }); // 模拟完整响应
  }); // 测试结束自动恢复网络函数
  assert.equal((await chat({ messages: [], signal: new AbortController().signal }, cfg)).content, '收到'); // 验证正文提取
}); // 普通请求检查完成

test('流式响应支持汉字拆分、心跳和用量尾片', async t => { // 每次仅送入一个字节
  const data = ': ping\r\n\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n'; // 多种事件混排
  const body = new ReadableStream({ start(controller) { // 构造分片响应
    for (const byte of Buffer.from(data)) controller.enqueue(Uint8Array.of(byte)); // 模拟最小分片
    controller.close(); // 结束字节输入
  } }); // 响应流准备完成
  t.mock.method(globalThis, 'fetch', async () => new Response(body)); // 防止访问远端
  const chunks = await Array.fromAsync(streamChat({ messages: [] }, cfg)); // 收集所有有效事件
  assert.equal(chunks[0].choices[0].delta.content, '你好'); // 验证字节重组
  assert.equal(chunks[1].usage?.total_tokens, 3); // 用量事件未被丢弃
}); // 流式请求检查完成
