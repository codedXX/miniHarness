import { mkdtempSync, rmSync } from 'node:fs'; // 测试结束仅清理自己创建的临时目录
import { tmpdir } from 'node:os'; // 使用系统临时区
import { join } from 'node:path'; // 兼容不同平台
import type { TestContext } from 'node:test'; // 注册测试清理回调
import { openSession } from '../src/session.ts'; // 使用真实会话实现

export function testSession(t: TestContext) { // 每个测试独占目录
  const dir = mkdtempSync(join(tmpdir(), 'mini-harness-')); // 分配唯一临时目录
  t.after(() => rmSync(dir, { recursive: true, force: true })); // 移除本次创建的测试数据
  return openSession('demo', dir); // 返回初始会话
} // 测试会话准备完成
