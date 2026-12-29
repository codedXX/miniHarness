import { randomUUID } from 'node:crypto'; // 审批编号独立于模型调用编号
import type { Approval } from './registry.ts'; // 复用工具管线的审批接口

type ApprovalRequest = { approvalId: string, name: string, arguments: string }; // 发给外部客户端的审批内容

export class ApprovalChannel { // 注册表已串行排队，通道只维护当前一项
  onRequest?: (request: ApprovalRequest) => void; // 通信层负责传递审批请求
  private pending?: { id: string, resolve: (approved: boolean) => void }; // 保存当前决定的回调

  ask: Approval = async (call, signal) => { // 可直接作为注册表的审批函数
    signal.throwIfAborted(); // 已取消的任务不再通知用户
    if (!this.onRequest) return false; // 通道未连接时不能代替用户同意
    if (this.pending) throw new Error('上一项审批尚未结束'); // 防止并发覆盖待审批项
    const approvalId = randomUUID(); // 每次审批独占一个编号
    const { promise, resolve } = Promise.withResolvers<boolean>(); // 由客户端或取消通知解除等待
    this.pending = { id: approvalId, resolve }; // 先登记再发送
    const cancel = () => resolve(false); // 中断时拒绝执行
    signal.addEventListener('abort', cancel, { once: true }); // 接收用户取消
    try { // 发送失败时也要解除监听
      this.onRequest({ approvalId, name: call.function.name, arguments: call.function.arguments }); // 只暴露审批所需字段
      return await promise; // 继续等待外部决定
    } finally { // 决定已返回或调用被取消
      signal.removeEventListener('abort', cancel); // 避免保留历史审批
      this.pending = undefined; // 释放审批位置
    } // 清理完成
  }; // 审批入口结束

  respond(approvalId: string, outcome: string) { // 接收外部决定
    if (!this.pending || this.pending.id !== approvalId) throw new Error('审批编号无效'); // 拒绝过期决定
    if (outcome !== 'allow' && outcome !== 'deny') throw new Error('审批决定无效'); // 只接受协议规定的结果
    this.pending.resolve(outcome === 'allow'); // 解除执行管线的等待
    this.pending = undefined; // 避免重复响应
  } // 决定处理结束

  close() { // 外部客户端断开连接
    this.onRequest = undefined; // 不再发出审批请求
    this.pending?.resolve(false); // 拒绝尚未决定的操作
  } // 通道关闭
} // 审批通道定义完成
