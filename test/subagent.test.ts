import test from 'node:test'; // 验证父子两层真实循环
import assert from 'node:assert/strict'; // 检查隔离与授权
import { dirname } from 'node:path'; // 限定临时会话目录
import { readdirSync } from 'node:fs'; // 检查会话文件数量
import { createAgentRegistry } from '../src/subagent.ts'; // 创建主智能体
import { runTurn } from '../src/turn.ts'; // 运行完整任务
import { readMessages } from '../src/session.ts'; // 回放父会话
import { testSession } from './helpers.ts'; // 提供独立存储
import type { Definition } from '../src/llm.ts'; // 核对工具名

test('子智能体独立使用工具，只回传最终文本，不能递归委派', async t => { // 主子各两次模型请求
  const parent = testSession(t); // 主会话不包含子会话消息
  const dir = dirname(parent.file); // 两份会话都存到临时目录
  const cfg = { baseUrl: '', model: 'mock', apiKey: 'test' }; // 使用请求替身
  const approved: string[] = []; // 记录实际审批顺序
  const registry = createAgentRegistry(cfg, async call => { approved.push(call.function.name); return true; }, undefined, dir); // 同意测试调用
  const requests: string[] = []; // 验证委派期间的调用顺序
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 按工具列表区分父子模型
    const req = JSON.parse(String(init.body)); // 读取完整模型输入
    const main = req.tools.some((tool: { function: Definition }) => tool.function.name === 'subagent'); // 子工具表没有委派能力
    requests.push(main ? '主' : '子'); // 记录执行路径
    if (!main) assert.equal(req.messages[1].content, '独立查时间'); // 未携带主问题
    const name = main ? 'subagent' : 'get_current_time'; // 子任务还需要调用本地工具
    const args = main ? { description: '查时间', prompt: '独立查时间' } : {}; // 仅传递自包含任务
    const call = { index: 0, id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }; // 构造调用
    const done = req.messages.at(-1).role === 'tool'; // 收到工具结果后直接回答
    const message = done ? { content: main ? '主任务完成' : '子任务完成' } : { content: null, tool_calls: [call] }; // 区分主子输出
    const data = { choices: [{ delta: message, message }] }; // 两种响应模式
    return req.stream ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`) : Response.json(data); // 模拟模型
  }); // 网络替身已配置
  let output = ''; // 模拟终端
  await runTurn(parent, '仅主会话可见', { cfg, registry, signal: new AbortController().signal, write: text => { output += text; } }); // 发起委派
  assert.deepEqual(requests, ['主', '子', '子', '主']); // 两层模型循环独立结束
  assert.deepEqual(approved, ['subagent', 'get_current_time']); // 子智能体不能绕过审批
  assert.equal(output, '主任务完成'); // 没有泄漏子过程输出
  assert.equal(readdirSync(dir).length, 2); // 任务分开持久化
  assert.deepEqual(readMessages(parent).map(m => m.content || ''), ['仅主会话可见', '', '子任务完成', '主任务完成']); // 主日志不含子工具结果
}); // 委派测试完成
