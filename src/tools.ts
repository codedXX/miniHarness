import { setTimeout as sleep } from 'node:timers/promises'; // 等待工具支持随时取消
import type { Call, Definition } from './llm.ts'; // 区分声明和执行代码

export type Tool = Definition & { run: (args: Record<string, unknown>, signal: AbortSignal) => string | Promise<string> }; // 工具执行约定
export const tools: Tool[] = [ // 内置工具清单
  { // 获取系统时钟
    name: 'get_current_time', // 模型调用名
    description: '获取当前时间，返回 ISO 8601 字符串', // 告知模型返回格式
    parameters: { type: 'object', properties: {}, required: [] }, // 无需入参
    run: () => new Date().toISOString(), // 使用本机当前时间
  }, // 时间工具结束
  { // 演示多个工具同时执行
    name: 'sleep_ms', // 模型使用的等待工具名
    description: '等待指定毫秒数后返回等待时长', // 明确时间单位
    parameters: { type: 'object', properties: { ms: { type: 'integer', minimum: 0, maximum: 30000 } }, required: ['ms'] }, // 限制最长等待
    run: async ({ ms }, signal) => { // 中断直接传递到计时器
      if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > 30000) throw new Error('等待时长无效'); // 校验时间范围
      await sleep(ms, undefined, { signal }); // 异步等待不占用主线程
      return String(ms); // 返回约定的毫秒数
    }, // 等待完成
  }, // 等待工具结束
]; // 清单结束

export async function executeTool(call: Call, signal: AbortSignal) { // 根据模型请求调度工具
  const tool = tools.find(item => item.name === call.function.name); // 仅允许已声明的工具
  if (!tool) return 'error: 未知工具'; // 允许下一轮修正
  try { // 捕获参数和执行错误
    return await tool.run(JSON.parse(call.function.arguments), signal); // 解析完整参数再执行
  } catch (error) { // 失败也提供与编号配对的结果
    signal.throwIfAborted(); // 用户取消应终止整轮
    return 'error: ' + String(error); // 交给模型调整
  } // 错误处理结束
} // 工具执行结束
