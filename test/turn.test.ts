import test from 'node:test'; // 验证多轮会话
import assert from 'node:assert/strict'; // 比对消息序列
import { runTurn } from '../src/turn.ts'; // 引入单轮执行逻辑
import type { Message } from '../src/llm.ts'; // 声明测试历史类型

test('第二轮能看到历史，取消的第三轮不进入历史', async t => { // 不依赖真实模型
  const history: Message[] = []; // 初始会话为空
  const cfg = { baseUrl: '', model: 'mock', apiKey: 'test' }; // 使用测试配置
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 检查每轮发出的历史
    const req = JSON.parse(String(init.body)); // 读取应用层消息
    assert.deepEqual(req.messages.slice(0, -1), history); // 本轮之前的问答完整保留
    const data = { choices: [{ delta: { content: '收到' }, message: { content: '收到' } }] }; // 同时模拟两种响应
    return req.stream ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`) : Response.json(data); // 根据配置返回
  }); // 自动还原请求函数
  const ac = new AbortController(); // 控制测试取消时机
  const ask = (text: string) => runTurn(history, text, cfg, ac.signal, () => {}); // 静默执行提问
  await ask('我叫小明'); // 写入第一轮
  await ask('我叫什么'); // 携带第一轮消息
  ac.abort(); // 模拟用户取消
  await assert.rejects(ask('取消'), { name: 'AbortError' }); // 中断向外传递
  assert.deepEqual(history.map(m => m.content), ['我叫小明', '收到', '我叫什么', '收到']); // 确认没有半轮残留
}); // 多轮测试结束
