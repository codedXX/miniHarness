import type { Extensions } from './mcp.ts'; // 可选的外部工具与说明
import { ApprovalChannel } from './approvals.ts'; // 工具审批与通信协议独立
import { createInterface } from 'node:readline'; // 每行解析一个协议对象
import type { Registry } from './registry.ts'; // 接收宿主已经初始化的工具表
import { createAgentRegistry } from './subagent.ts'; // 协议模式同样支持委派
import { openSession } from './session.ts'; // 允许客户端指定会话
import { runTurn, type Options } from './turn.ts'; // 复用用户轮次处理

export type ServeOptions = { // 输入输出由宿主提供
  input: NodeJS.ReadableStream; // 一行一个请求
  output: NodeJS.WritableStream; // 一行一个响应
  cfg: Options['cfg']; // 模型连接配置
  registry?: Registry; // 可注入已启动的工具注册表
  systemPrompt?: string; // 宿主自定义的系统提示
  approvals?: ApprovalChannel; // 与注册表共用的审批通道
  dir?: string; // 可隔离会话存储目录
  extensions?: Extensions; // 可选的 MCP 配置
}; // 服务配置结束

type Id = string | number; // 客户端为每条指令指定编号
export async function serveStdio(options: ServeOptions): Promise<void> { // 第 8 章的标准通信入口
  const { input, output, cfg, dir, extensions, systemPrompt } = options; // 协议层不依赖进程全局对象
  const approvals = options.approvals ?? new ApprovalChannel(); // 支持直接启动内置服务
  const registry = options.registry ?? createAgentRegistry(cfg, approvals.ask, extensions, dir); // 注入时直接复用
  const lines = createInterface({ input, crlfDelay: Infinity }); // 支持不同系统行尾
  const send = (data: object) => output.write(JSON.stringify(data) + '\n'); // 标准输出只写协议帧
  let active: { id: Id, ac: AbortController } | undefined; // 记录可取消的当前请求
  let task: Promise<void> | undefined; // 退出前等待回滚完成
  approvals.onRequest = request => send({ id: active?.id, method: 'approval', ...request }); // 关联当前提问与待审批项

  async function handle(line: string): Promise<boolean> { // 返回是否继续读取下一行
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
        return false; // 不再接收新问题
      } else if (msg.method === 'cancel') { // 仅取消指定问题
        if (!active || params.requestId !== active.id) throw new Error('请求不存在'); // 拒绝过期取消
        active.ac.abort(); // 传播到模型、工具和审批
        send({ id, result: 'cancelled' }); // 确认接收
      } else if (msg.method === 'approval') { // 客户端提交审批决定
        approvals.respond(params.approvalId, params.outcome); // 校验编号并解除等待
        send({ id, result: 'accepted' }); // 确认已收到决定
      } else if (msg.method === 'prompt') { // 开始新的提问
        if (active) throw new Error('已有请求正在运行'); // 防止同一日志并发写入
        if (typeof params.message !== 'string' || !params.message.trim()) throw new Error('问题不能为空'); // 验证输入
        if (params.sessionId !== undefined && typeof params.sessionId !== 'string') throw new Error('会话编号无效'); // 限定编号类型
        const session = openSession(params.sessionId, dir); // 新建或恢复指定会话
        const ac = new AbortController(); // 独立管理本轮生命周期
        active = { id: msg.id, ac }; // 在启动前登记取消入口
        task = runTurn(session, params.message, { // 按当前会话调度任务
          cfg, registry, system: systemPrompt, requiredTool: params.tool, instructions: extensions?.instructions, // 工具选择仅作用于本次提问
          signal: ac.signal, write: () => {}, // 不混入终端输出
        }).then( // 只发送最终回答
          text => { active = undefined; send({ id, result: { sessionId: session.id, text } }); }, // 返回恢复所需编号
          error => { active = undefined; send({ id, error: ac.signal.aborted ? '已取消' : String(error) }); }, // 返回结构化错误
        ); // 不阻塞后续审批消息
      } else throw new Error('未知方法'); // 提醒调用者检查协议
    } catch (error) { send({ id, error: String(error) }); } // 格式错误可继续接收下一行
    return true; // 继续接收提问或控制消息
  } // 单行处理结束

  try { // 问题在后台执行，读取循环仍可处理审批和中断
    for await (const line of lines) { // 按顺序处理控制帧
      if (!await handle(line)) break; // 收到关闭指令
    } // 输入流结束
  } finally { // 异常断开也要释放审批和输入通道
    approvals.close(); // 不让未决审批阻塞退出
    lines.close(); // 解除输入监听
    await task; // 等待最后一个请求完成或回滚
  } // 释放完成
} // 标准输入输出服务退出
