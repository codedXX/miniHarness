import type { Extensions } from './mcp.ts'; // 可选的外部工具与说明
import { randomUUID } from 'node:crypto'; // 审批编号与请求编号独立
import { createInterface } from 'node:readline'; // 每行解析一个协议对象
import { serialApproval } from './registry.ts'; // 协议复用工具审批管线
import { createAgentRegistry } from './subagent.ts'; // 协议模式同样支持委派
import { openSession } from './session.ts'; // 允许客户端指定会话
import { runTurn, type Options } from './turn.ts'; // 复用用户轮次处理

type Port = { input: NodeJS.ReadableStream, output: NodeJS.WritableStream, cfg: Options['cfg'], dir?: string, extensions?: Extensions }; // 通道可替换为测试流
type Id = string | number; // 调用方生成请求编号
export async function serveStdio({ input, output, cfg, dir, extensions }: Port) { // 单个连接同时处理一个问题
  const lines = createInterface({ input, crlfDelay: Infinity }); // 支持不同系统行尾
  const send = (data: object) => output.write(JSON.stringify(data) + '\n'); // 标准输出只写协议帧
  let active: { id: Id, ac: AbortController } | undefined; // 记录可取消的当前请求
  let task: Promise<void> | undefined; // 退出前等待回滚完成
  let pending: { approvalId: string, resolve: (ok: boolean) => void } | undefined; // 当前待批准的操作
  let closed = false; // 输入结束后不再等待审批
  const approve = serialApproval(async (call, signal) => { // 同时只暴露一项待审批调用
    if (closed) return false; // 客户端断开不能代表同意
    const approvalId = randomUUID(); // 防止旧决定误用到新调用
    const { promise, resolve } = Promise.withResolvers<boolean>(); // 等待读取循环接收决定
    pending = { approvalId, resolve }; // 先登记再发送消息
    const cancel = () => resolve(false); // 取消时解除等待
    signal.addEventListener('abort', cancel, { once: true }); // 监听本轮中断
    send({ id: active?.id, method: 'approval', approvalId, name: call.function.name, arguments: call.function.arguments }); // 发送工具名称和参数
    try { return await promise; } finally { // 决定抵达或中断后清理
      signal.removeEventListener('abort', cancel); // 不影响之后的审批
      pending = undefined; // 释放当前槽位
    } // 审批处理完成
  }); // 审批通道就绪
  const registry = createAgentRegistry(cfg, approve, extensions, dir); // 服务使用相同的插件注册机制
  for await (const line of lines) { // 处理问题期间继续读控制消息
    let id: Id | null = null; // 解析失败时返回空编号
    try { // 单条错误不关闭服务
      const msg = JSON.parse(line); // 解析控制帧
      if (!['string', 'number'].includes(typeof msg?.id)) throw new Error('缺少请求编号'); // 所有请求都要有编号
      id = msg.id; // 错误回复也使用原始编号
      const params = msg.params ?? {}; // 无参数方法可省略该字段
      if (msg.method === 'shutdown') { // 停止接受请求
        active?.ac.abort(); // 先中断正在执行的任务
        await task; // 等待取消记录落盘
        send({ id, result: 'shutdown' }); // 告知调用端可安全退出
        break; // 关闭行读取器
      } else if (msg.method === 'cancel') { // 仅取消指定问题
        if (!active || params.requestId !== active.id) throw new Error('请求不存在'); // 拒绝过期取消
        active.ac.abort(); // 传播到模型、工具和审批
        send({ id, result: 'cancelled' }); // 确认接收
      } else if (msg.method === 'approval') { // 客户端提交审批决定
        if (!pending || pending.approvalId !== params.approvalId) throw new Error('审批编号无效'); // 防止跨请求审批
        if (!['allow', 'deny'].includes(params.outcome)) throw new Error('审批决定无效'); // 不猜测客户端意图
        pending.resolve(params.outcome === 'allow'); // 解除等待
        pending = undefined; // 禁止重复提交
        send({ id, result: 'accepted' }); // 确认已收到决定
      } else if (msg.method === 'prompt') { // 开始新的提问
        if (active) throw new Error('已有请求正在运行'); // 防止同一日志并发写入
        if (typeof params.message !== 'string' || !params.message.trim()) throw new Error('问题不能为空'); // 验证输入
        if (params.sessionId !== undefined && typeof params.sessionId !== 'string') throw new Error('会话编号无效'); // 限定编号类型
        const session = openSession(params.sessionId, dir); // 新建或恢复指定会话
        const ac = new AbortController(); // 独立管理本轮生命周期
        active = { id: msg.id, ac }; // 在启动前登记取消入口
        task = runTurn(session, params.message, { // 按当前会话调度任务
          cfg, registry, requiredTool: params.tool, instructions: extensions?.instructions, // 工具选择仅作用于本次提问
          signal: ac.signal, write: () => {}, // 不混入终端输出
        }).then( // 只发送最终回答
          text => { active = undefined; send({ id, result: { sessionId: session.id, text } }); }, // 返回恢复所需编号
          error => { active = undefined; send({ id, error: ac.signal.aborted ? '已取消' : String(error) }); }, // 返回结构化错误
        ); // 不阻塞后续审批消息
      } else throw new Error('未知方法'); // 提醒调用者检查协议
    } catch (error) { send({ id, error: String(error) }); } // 格式错误可继续接收下一行
  } // 输入结束或显式退出
  closed = true; // 停止请求新审批
  pending?.resolve(false); // 不让未决审批阻塞退出
  await task; // 允许管道输入结束前的普通请求完成
} // 标准输入输出服务退出
