import { setTimeout as sleep } from 'node:timers/promises'; // 模拟可中断的慢工具
import { Server } from '@modelcontextprotocol/sdk/server/index.js'; // 使用协议服务端处理握手和取消
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'; // 通过标准流通信
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'; // 对应工具调用和发现

const server = new Server({ name: 'mini-harness-demo', version: '1.0.0' }, { // 标识本地演示服务
  capabilities: { tools: {} }, // 只公开工具能力
  instructions: '演示工具提供回声、主动失败和延时，用于验证工具执行。', // 服务说明随握手发送
}); // 服务初始化完成
const tools = [ // 三个工具对应成功、失败与超时
  { name: 'echo', description: '回传输入文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }, // 回声工具
  { name: 'boom', description: '演示工具自报错误', inputSchema: { type: 'object', properties: {} } }, // 固定失败
  { name: 'slow', description: '等待指定毫秒数', inputSchema: { type: 'object', properties: { ms: { type: 'integer', minimum: 0 } }, required: ['ms'] } }, // 慢工具
]; // 演示清单结束
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools })); // 服务发现返回清单
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => { // 处理客户端调用
  const args = params.arguments ?? {}; // 无参数时使用空对象
  const result = (text: string, isError = false) => ({ isError, content: [{ type: 'text' as const, text }] }); // 统一文本回复
  if (params.name === 'echo') return result('echo:' + String(args.text)); // 回传原文
  if (params.name === 'boom') return result('boom failed on purpose', true); // 标记工具返回失败
  if (params.name !== 'slow') return result('未知工具', true); // 拒绝未注册方法
  await sleep(Number(args.ms), undefined, { signal }); // 收到取消通知即停止等待
  return result(`slept ${args.ms}ms`); // 返回等待时间
}); // 调用处理结束
await server.connect(new StdioServerTransport()); // 启动标准输入输出服务
