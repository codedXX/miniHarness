import { setTimeout as sleep } from 'node:timers/promises'; // 等待工具支持随时取消
import type { Definition } from './llm.ts'; // 区分声明和执行代码

export type Tool = Definition & { run: (args: Record<string, unknown>, signal: AbortSignal) => string | Promise<string> }; // 工具执行约定
const tools: Tool[] = [ // 内置工具清单
  { // 获取系统时钟
    name: 'get_current_time', // 模型调用名
    description: '获取当前时间，返回 ISO 8601 字符串', // 告知模型返回格式
    parameters: { type: 'object', properties: {}, additionalProperties: false }, // 无需入参
    run: () => new Date().toISOString(), // 使用本机当前时间
  }, // 时间工具结束
  { // 演示多个工具同时执行
    name: 'sleep_ms', // 模型使用的等待工具名
    description: '等待指定毫秒数后返回等待时长', // 明确时间单位
    parameters: { // 参数必须是指定范围内的整数
      type: 'object', required: ['ms'], additionalProperties: false, // 拒绝多余参数
      properties: { ms: { type: 'integer', minimum: 0, maximum: 30000 } }, // 限制最长等待
    }, // 参数定义结束
    run: async ({ ms }, signal) => { // 中断直接传递到计时器
      await sleep(Number(ms), undefined, { signal }); // 异步等待不占用主线程
      return String(ms); // 返回约定的毫秒数
    }, // 等待完成
  }, // 等待工具结束
]; // 清单结束

export type Plugin = { name: string, dependsOn?: string[], setup: (ctx: { registerTool: (tool: Tool) => void }) => void }; // 插件按依赖注册工具
export const builtinPlugins: Plugin[] = tools.map(tool => ({ // 将内置工具封装为独立插件
  name: 'builtin.' + tool.name, // 区分插件名与调用名
  setup: ctx => ctx.registerTool(tool), // 注册时保留原工具定义
})); // 内置插件准备完成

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
