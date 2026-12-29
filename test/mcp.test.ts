import test from 'node:test'; // 真实启动本地协议子进程
import assert from 'node:assert/strict'; // 检查服务行为
import { join, dirname } from 'node:path'; // 将配置限制在测试目录
import { writeFileSync } from 'node:fs'; // 创建短超时测试配置
import { connectMcp } from '../src/mcp.ts'; // 协议客户端
import { createRegistry } from '../src/registry.ts'; // 验证与工具系统的集成
import { testSession } from './helpers.ts'; // 使用独立临时目录

test('本地 MCP 可发现、调用、自报错误、超时并响应取消', { timeout: 15000 }, async t => { // 全程无需外部网络
  const file = join(dirname(testSession(t).file), 'test.json'); // 不加载用户自定义配置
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
  assert.match(await call('boom', {}), /^error: boom/); // 服务的失败标志不会丢失
  assert.match(await call('slow', { ms: 3000 }), /timed out|timeout/i); // 服务超时早于注册表超时
  const waiting = call('slow', { ms: 3000 }); // 再次发起慢调用
  setTimeout(() => ac.abort(), 20); // 请求执行期间主动取消
  await assert.rejects(waiting, { name: 'AbortError' }); // 必须终止整轮
}); // 协议测试完成
