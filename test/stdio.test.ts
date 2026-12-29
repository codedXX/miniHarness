import test from 'node:test'; // 通过真实流测试客户端交互
import assert from 'node:assert/strict'; // 检查每条响应
import { PassThrough } from 'node:stream'; // 双向内存通道
import { createInterface } from 'node:readline'; // 逐行接收服务输出
import { dirname } from 'node:path'; // 复用临时测试目录
import { cfg, modelResponse, testSession, useStream } from './helpers.ts'; // 隔离会话与模型响应模式
import { ApprovalChannel } from '../src/approvals.ts'; // 使用真实审批通道
import { createToolRegistry } from '../src/registry.ts'; // 由调用端提供工具注册表
import { getCurrentTime } from '../src/tools.ts'; // 只允许服务发现时间工具
import { serveStdio } from '../src/stdio.ts'; // 被测标准输入输出服务

const cases = [ // 两种入口共用协议流程
  ['默认服务可审批、恢复会话、取消并退出', false], // 保留原始调用方式
  ['注入系统提示、注册表和审批通道后可中断待审批请求', true], // 验证宿主配置
] as const; // 固定用例名称和开关类型
for (const [name, injected] of cases) test(name, { timeout: 5000 }, async t => { // 超时可发现审批死锁
  useStream(t, !injected); // 默认入口走流式，注入入口走非流式
  const systemPrompt = '你只能使用时钟查询时间。'; // 验证宿主自定义提示
  const approvals = new ApprovalChannel(); // 由宿主持有审批通道
  const registry = createToolRegistry([getCurrentTime], { approval: approvals.ask }); // 限制可用工具集合
  const input = new PassThrough(), output = new PassThrough(); // 避免占用进程标准流
  const lines = createInterface({ input: output }); // 客户端按行读取
  const iterator = lines[Symbol.asyncIterator](); // 保留提前到达的响应
  const next = async () => JSON.parse((await iterator.next()).value!); // 解析服务的下一条输出
  const send = (id: number, method: string, params = {}) => input.write(JSON.stringify({ id, method, params }) + '\n'); // 向服务写入指令
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 当工具结果返回时才回答
    const req = JSON.parse(String(init.body)); // 读取请求
    if (injected) { // 注入模式不能混入默认工具或其他系统提示
      assert.deepEqual(req.messages[0], { role: 'system', content: systemPrompt }); // 系统提示位于首条消息
      assert.deepEqual(req.tools, registry.tools); // 模型只看到宿主注册的工具
    } // 每轮请求都要使用相同配置
    const expected = req.messages.length === 2 ? { type: 'function', function: { name: 'get_current_time' } } : undefined; // 后续轮次不沿用工具选择
    assert.deepEqual(req.tool_choice, expected); // 客户端参数传到了模型请求
    const call = { index: 0, id: 't', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 模拟查时间
    const last = req.messages.at(-1); // 获取当前轮次的输入
    const message = last.role === 'tool' ? { content: last.content } : { tool_calls: [call], content: null }; // 原样回显工具执行结果
    return modelResponse(req.stream, message); // 兼容两种模型响应
  }); // 完成模型配置
  const options = injected ? { systemPrompt, registry, approvals } : {}; // 旧入口仍可使用默认配置
  const service = serveStdio({ cfg, input, output, dir: dirname(testSession(t).file), ...options }); // 启动异步读取
  send(1, 'prompt', { message: '时间', tool: 'get_current_time' }); // 等待审批
  const { approvalId } = await next(); // 获取一次性编号
  send(2, 'approval', { approvalId: 'bad', outcome: 'allow' }); // 发送无效编号
  assert.match((await next()).error, /审批编号/); // 保留真正待审批项
  send(3, 'approval', { approvalId, outcome: 'allow' }); // 正确批准工具调用
  assert.equal((await next()).result, 'accepted'); // 收到审批确认
  const { result } = await next(); // 获取最终结果
  assert.match(result.text, /^\d{4}-\d{2}-\d{2}T.*Z$/); // 审批后确实执行了时钟工具并回填结果
  send(4, 'prompt', { message: '再查', sessionId: result.sessionId }); // 恢复已有会话
  assert.equal((await next()).method, 'approval'); // 第二次仍需审批
  send(5, 'cancel', { requestId: 4 }); // 待审批期间取消
  assert.equal((await next()).result, 'cancelled'); // 收到取消确认
  assert.equal((await next()).error, '已取消'); // 原始请求也有终态
  if (injected) { // 注入的审批通道在取消后应能再次工作
    send(6, 'prompt', { message: '最后一次', sessionId: result.sessionId }); // 进入新的待审批状态
    assert.equal((await next()).method, 'approval'); // 此次不回复审批决定
  } // 分别验证空闲关闭和待审批关闭
  send(7, 'shutdown'); // 发送正常退出指令
  if (injected) assert.deepEqual(await next(), { id: 6, error: '已取消' }); // 退出先释放待审批请求
  assert.equal((await next()).result, 'shutdown'); // 收到关闭确认
  await service; // 释放服务
  lines.close(); // 释放客户端读取器
}); // 协议测试完成
