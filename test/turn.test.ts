import test from 'node:test'; // 验证多轮会话
import assert from 'node:assert/strict'; // 比对消息序列
import { createRegistry } from '../src/registry.ts'; // 验证指定工具时仍经审批
import { builtinPlugins } from '../src/tools.ts'; // 使用真实的本地时钟
import { runTurn } from '../src/turn.ts'; // 引入单轮执行逻辑
import { readMessages } from '../src/session.ts'; // 核对磁盘重建消息
import { cfg, modelResponse, testSession, registry, useStream } from './helpers.ts'; // 独立的临时会话

test('第二轮能看到历史，取消的第三轮不进入历史', async t => { // 不依赖真实模型
  const session = testSession(t); // 初始会话为空
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 检查每轮发出的历史
    const req = JSON.parse(String(init.body)); // 读取应用层消息
    assert.deepEqual(req.messages.slice(1), readMessages(session)); // 本轮之前的问答完整保留
    return modelResponse(req.stream, { content: '收到' }); // 用固定回复验证历史
  }); // 自动还原请求函数
  const ac = new AbortController(); // 控制测试取消时机
  const ask = (text: string) => runTurn(session, text, { registry, cfg, signal: ac.signal, write: () => {} }); // 静默执行提问
  await ask('我叫小明'); // 写入第一轮
  await ask('我叫什么'); // 携带第一轮消息
  ac.abort(); // 模拟用户取消
  await assert.rejects(ask('取消'), { name: 'AbortError' }); // 中断向外传递
  assert.deepEqual(readMessages(session).map(m => m.content), ['我叫小明', '收到', '我叫什么', '收到']); // 确认没有半轮残留
}); // 多轮测试结束

for (const stream of [false, true]) { // 一次测试命令覆盖两种协议
  test(`${stream ? '流式' : '非流式'}首轮指定工具，后续按原编号回填并恢复自动选择`, async t => { // 模型回显真实工具结果
    useStream(t, stream); // 不依赖外部运行配置
    const session = testSession(t); // 独立测试日志
    const name = 'get_current_time'; // 仅批准真实时间工具
    const approve = t.mock.fn(async () => true); // 统计审批次数
    const registry = createRegistry(builtinPlugins, approve); // 复用生产执行管线
    const call = { id: 't1', type: 'function', function: { name, arguments: '{}' } }; // 非流式调用不含分片序号
    const http = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { // 逐次核对请求体
      const req = JSON.parse(String(init.body)); // 读取线上使用的序列化格式
      assert.equal(req.stream, stream); // 不依赖外部环境选择模式
      assert.equal('stream_options' in req, stream); // 普通请求不能发送流式选项
      assert.equal('requiredTool' in req, false); // 内部参数不能混入协议
      if (req.messages.length === 2) { // 首次提问
        assert.deepEqual(req.tool_choice, { type: 'function', function: { name } }); // 明确指定工具名
        const definition = req.tools[0]; // 检查模型实际收到的工具清单
        assert.equal(definition.type, 'function'); // 声明为函数工具
        assert.equal(definition.function.name, name); // 同时传入工具定义
        assert.deepEqual(definition.function.parameters, { type: 'object', properties: {}, required: [] }); // 无参声明与原文一致
        assert.equal('run' in definition.function, false); // 不把本地实现发送给模型
        if (!stream) return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }] }); // 普通响应
        const pieces = [ // 验证跨片参数拼接
          { tool_calls: [{ ...call, index: 0, function: { name, arguments: '{' } }] }, // 首片含调用编号
          { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, // 后续片仅补参数
        ]; // 流式调用片段结束
        return modelResponse(true, {}, pieces); // 模拟真实分片
      } // 核对回填请求
      assert.equal('tool_choice' in req, false); // 避免重复强制调用
      assert.deepEqual(req.messages[2].tool_calls, [call]); // 两种模式重建相同工具请求
      const result = req.messages[3]; // 实际工具执行结果
      assert.equal(result.role, 'tool'); // 角色正确
      assert.equal(result.tool_call_id, call.id); // 结果严格配对
      assert.equal(new Date(result.content).toISOString(), result.content); // 时钟确实返回标准时间
      return modelResponse(stream, { content: result.content }); // 回显实际结果
    }); // 模型替身结束
    const result = await runTurn(session, '几点', { registry, cfg, requiredTool: name, signal: new AbortController().signal, write: () => {} }); // 进入真实循环
    const history = readMessages(session); // 重放工具调用链
    assert.equal(http.mock.callCount(), 2); // 恰好两次模型请求
    assert.equal(approve.mock.callCount(), 1); // 按名称指定不能跳过审批
    assert.equal(result, history[2].content); // 最终答案与工具结果一致
    assert.equal(history[3].content, result); // 日志没有丢失最终回复
  }); // 两轮工具链路验证完成
} // 两种协议测试结束

test('异常工具编号在执行和持久化之前被拒绝', async t => { // 包含缺失分片和重复调用
  const session = testSession(t); // 只写入可恢复的事件
  const call = { index: 1, id: 'dup', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }; // 缺少序号零
  const execute = t.mock.method(registry, 'execute'); // 观察是否提前执行
  for (const calls of [[call], [{ ...call, index: 0 }, call]]) { // 第二组两个调用编号相同
    const delta = { tool_calls: calls }; // 模拟流式片段
    const message = { content: null, tool_calls: calls.length === 1 ? [null] : calls }; // 对应非流式异常
    const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => modelResponse(JSON.parse(String(init.body)).stream, message, [delta])); // 构造异常调用
    await assert.rejects(runTurn(session, '问题', { cfg, registry, signal: new AbortController().signal, write: () => {} }), /编号/); // 及时拒绝
    mock.mock.restore(); // 下一组使用独立响应
  } // 遍历异常情况结束
  assert.equal(execute.mock.callCount(), 0); // 工具没有产生副作用
  assert.deepEqual(readMessages(session), []); // 取消记录可正常重放
}); // 异常调用回归检查结束

test('接口忽略指定工具或返回不同工具时不执行、不输出、不保留半轮', async t => { // 防止纯文本冒充工具调用
  const session = testSession(t); // 使用隔离会话
  const execute = t.mock.method(registry, 'execute'); // 观察是否产生副作用
  const write = t.mock.fn(); // 观察不可信的正文是否提前显示
  const ask = (requiredTool: string) => runTurn(session, '时间', { registry, cfg, requiredTool, signal: new AbortController().signal, write }); // 触发明确选择
  const call = { index: 0, id: 'other', type: 'function', function: { name: 'sleep_ms', arguments: '{"ms":1}' } }; // 未指定的候选工具
  const replies = [{ content: '未调用工具' }, { tool_calls: [call] }]; // 接口返回意外结果
  const http = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => modelResponse(JSON.parse(String(init.body)).stream, replies.shift()!)); // 模拟不遵守选择的接口
  await assert.rejects(ask('unknown'), /未注册/); // 未知名称不能发送
  assert.equal(http.mock.callCount(), 0); // 本地检查不消耗模型请求
  for (let i = 0; i < 2; i++) await assert.rejects(ask('get_current_time'), /未按要求/); // 两种错误均可观察
  assert.equal(execute.mock.callCount(), 0); // 不执行额外调用
  assert.equal(write.mock.callCount(), 0); // 不把未验证的回答展示为结果
  assert.deepEqual(readMessages(session), []); // 残轮回滚
}); // 异常选择测试结束
