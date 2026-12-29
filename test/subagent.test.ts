import test from 'node:test'; // 验证父子两层真实循环
import assert from 'node:assert/strict'; // 检查隔离与授权
import { basename, dirname, join } from 'node:path'; // 定位临时目录中的子会话
import { readdirSync } from 'node:fs'; // 检查会话文件数量
import { createAgentRegistry, createSubagentTool } from '../src/subagent.ts'; // 同时验证主入口和单独委派
import { createToolRegistry } from '../src/registry.ts'; // 配置有限的父工具集
import { getCurrentTime } from '../src/tools.ts'; // 子任务可见的唯一工具
import { runTurn } from '../src/turn.ts'; // 运行完整任务
import { readEvents, readMessages } from '../src/session.ts'; // 核对父子会话与回滚事件
import { cfg, modelResponse, testSession } from './helpers.ts'; // 提供独立存储
import type { Definition } from '../src/llm.ts'; // 核对工具名

test('子智能体独立使用工具，只回传最终文本，不能递归委派', async t => { // 主子各两次模型请求
  const parent = testSession(t); // 主会话不包含子会话消息
  const dir = dirname(parent.file); // 两份会话都存到临时目录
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
    return modelResponse(req.stream, message); // 兼容两种模型响应
  }); // 网络替身已配置
  let output = ''; // 模拟终端
  await runTurn(parent, '仅主会话可见', { cfg, registry, signal: new AbortController().signal, write: text => { output += text; } }); // 发起委派
  assert.deepEqual(requests, ['主', '子', '子', '主']); // 两层模型循环独立结束
  assert.deepEqual(approved, ['subagent', 'get_current_time']); // 子智能体不能绕过审批
  assert.equal(output, '主任务完成'); // 没有泄漏子过程输出
  assert.equal(readdirSync(dir).length, 2); // 任务分开持久化
  assert.deepEqual(readMessages(parent).map(m => m.content || ''), ['仅主会话可见', '', '子任务完成', '主任务完成']); // 主日志不含子工具结果
}); // 委派测试完成

test('独立委派使用指定角色和轮次上限，超限后撤销子会话残轮', async t => { // 不依赖默认智能体装配
  const parent = testSession(t); // 使用测试专属目录
  const dir = dirname(parent.file); // 子会话存入同一目录
  const approval = t.mock.fn(async () => true); // 只应审批委派本身
  const registry = createToolRegistry([getCurrentTime], { approval }); // 只授权时钟和委派
  const childSystemPrompt = '只核对时间'; // 覆盖默认子角色
  const tool = createSubagentTool({ cfg, registry, approval, dir, maxRounds: 1, childSystemPrompt, timeoutMs: 12345 }); // 独立控制执行预算
  assert.equal(tool.timeoutMs, 12345); // 委派工具采用指定超时
  registry.register(tool); // 子任务需从父注册表过滤自身
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 拦截子模型请求
    const req = JSON.parse(String(init.body)); // 读取真实请求体
    assert.deepEqual(req.messages, [{ role: 'system', content: childSystemPrompt }, { role: 'user', content: '查时间' }]); // 只携带指定上下文
    assert.deepEqual(req.tools, registry.tools.slice(0, 1)); // 子智能体仅可调用时钟
    const call = { index: 0, id: 't', type: 'function', function: { name: getCurrentTime.name, arguments: '{}' } }; // 最后一轮仍请求工具
    return modelResponse(req.stream, { content: null, tool_calls: [call] }); // 触发轮次限制
  }); // 离线响应就绪
  const result = await registry.execute('subagent', JSON.stringify({ description: '核对', prompt: '查时间' })); // 通过真实管线委派
  assert.match(result, /^error:.*上限/); // 父任务收到可处理的错误
  assert.equal(fetch.mock.callCount(), 1); // 没有额外模型请求
  assert.equal(approval.mock.callCount(), 1); // 超限后不再申请执行时钟
  const file = readdirSync(dir).find(name => name !== basename(parent.file)); // 直接读取子日志，避免启动恢复掩盖残轮
  assert.ok(file); // 必须创建独立子会话
  const child = { id: basename(file, '.jsonl'), file: join(dir, file) }; // 指向实际日志
  assert.deepEqual(readEvents(child).slice(-2).map(e => e.type), ['max_rounds_reached', 'turn_cancelled']); // 记录超限并主动回滚
  assert.deepEqual(readMessages(child), []); // 未配对调用不会污染后续历史
}); // 独立委派验证完成
