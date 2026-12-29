import { Ajv } from 'ajv'; // 编译并缓存工具参数校验器
import type { Call } from './llm.ts'; // 传给审批通道的调用记录
import type { Tool } from './tools.ts'; // 每步只操作当前工具

export type Approval = (call: Call, signal: AbortSignal) => Promise<boolean>; // 允许调用者实现终端或协议审批
export type ToolCallContext = { // 每次调用都创建自己的上下文，避免并发串用参数
  name: string; // 请求的工具名
  rawArgs: string; // 原始参数用于审批展示
  callId: string; // 保留调用编号
  signal: AbortSignal; // 用户可中断整个执行流程
  tool?: Tool; // 查找后才可访问实现
  parsed?: unknown; // 解析后尚未通过结构校验
  args?: Record<string, unknown>; // 仅校验通过后填入
  output?: string; // 工具执行结果
}; // 上下文定义结束
export type ToolStep = (ctx: ToolCallContext) => void | Promise<void>; // 一个步骤只承担一项职责

export function lookupStep(byName: ReadonlyMap<string, Tool>): ToolStep { // 第一步，查找工具实现
  return ctx => { // 按当前注册状态查找
    ctx.tool = byName.get(ctx.name); // 支持运行中注销
    if (!ctx.tool) { // 返回可用工具帮助模型纠正名称
      const available = [...byName.keys()].join(', ') || '(none)'; // 空表也给出提示
      throw new Error(`未知工具 "${ctx.name}"，可用工具 ${available}`); // 中止后续步骤
    } // 查找完成
  }; // 返回查找步骤
} // 工具查找结束

export function parseStep(): ToolStep { // 第二步，还原 JSON 参数
  return ctx => { // 保留原始字符串供审批
    const { rawArgs } = ctx; // 读取本次调用的参数
    const text = rawArgs.trim() === '' ? '{}' : rawArgs.trim(); // 原文的无参兼容处理
    try { // 解析错误不能触发审批
      ctx.parsed = JSON.parse(text); // 只解析一次
    } catch { // 统一报告错误位置
      throw new Error(`工具 ${ctx.name} 的参数不是合法 JSON`); // 允许模型重新传参
    } // 参数解析结束
  }; // 返回解析步骤
} // 参数解析完成

export function validateStep(ajv: Ajv): ToolStep { // 第三步，按工具声明校验
  return ctx => { // 复用注册时编译的校验器
    if (!ctx.tool) throw new Error('尚未查找工具'); // 防止错误的步骤顺序
    const validate = ajv.compile<Record<string, unknown>>(ctx.tool.parameters); // 相同结构对象命中缓存
    if (!validate(ctx.parsed)) throw new Error(ajv.errorsText(validate.errors)); // 具体字段错误反馈给模型
    ctx.args = ctx.parsed; // 通过校验才可交给工具
  }; // 返回校验步骤
} // 校验定义结束

export function approvalStep(askSerially: Approval | undefined, requiresApproval: (name: string) => boolean): ToolStep { // 第四步，审批
  return async ctx => { // 只有校验成功才会执行
    if (!askSerially || !requiresApproval(ctx.name)) return; // 由调用方决定哪些工具需要审批
    const fn = { name: ctx.name, arguments: ctx.rawArgs }; // 展示模型提供的原始请求
    const accepted = await askSerially({ id: ctx.callId, type: 'function', function: fn }, ctx.signal); // 等待用户决定
    if (!accepted) throw new Error('用户拒绝执行 ' + ctx.name); // 将拒绝原因回填给模型
  }; // 返回审批步骤
} // 审批定义结束

export function timeoutStep(timeoutMs: number): ToolStep { // 第五步，计时并执行工具
  return async ctx => { // 审批耗时不占用工具的执行预算
    const { tool, args, signal } = ctx; // 获取前置步骤的输出
    if (!tool || !args) throw new Error('工具或参数尚未就绪'); // 缺少前置步骤时禁止运行
    const deadline = new AbortController(); // 工具完成后可单独撤销计时
    const limit = AbortSignal.any([signal, deadline.signal]); // 合并用户取消和工具超时
    const stopped = Promise.withResolvers<never>(); // 工具忽略信号时仍能解除等待
    const onAbort = () => stopped.reject(limit.reason); // 保留中断原因
    limit.addEventListener('abort', onAbort, { once: true }); // 先监听再执行工具
    const expire = () => deadline.abort(new DOMException('工具执行超时', 'TimeoutError')); // 通知工具释放资源
    const timer = setTimeout(expire, tool.timeoutMs ?? timeoutMs); // 保持事件循环直到工具完成或超时
    try { // 同步抛错和异步失败也必须释放计时器
      ctx.output = await Promise.race([tool.run(args, limit), stopped.promise]); // 同时等待结果和中断
    } finally { // 不让已结束的调用继续占用资源
      clearTimeout(timer); // 正常结束后不再触发超时
      limit.removeEventListener('abort', onAbort); // 清除本次调用的监听
    } // 执行资源释放完成
  }; // 返回执行步骤
} // 超时步骤定义结束

export async function runPipeline(steps: readonly ToolStep[], ctx: ToolCallContext): Promise<string> { // 按注册顺序执行
  try { // 任一阶段失败都立即终止
    for (const step of steps) { // 各步骤可独立组合
      ctx.signal.throwIfAborted(); // 取消后不再继续
      await step(ctx); // 后续步骤读取前一步的结果
    } // 所有步骤已完成
    if (ctx.output === undefined) throw new Error('工具没有返回结果'); // 缺少结果不能冒充成功
    return ctx.output; // 交给模型继续决策
  } catch (error) { // 普通失败转换为工具输出
    ctx.signal.throwIfAborted(); // 用户取消必须结束整轮
    return 'error: ' + (error instanceof Error ? error.message : String(error)); // 后续可由模型重试
  } // 异常处理完成
} // 管线执行结束
