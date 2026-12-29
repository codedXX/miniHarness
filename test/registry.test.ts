import test from 'node:test'; // 测试工具执行管线
import assert from 'node:assert/strict'; // 核对错误和执行次数
import { createRegistry, serialApproval } from '../src/registry.ts'; // 注册表与串行审批
import { builtinPlugins, install, type Plugin } from '../src/tools.ts'; // 插件与内置工具
import type { Call } from '../src/llm.ts'; // 复用调用协议

const call: Call = { id: 'a', type: 'function', function: { name: 'sleep_ms', arguments: '{"ms":100}' } }; // 合法等待请求
test('插件按依赖加载并拒绝冲突', () => { // 在启动时发现非法配置
  const order: string[] = []; // 记录安装顺序
  const plugin = (name: string, ...dependsOn: string[]): Plugin => ({ name, dependsOn, setup: () => order.push(name) }); // 生成测试插件
  const load = (...plugins: Plugin[]) => install(plugins, () => {}); // 只检查依赖
  load(plugin('b', 'a'), plugin('a')); // 依赖后声明也应先装
  assert.deepEqual(order, ['a', 'b']); // 验证拓扑顺序
  assert.throws(() => load(plugin('a'), plugin('a')), /重名/); // 拦截同名插件
  assert.throws(() => load(plugin('a', 'b')), /缺少/); // 拦截缺失依赖
  assert.throws(() => load(plugin('a', 'b'), plugin('b', 'a')), /循环/); // 拦截循环依赖
  assert.throws(() => createRegistry([...builtinPlugins, { ...builtinPlugins[0], name: 'other' }], async () => true), /工具重名/); // 工具名独立校验
}); // 插件测试完成

test('参数校验先于审批，拒绝与超时反馈给模型，主动取消上抛', async () => { // 覆盖主要分支
  const ac = new AbortController(); // 控制执行中断
  let count = 0; // 记录审批次数
  const registry = createRegistry(builtinPlugins, async () => ++count > 1, 5); // 首次拒绝，第二次允许
  const invalid = { ...call, function: { ...call.function, arguments: '{"ms":-1}' } }; // 不符合参数范围
  assert.match(await registry.execute(invalid, ac.signal), /^error:/); // 未进入审批
  assert.equal(count, 0); // 无效参数不能打扰用户
  assert.match(await registry.execute(call, ac.signal), /拒绝/); // 首次合法调用被拒绝
  assert.match(await registry.execute(call, ac.signal), /^error:/); // 运行时间超过限制
  ac.abort(); // 模拟用户中止整轮
  await assert.rejects(registry.execute(call, ac.signal), { name: 'AbortError' }); // 不转为工具结果
}); // 管线测试完成

test('并行调用的审批不重叠', async () => { // 同一时刻只显示一个问题
  let busy = false; // 记录当前审批状态
  const approve = serialApproval(async () => { // 使用异步审批替身
    assert.equal(busy, false); // 前一项必须已经完成
    busy = true; // 占用审批通道
    await Promise.resolve(); // 允许其他调用排队
    busy = false; // 释放审批通道
    return true; // 同意本次调用
  }); // 审批替身准备完毕
  await Promise.all([call, call].map(item => approve(item, new AbortController().signal))); // 同时提交两个请求
}); // 串行审批测试完成
