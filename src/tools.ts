import { setTimeout as sleep } from 'node:timers/promises'; // 等待工具支持随时取消
import type { Definition } from './llm.ts'; // 区分声明和执行代码

export type Tool = Definition & { // 声明用于模型，执行函数只留在本地
  run: (args: Record<string, unknown>, signal: AbortSignal) => string | Promise<string>; // 所有工具均可响应用户取消
}; // 工具类型结束

export const getCurrentTime: Tool = { // 原文第 4 章的无参工具
  name: 'get_current_time', // 模型请求的函数名
  description: '获取当前时间，返回 ISO 8601 字符串', // 结果使用带时区的标准格式
  parameters: { type: 'object', properties: {}, required: [] }, // 无必填参数
  run: () => new Date().toISOString(), // 运行时读取系统时钟
}; // 时间工具结束

export const sleepMs: Tool = { // 用于观察同轮工具的并行执行
  name: 'sleep_ms', // 工具名称带上时间单位
  description: '等待指定毫秒数后返回等待的毫秒数。用于观察多个工具是否并行执行', // 告知模型工具用途
  parameters: { // 用 JSON Schema 描述入参
    type: 'object', // 以对象传递参数
    properties: { ms: { type: 'number', description: '要等待的毫秒数', minimum: 0, maximum: 30000 } }, // 保留超时范围保护
    required: ['ms'], // 必须提供等待时间
  }, // 参数声明结束
  run: async (args, signal) => { // 在原文基础上支持用户取消
    const ms = Number(args['ms'] ?? 0); // 读取等待时长
    await sleep(ms, undefined, { signal }); // 使用可中断的计时器
    return String(ms); // 将结果作为文本交还模型
  }, // 等待执行结束
}; // 等待工具结束

export type Plugin = { name: string, dependsOn?: string[], setup: (ctx: { registerTool: (tool: Tool) => void }) => void }; // 插件按依赖注册工具
export const builtinPlugins: Plugin[] = [ // 每个插件负责注册自己的工具
  { // 时间插件
    name: 'builtin.time', // 插件名称与工具名称相互独立
    setup(ctx) { // 初始化时注册
      ctx.registerTool(getCurrentTime); // 向容器提供时钟能力
    }, // 注册完成
  }, // 时间插件结束
  { // 等待插件
    name: 'builtin.sleep', // 标注内置来源
    setup(ctx) { // 由容器调用
      ctx.registerTool(sleepMs); // 提供可中断的等待能力
    }, // 注册完成
  }, // 等待插件结束
]; // 内置工具插件清单结束

export function install(plugins: Plugin[], registerTool: (tool: Tool) => void) { // 依赖优先初始化插件
  const byName = new Map(plugins.map(plugin => [plugin.name, plugin])); // 支持按名称查找依赖
  if (byName.size !== plugins.length) throw new Error('插件重名'); // 禁止静默覆盖
  const visiting = new Set<string>(); // 当前递归路径
  const ready = new Set<string>(); // 已初始化的插件
  function visit(name: string) { // 深度优先遍历依赖
    if (ready.has(name)) return; // 同一依赖只加载一次
    const plugin = byName.get(name); // 读取目标插件
    if (!plugin) throw new Error('缺少插件 ' + name); // 报告依赖缺失
    if (visiting.has(name)) throw new Error('循环依赖 ' + name); // 当前路径重复到达同一插件
    visiting.add(name); // 开始解析依赖
    plugin.dependsOn?.forEach(visit); // 确保前置插件已就绪
    visiting.delete(name); // 离开递归路径
    ready.add(name); // 保存拓扑顺序
  } // 依赖检查完成
  byName.forEach(plugin => visit(plugin.name)); // 启动前检查完整依赖图
  ready.forEach(name => byName.get(name)!.setup({ registerTool })); // 按依赖顺序注册
} // 插件初始化完成
