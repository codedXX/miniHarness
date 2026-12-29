import { createToolRegistry, type Registry, type Approval } from './registry.ts'; // 容器默认拥有独立的工具注册表
import type { Tool } from './tools.ts'; // 工具实现由各插件提供

export type Plugin = { // 插件只声明身份、依赖和初始化逻辑
  name: string; // 插件名独立于工具名
  dependencies?: readonly string[]; // 必须先初始化的插件
  setup(ctx: { registerTool: Registry['register'], registry: Registry }): void; // 通过上下文注册或查询工具
}; // 插件接口定义结束

export function createPluginContainer(plugins: readonly Plugin[], registry: Registry = createToolRegistry()) { // 支持传入已有注册表
  const byName = new Map(plugins.map(plugin => [plugin.name, plugin])); // 通过名称查找依赖
  let order: string[] | undefined; // 成功启动后保存实际注册顺序

  function start() { // 先检查整张依赖图，再执行插件代码
    if (order) return; // 重复启动不重复注册
    if (byName.size !== plugins.length) throw new Error('插件重名'); // 防止同名插件被覆盖
    const visiting = new Set<string>(); // 标记当前递归路径
    const ready = new Set<string>(); // 按依赖完成顺序去重
    function visit(name: string) { // 深度优先检查前置插件
      if (ready.has(name)) return; // 共享依赖只处理一次
      const plugin = byName.get(name); // 查找声明的依赖
      if (!plugin) throw new Error('缺少插件 ' + name); // 指出缺失的插件名
      if (visiting.has(name)) throw new Error('循环依赖 ' + name); // 路径中重遇同一插件形成环
      visiting.add(name); // 进入当前插件的依赖链
      plugin.dependencies?.forEach(visit); // 先处理所有上游插件
      visiting.delete(name); // 离开当前递归路径
      ready.add(name); // 保证依赖排在使用方之前
    } // 单个插件的依赖检查结束
    for (const name of byName.keys()) visit(name); // 无依赖关系时保留声明顺序

    const undo: (() => void)[] = []; // 仅记录本次启动新增工具的注销函数
    const registerTool = (tool: Tool) => { // 使用注册表完成工具校验
      const unregister = registry.register(tool); // 取得该工具的注销入口
      if (!order) undo.push(unregister); // 仅启动期间需要回滚
      return unregister; // 插件也可自行注销工具
    }; // 注册入口准备完成
    const view: Registry = Object.create(registry); // 继承动态工具清单和宿主的查询、执行方法
    view.register = registerTool; // 插件的两个注册入口共用同一份撤销记录
    try { // 依赖检查全部通过后才开始注册
      for (const name of ready) byName.get(name)!.setup({ registerTool, registry: view }); // 按拓扑顺序初始化
      order = [...ready]; // 全部成功后标记容器已启动
      undo.length = 0; // 子智能体长期持有视图时不保留启动期回调
    } catch (error) { // 防止部分注册影响下一次启动
      for (const unregister of undo.reverse()) unregister(); // 按注册逆序撤销本批工具
      throw error; // 保留原始初始化错误
    } // 插件启动结束
  } // 容器启动入口结束

  return { // 向调用方提供容器状态和工具访问入口
    start, registry, size: byName.size, // 插件数量与工具数量分别统计
    names: () => [...(order ?? byName.keys())], // 启动前按声明顺序，启动后按注册顺序返回副本
    tools: (): Tool[] => registry.list(), // 每次读取当前仍在注册表中的工具
  }; // 容器接口定义结束
} // 插件容器创建完成

export function createRegistry(plugins: readonly Plugin[], approval: Approval, timeoutMs = 30000, log?: (line: string) => void) { // 为应用启动一个插件容器
  const registry = createToolRegistry([], { approval, timeoutMs }); // 宿主负责选择审批方式
  const container = createPluginContainer(plugins, registry); // 插件和工具注册表使用同一份工具
  container.start(); // 先检查再注册
  const tools = container.tools(); // 获取可见工具清单
  log?.(`[plugins] ${container.size} 个插件：${container.names().join(', ')}`); // 仅终端入口打印插件
  log?.(`[tools] ${tools.length} 个工具：${tools.map(tool => tool.name).join(', ')}`); // 协议模式不混入日志
  return registry; // 主循环通过注册表执行
} // 应用工具环境就绪
