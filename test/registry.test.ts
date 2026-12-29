import test from 'node:test'; // 测试工具执行管线
import assert from 'node:assert/strict'; // 核对错误和执行次数
import { createToolRegistry, serialApproval } from '../src/registry.ts'; // 注册表与串行审批
import { createRegistry, createPluginContainer, type Plugin } from '../src/plugins.ts'; // 通过容器加载插件
import { builtinPlugins, getCurrentTime } from '../src/tools.ts'; // 复用内置工具和插件
import type { Call } from '../src/llm.ts'; // 复用调用协议

const call: Call = { id: 'a', type: 'function', function: { name: 'sleep_ms', arguments: '{"ms":100}' } }; // 合法等待请求
test('插件按依赖加载并拒绝冲突', () => { // 在启动时发现非法配置
  const order: string[] = []; // 记录安装顺序
  const plugin = (name: string, ...dependencies: string[]): Plugin => ({ name, dependencies, setup: () => order.push(name) }); // 生成测试插件
  const load = (...plugins: Plugin[]) => createPluginContainer(plugins).start(); // 通过实际入口验证依赖
  load(plugin('b', 'a'), plugin('a')); // 依赖后声明也应先装
  assert.deepEqual(order, ['a', 'b']); // 验证拓扑顺序
  assert.throws(() => load(plugin('a'), plugin('a')), /重名/); // 拦截同名插件
  assert.throws(() => load(plugin('a', 'b')), /缺少/); // 拦截缺失依赖
  assert.throws(() => load(plugin('a', 'b'), plugin('b', 'a')), /循环/); // 拦截循环依赖
  assert.throws(() => createRegistry([...builtinPlugins, { ...builtinPlugins[0], name: 'other' }], async () => true), /工具重名/); // 工具名独立校验
}); // 插件测试完成

test('重复启动容器只注册一份内置工具', () => { // 插件名和工具名分别对外公开
  const container = createPluginContainer(builtinPlugins); // 使用内置插件
  container.start(); // 初始化工具
  container.start(); // 再次启动不重复安装
  assert.equal(container.size, 2); // 按插件计数
  assert.deepEqual(container.names(), ['builtin.time', 'builtin.sleep']); // 保留独立插件的顺序
  assert.deepEqual(container.tools().map(tool => tool.name), ['get_current_time', 'sleep_ms']); // 仅返回已安装工具
}); // 容器测试完成

test('插件启动失败时撤销两个入口的注册，保留原有工具', () => { // 支持在同一注册表重试启动
  const host = createToolRegistry([getCurrentTime]); // 宿主工具不参与本次回滚
  let fail = true; // 首次初始化主动失败
  const container = createPluginContainer([{ name: 'demo', setup({ registerTool, registry }) { // 同一插件使用两种注册路径
    registerTool({ ...getCurrentTime, name: 'a' }); // 通过便捷入口注册
    registry.register({ ...getCurrentTime, name: 'b' }); // 通过注册表视图注册
    assert.deepEqual(registry.tools, host.tools); // 动态声明随注册立即变化
    assert.equal(registry.list().length, 3); // 子任务可见全部工具
    if (fail) throw new Error('启动失败'); // 检验失败后的注册状态
  } }], host); // 容器使用已有注册表
  assert.throws(container.start, /启动失败/); // 抛出原始错误
  assert.deepEqual(host.list(), [getCurrentTime]); // 两项新增工具都已注销
  fail = false; // 允许再次启动
  container.start(); // 原有注册不应造成重名
  assert.equal(host.tools.length, 3); // 两条路径都成功恢复
}); // 插件回滚检查完成

test('注册和注销同步更新本地工具与模型声明', async () => { // 直接使用工具注册表
  const registry = createToolRegistry(); // 初始没有工具或审批策略
  for (const name of ['', ' ', 'bad name']) assert.throws(() => registry.register({ ...getCurrentTime, name })); // 拒绝空名和空格
  const unregister = registry.register(getCurrentTime); // 取得对应注销函数
  assert.throws(() => registry.register(getCurrentTime), /重名/); // 禁止覆盖已有工具
  assert.deepEqual(registry.list(), [getCurrentTime]); // 本地保留执行函数
  const { name, description, parameters } = getCurrentTime; // 只允许协议字段发给模型
  assert.deepEqual(registry.tools, [{ type: 'function', function: { name, description, parameters } }]); // 不泄露实现
  assert.match(await registry.execute(name, '  '), /^\d{4}-/); // 空白参数按空对象处理
  unregister(); // 动态卸载工具
  const removeAgain = registry.register(getCurrentTime); // 重用同一工具实现
  unregister(); // 老的注销函数必须幂等
  assert.equal(registry.tools.length, 1); // 新注册不能被老函数撤销
  removeAgain(); // 正常注销新注册
  assert.deepEqual(registry.list(), []); // 本地列表同步清空
  assert.deepEqual(registry.tools, []); // 模型不能再看到工具
  assert.match(await registry.execute(name, '{}'), /^error:/); // 已注销工具不可执行
}); // 注册表测试完成

test('按工具名称选择审批范围', async t => { // 同一注册表包含两种策略
  const approval = t.mock.fn(async () => false); // 所有发起的审批都拒绝
  const guarded = { ...getCurrentTime, name: 'guarded' }; // 使用相同实现隔离策略差异
  const registry = createToolRegistry([getCurrentTime, guarded], { approval, requiresApproval: name => name === guarded.name }); // 只审批指定工具
  assert.match(await registry.execute(getCurrentTime.name, '{}'), /^\d{4}-/); // 豁免工具可正常执行
  assert.match(await registry.execute(guarded.name, '{}'), /拒绝/); // 受限工具遵从审批决定
  assert.equal(approval.mock.callCount(), 1); // 没有多余的审批
}); // 策略验证完成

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

test('工具没有活跃句柄且忽略中断时仍按时返回错误', async () => { // 未决的 Promise 本身不会维持事件循环
  const hanging = { ...getCurrentTime, run: () => new Promise<string>(() => {}) }; // 不启动任何计时器或网络连接
  const registry = createToolRegistry([hanging], { timeoutMs: 10 }); // 只有执行管线的计时器能唤醒进程
  assert.match(await registry.execute(hanging.name, '{}'), /^error: .*超时/); // 将超时原因回传给模型
}); // 无句柄工具检查完成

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
