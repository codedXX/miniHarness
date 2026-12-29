import test, { type TestContext } from 'node:test'; // 独立验证每种终端交互
import assert from 'node:assert/strict'; // 检查输入顺序和中断状态
import { once } from 'node:events'; // 等待取消信号到达
import { createInterface } from 'node:readline/promises'; // 使用真实的行读取器
import { PassThrough } from 'node:stream'; // 用内存流代替用户终端
import { setImmediate } from 'node:timers/promises'; // 等待事件循环处理完输入
import { repl } from '../src/repl.ts'; // 复用交互入口

function terminal(t: TestContext) { // 每个测试使用独立的输入和输出
  const input = new PassThrough(), output = new PassThrough(); // 不读写真实终端
  const rl = createInterface({ input, output, terminal: false }); // 通过事件直接模拟中断按键
  t.after(() => { rl.close(); input.destroy(); output.destroy(); }); // 断言失败时也释放流
  return { input, output, rl }; // 暴露测试需要的终端对象
} // 终端准备完成

test('请求中按 Ctrl-C 只取消本轮，下一轮使用新信号', { timeout: 3000 }, async t => { // 等待明确的请求起点
  const { input, output, rl } = terminal(t); // 建立独立会话
  const started = Promise.withResolvers<AbortSignal>(); // 避免在请求开始前发出中断
  const questions: string[] = []; // 记录实际提交的问题
  let nextAborted: boolean | undefined; // 把断言留在交互循环的错误处理之外
  const done = repl(rl, async (text, signal) => { // 模拟可取消的模型请求
    questions.push(text); // 检查退出命令不会被提交给模型
    if (questions.length === 1) { // 让第一轮停在等待状态
      started.resolve(signal); // 通知测试可以发送中断
      await once(signal, 'abort'); // 模拟网络请求收到取消
      signal.throwIfAborted(); // 模拟请求抛出中断异常
    } // 第一轮结束
    nextAborted = signal.aborted; // 记录后续请求开始时的信号状态
  }, '', output); // 启用多轮模式
  input.write('第一轮\n'); // 发起请求
  const first = await started.promise; // 确认第一轮尚在处理中
  rl.emit('SIGINT'); // 模拟用户按 Ctrl-C
  assert.equal(first.aborted, true); // 中断必须传到请求层
  await setImmediate(); // 等待交互循环回到空闲状态
  input.write('第二轮\n/exit\n'); // 继续提问并正常退出
  await done; // 等待交互循环结束
  assert.deepEqual(questions, ['第一轮', '第二轮']); // 中断没有提前终止整个会话
  assert.equal(nextAborted, false); // 第二轮不能沿用已取消的信号
}); // 请求中断验证结束

test('空闲时第一次 Ctrl-C 保持会话，第二次退出', { timeout: 3000 }, async t => { // 不依赖提示文案
  const { output, rl } = terminal(t); // 创建空闲终端
  let closed = false; // 通过关闭事件判断终端状态
  rl.once('close', () => { closed = true; }); // 记录实际退出时机
  const done = repl(rl, async () => assert.fail('空闲时不应发起请求'), '', output); // 等待用户输入
  rl.emit('SIGINT'); // 第一次只确认退出意图
  await setImmediate(); // 允许异步关闭事件完成
  assert.equal(closed, false); // 会话仍可用
  rl.emit('SIGINT'); // 紧接着第二次确认
  await done; // 交互循环应主动结束
  assert.equal(closed, true); // 行读取器已经关闭
}); // 空闲中断验证结束

test('空行和 /exit 不触发模型，退出无需关闭输入流', { timeout: 3000 }, async t => { // 验证显式退出命令
  const { input, output, rl } = terminal(t); // 创建终端
  const questions: string[] = []; // 收集实际问题
  const done = repl(rl, async text => questions.push(text), '', output); // 开始等待输入
  input.write('   \n/exit\n'); // 保持输入流打开以排除文件结束的影响
  await done; // 命令本身应结束循环
  assert.deepEqual(questions, []); // 没有调用模型
}); // 命令退出验证结束
