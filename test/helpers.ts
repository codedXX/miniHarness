import { mkdtempSync, rmSync } from 'node:fs'; // 测试结束仅清理自己创建的临时目录
import { tmpdir } from 'node:os'; // 使用系统临时区
import { join } from 'node:path'; // 兼容不同平台
import type { TestContext } from 'node:test'; // 注册测试清理回调
import { openSession } from '../src/session.ts'; // 使用真实会话实现
import { builtinPlugins } from '../src/tools.ts'; // 离线测试只运行内置工具
import { createRegistry } from '../src/registry.ts'; // 使用真实参数校验

export function testSession(t: TestContext) { // 每个测试独占目录
  const dir = mkdtempSync(join(tmpdir(), 'mini-harness-')); // 分配唯一临时目录
  t.after(() => rmSync(dir, { recursive: true, force: true })); // 移除本次创建的测试数据
  return openSession('demo', dir); // 返回初始会话
} // 测试会话准备完成

export const registry = createRegistry(builtinPlugins, async () => true); // 测试明确授权内置工具
export const cfg = { baseUrl: '', model: 'mock', apiKey: 'test' }; // 统一离线模型配置

export function modelResponse(stream: boolean, message: object, pieces: object[] = [message]) { // 用同一条消息模拟两种响应
  if (!stream) return Response.json({ choices: [{ message }] }); // 普通模式一次性返回
  const events = pieces.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`); // 构造增量事件
  return new Response(events.join('') + 'data: [DONE]\n\n'); // 完整的流结束标记
} // 模型替身响应构造完成

export function useStream(t: TestContext, enabled: boolean) { // 在同一次测试中分别验证两种模型响应
  const previous = process.env.STREAM; // 保存进程原配置
  process.env.STREAM = enabled ? '1' : '0'; // 只改变当前用例
  t.after(() => { // 无论测试是否通过都恢复配置
    if (previous === undefined) delete process.env.STREAM; // 恢复环境变量缺省状态
    else process.env.STREAM = previous; // 保留调用者的原值
  }); // 登记清理函数
} // 模式切换结束
