import { Ajv } from 'ajv'; // 在注册阶段检查参数结构
import type { Call } from './llm.ts'; // 兼容已有的调用对象
import type { Tool } from './tools.ts'; // 仅注册本地可执行的工具
import { lookupStep, parseStep, validateStep, approvalStep, timeoutStep, runPipeline } from './pipeline.ts'; // 原文的五个步骤
import type { Approval, ToolCallContext, ToolStep } from './pipeline.ts'; // 管线只暴露必要类型
export type { Approval }; // 供终端和服务入口共用

const queues = new WeakMap<Approval, Promise<void>>(); // 同一审批通道下的主子注册表共用队列
export function serialApproval(ask: Approval): Approval { // 同一客户端同时只弹出一个问题
  return (call, signal) => { // 每次调用加入队尾
    const tail = queues.get(ask) ?? Promise.resolve(); // 读取该通道的上一次决定
    const result = tail.then(() => { signal.throwIfAborted(); return ask(call, signal); }); // 等前一项结束再询问
    queues.set(ask, result.then(() => {}, () => {})); // 单次失败不能阻塞后续审批
    return result; // 只等待自己的决定
  }; // 返回排队函数
} // 串行审批封装结束

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/; // 与模型函数名的字符范围保持一致
export type ToolRegistryOptions = { // 策略由宿主提供
  approval?: Approval; // 终端或外部客户端的审批通道
  requiresApproval?: (name: string) => boolean; // 默认所有工具都需要审批
  timeoutMs?: number; // 默认执行时间上限
}; // 注册表配置结束

export function createToolRegistry(tools: readonly Tool[] = [], options: ToolRegistryOptions = {}) { // 每个智能体独立注册
  const byName = new Map<string, Tool>(); // 工具名唯一对应一个实现
  const ajv = new Ajv({ strict: false }); // 支持服务提供的扩展参数描述
  const register = (tool: Tool): (() => void) => { // 返回当前注册对应的注销函数
    if (!NAME_PATTERN.test(tool.name)) throw new Error('工具名无效 ' + tool.name); // 模型收到前先检查格式
    if (byName.has(tool.name)) throw new Error('工具重名 ' + tool.name); // 不允许覆盖已存在的工具
    ajv.compile(tool.parameters); // 启动时发现不合法的参数声明
    byName.set(tool.name, tool); // 保存已通过检查的工具
    let active = true; // 防止旧的注销函数删除重新注册的对象
    return () => { // 只移除本次注册的实现
      if (active) byName.delete(tool.name); // 仅首次注销生效
      active = false; // 以后调用此函数不再修改注册表
    }; // 注销函数结束
  }; // 单个工具注册完成
  tools.forEach(register); // 初始化静态工具列表

  const { approval, requiresApproval = () => true, timeoutMs = 30000 } = options; // 原文示例默认逐项审批
  const askSerially = approval && serialApproval(approval); // 并行调用排队询问
  const steps: ToolStep[] = [ // 执行顺序集中在一处声明
    lookupStep(byName), // 查找名称
    parseStep(), // 解析 JSON
    validateStep(ajv), // 检查参数
    approvalStep(askSerially, requiresApproval), // 获取批准
    timeoutStep(timeoutMs), // 有限时间内执行
  ]; // 管线只构建一次

  function execute(name: string, rawArgs: string, signal?: AbortSignal): Promise<string>; // 原文按工具名调用
  function execute(call: Call, signal: AbortSignal): Promise<string>; // 主循环还需保存真实调用编号
  function execute(input: string | Call, raw: string | AbortSignal, signal?: AbortSignal) { // 两种入口使用相同管线
    const ctx: ToolCallContext = { // 每次调用只准备原始输入
      name: typeof input === 'string' ? input : input.function.name, // 工具名
      rawArgs: typeof input === 'string' ? String(raw) : input.function.arguments, // 未解析的参数
      callId: typeof input === 'string' ? '' : input.id, // 直接调用时没有模型编号
      signal: typeof raw === 'string' ? signal ?? new AbortController().signal : raw, // 未指定时创建独立信号
    }; // 后续字段由步骤填充
    return runPipeline(steps, ctx); // 执行和错误处理交给管线
  } // 调用入口结束

  const list = () => [...byName.values()]; // 返回最新注册表的快照
  return { // 本地实现和模型可见声明分开
    register, list, execute, timeoutMs, // 子注册表可继承父级工具时限
    get tools() { // 注销后下一次读取不会包含旧工具
      return list().map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })); // 只传协议字段
    }, // 工具声明生成结束
  }; // 注册表接口结束
} // 注册表创建完成

export type Registry = ReturnType<typeof createToolRegistry>; // 工具容器与智能体使用同一接口
