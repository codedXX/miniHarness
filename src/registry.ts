import { Ajv, type ValidateFunction } from 'ajv'; // 编译工具参数的校验规则
import type { Call, Definition } from './llm.ts'; // 输入为模型声明的调用
import { install, type Plugin, type Tool } from './tools.ts'; // 由插件提供工具实现

export type Approval = (call: Call, signal: AbortSignal) => Promise<boolean>; // 审批可随用户请求取消
export function serialApproval(ask: Approval): Approval { // 同一客户端同时只弹出一个问题
  let tail = Promise.resolve(); // 初始没有待处理的审批
  return (call, signal) => { // 每次调用加入队尾
    const result = tail.then(() => { signal.throwIfAborted(); return ask(call, signal); }); // 等前一项结束再询问
    tail = result.then(() => {}, () => {}); // 单次失败不能阻塞后续审批
    return result; // 只等待自己的决定
  }; // 返回排队函数
} // 串行审批封装结束

type Entry = { tool: Tool, validate: ValidateFunction }; // 预编译校验器避免每次重建
export function createRegistry(plugins: Plugin[], approve: Approval, timeoutMs = 30000) { // 每个智能体使用独立注册表
  const ajv = new Ajv({ strict: false }); // 允许扩展描述字段
  const byName = new Map<string, Entry>(); // 按工具名查找实现
  const definitions: Definition[] = []; // 仅公开模型可见字段
  install(plugins, tool => { // 注册插件提供的工具
    if (byName.has(tool.name)) throw new Error('工具重名 ' + tool.name); // 避免覆盖已有权限
    byName.set(tool.name, { tool, validate: ajv.compile(tool.parameters) }); // 启动时检查参数结构
    const { run, ...definition } = tool; // 排除执行代码
    definitions.push(definition); // 收集模型声明
  }); // 所有工具已就绪

  async function execute(call: Call, signal: AbortSignal): Promise<string> { // 统一调度入口
    const { name, arguments: raw } = call.function; // 保留原始参数供审批使用
    let entry: Entry | undefined; // 查找阶段填充
    let args: Record<string, unknown>; // 解析阶段填充
    const steps = [ // 每个阶段失败都立即停止
      () => { // 按名称查找工具
        entry = byName.get(name); // 限定在已注册集合内
        if (!entry) throw new Error('未知工具，可用工具 ' + [...byName.keys()].join(', ')); // 帮助模型修正名称
      }, // 查找完成
      () => { args = JSON.parse(raw); }, // 解析完整参数
      () => { // 执行结构校验
        if (!entry!.validate(args)) throw new Error(ajv.errorsText(entry!.validate.errors)); // 报告具体不匹配的字段
      }, // 校验完成
      async () => { // 合法请求才需要用户处理
        if (!await approve(call, signal)) throw new Error('用户拒绝执行 ' + name); // 拒绝结果交给模型
      }, // 审批完成
    ]; // 执行前的处理管线
    try { // 将工具失败转换成可供模型读取的结果
      for (const step of steps) { signal.throwIfAborted(); await step(); } // 顺序执行所有前置检查
      signal.throwIfAborted(); // 审批期间可能已取消
      const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]); // 执行时间不包括审批
      const stopped = new Promise<never>((_, reject) => { // 不配合取消的工具也不能阻塞调用方
        limit.addEventListener('abort', () => reject(limit.reason), { once: true }); // 传播中断原因
      }); // 已建立超时保护
      return await Promise.race([entry!.tool.run(args!, limit), stopped]); // 允许工具主动释放资源
    } catch (error) { // 普通错误允许模型纠正
      signal.throwIfAborted(); // 主动取消必须结束整轮
      return 'error: ' + (error instanceof Error ? error.message : String(error)); // 统一错误格式
    } // 调用处理结束
  } // 执行入口结束
  return { execute, tools: definitions.map(fn => ({ type: 'function', function: fn })) }; // 分别提供执行与声明接口
} // 注册表构建结束

export type Registry = ReturnType<typeof createRegistry>; // 复用实际注册表类型
