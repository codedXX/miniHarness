import test from 'node:test'; // 真实启动本地协议子进程
import assert from 'node:assert/strict'; // 检查服务行为
import { join, dirname } from 'node:path'; // 将配置限制在测试目录
import { writeFileSync } from 'node:fs'; // 创建短超时测试配置
import { Client } from '@modelcontextprotocol/sdk/client/index.js'; // 模拟仅返回结构化数据的服务
import { connectMcp } from '../src/mcp.ts'; // 协议客户端
import { createRegistry } from '../src/plugins.ts'; // 验证与工具系统的集成
import { runTurn } from '../src/turn.ts'; // 让模型通过完整循环调用外部工具
import { cfg, modelResponse, testSession } from './helpers.ts'; // 复用离线模型与独立临时目录

test('本地 MCP 可发现、调用、自报错误、超时并响应取消', { timeout: 15000 }, async t => { // 全程无需外部网络
  const session = testSession(t); // 一个会话与一份配置共用临时目录
  const file = join(dirname(session.file), 'test.json'); // 不加载用户自定义配置
  const demo = { command: process.execPath, args: ['scripts/mcp-server.ts'], toolCallTimeoutMs: 300 }; // 使用当前运行时
  writeFileSync(file, JSON.stringify({ mcpServers: { demo } })); // 复用真实配置解析
  const mcp = await connectMcp(file); // 启动并完成握手
  t.after(mcp.close); // 测试失败也回收子进程
  assert.match(mcp.instructions, /回声/); // 客户端收到服务说明
  const registry = createRegistry(mcp.plugins, async () => true); // 测试明确批准本地示例
  assert.equal(registry.tools.length, 3); // 三个工具全部注册
  const ac = new AbortController(); // 控制最后一次调用取消
  const call = (name: string, args: object) => registry.execute({ // 将模型请求映射到外部工具
    id: 'test', type: 'function', function: { name: 'mcp__demo__' + name, arguments: JSON.stringify(args) }, // 统一工具名
  }, ac.signal); // 传入用户信号
  assert.equal(await call('echo', { text: '你好' }), 'echo:你好'); // 确认中文跨进程返回
  assert.equal(await call('slow', { ms: 10 }), 'slept 10ms'); // 短等待应在服务超时前正常返回
  await t.test('模型通过 MCP 回声工具完成两轮问答', async t => { // 复用已连接的子进程
    const name = 'mcp__demo__echo'; // 模型看到的是带服务前缀的工具名
    const echo = { id: 'echo-1', type: 'function', function: { name, arguments: '{"text":"两轮"}' } }; // 生成首轮调用
    const http = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 仅模拟模型接口
      const { messages, tools, stream } = JSON.parse(String(init.body)); // 检查实际请求
      assert.equal(messages[0].role, 'system'); // 首条消息为系统提示
      assert.ok(messages[0].content.includes(mcp.instructions)); // 服务说明已注入系统提示
      if (messages.length === 2) { // 首轮请求外部工具
        assert.deepEqual(tools, registry.tools); // 所有外部工具声明均传到模型
        return modelResponse(stream, { tool_calls: [echo] }, [{ tool_calls: [{ ...echo, index: 0 }] }]); // 分片多带调用序号
      } // 第二轮读取真实子进程结果
      assert.deepEqual(messages[2].tool_calls, [echo]); // 回填原始工具调用
      assert.deepEqual(messages[3], { role: 'tool', tool_call_id: echo.id, content: 'echo:两轮' }); // 编号与结果准确匹配
      return modelResponse(stream, { content: messages[3].content }); // 模型依据工具输出回答
    }); // 模型替身只在本子测试生效
    const answer = await runTurn(session, '回传两轮', { cfg, registry, instructions: mcp.instructions, signal: ac.signal, write: () => {} }); // 执行完整循环
    assert.equal(answer, 'echo:两轮'); // 最终回复来自真实回声
    assert.equal(http.mock.callCount(), 2); // 只请求两次模型
  }); // 两轮问答验证完成
  assert.match(await call('boom', {}), /^error: boom/); // 服务的失败标志不会丢失
  assert.match(await call('slow', { ms: 3000 }), /timed out|timeout/i); // 服务超时早于注册表超时
  await t.test('空文本列表仍保留结构化结果', async t => { // 模拟其他服务的合法返回格式
    t.mock.method(Client.prototype, 'callTool', async () => ({ content: [], structuredContent: { count: 2 } })); // 只替换本次服务返回值
    assert.equal(await call('echo', { text: '统计' }), '{"count":2}'); // 模型能读取完整数据
  }); // 测试结束自动恢复真实客户端
  const waiting = call('slow', { ms: 3000 }); // 再次发起慢调用
  setTimeout(() => ac.abort(), 20); // 请求执行期间主动取消
  await assert.rejects(waiting, { name: 'AbortError' }); // 必须终止整轮
}); // 协议测试完成
