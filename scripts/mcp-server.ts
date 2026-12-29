import { createInterface } from 'node:readline'; // 每行读取一条协议消息

const INSTRUCTIONS = '演示工具提供回声、主动失败和延时，用于验证工具执行。'; // 握手时向客户端说明用途
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity }); // 兼容不同平台的换行
const sleeping = new Map<string | number, ReturnType<typeof setTimeout>>(); // 按请求编号管理未完成的等待

function send(message: object) { // 标准输出只写协议消息
  process.stdout.write(JSON.stringify(message) + '\n'); // 一行对应一个响应
} // 发送完成

const TOOLS = [ // 声明原文中的三个工具
  { // 回声工具
    name: 'echo', // 调用名称
    description: '把 text 原样回声返回', // 向模型解释回声功能
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, // 要求传入文本
  }, // 回声声明结束
  { // 主动失败工具
    name: 'boom', // 调用名称
    description: '总是失败，用来观察工具自报失败（isError）时模型看到什么', // 说明失败用途
    inputSchema: { type: 'object', properties: {} }, // 无需参数
  }, // 失败工具声明结束
  { // 延时工具
    name: 'slow', // 调用名称
    description: '先睡 ms 毫秒再返回，用来观察 MCP 自己的超时先于注册表超时', // 解释服务调用超时
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] }, // 要求传入毫秒数
  }, // 延时声明结束
]; // 工具清单结束

rl.on('line', (line: string) => { // 按行处理标准输入
  if (line.trim() === '') return; // 忽略空行

  let msg: { id?: string | number; method?: string; params?: Record<string, unknown> }; // 只解析用到的字段
  try { // 容忍损坏的输入
    msg = JSON.parse(line) as typeof msg; // 解析请求或通知
  } catch { // 本行不是有效的协议消息
    return; // 继续等待下一行
  } // 解析结束
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return; // 过滤非对象数据

  if (msg.method === 'initialize') { // 处理初始化握手
    send({ // 告知客户端服务能力
      jsonrpc: '2.0', // 指定协议封装版本
      id: msg.id, // 匹配原始请求
      result: { // 握手响应主体
        protocolVersion: '2025-06-18', // 协商演示服务使用的版本
        capabilities: { tools: {} }, // 仅支持工具
        serverInfo: { name: 'mini-harness-demo', version: '0.0.1' }, // 标识演示服务
        instructions: INSTRUCTIONS, // 提供注入系统提示的说明
      }, // 握手内容结束
    }); // 写入初始化结果
    return; // 握手已处理
  } // 握手分支结束

  if (msg.method === 'notifications/cancelled') { // 按通知取消指定请求
    const requestId = msg.params?.['requestId']; // 读取被取消的编号
    if (typeof requestId === 'string' || typeof requestId === 'number') { // 兼容数字和字符串编号
      const timer = sleeping.get(requestId); // 找到对应的慢工具
      if (timer !== undefined) clearTimeout(timer); // 停止定时器
      sleeping.delete(requestId); // 释放编号
    } // 取消处理结束
    return; // 通知无需响应
  } // 取消分支结束
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return; // 其余通知不应启动工具或收到响应

  if (msg.method === 'tools/list') { // 处理工具发现
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } }); // 返回完整工具清单
    return; // 清单已发送
  } // 发现分支结束

  if (msg.method === 'tools/call') { // 转发工具调用
    const name = msg.params?.['name']; // 获取工具名
    const args = msg.params?.['arguments']; // 读取传入参数
    const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}; // 无对象参数时使用空对象

    if (name === 'boom') { // 模拟工具自报失败
      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom failed on purpose' }] } }); // 返回失败标志和原因
      return; // 无需继续处理
    } // 失败分支结束

    if (name === 'slow') { // 模拟耗时操作
      const ms = Number(record['ms'] ?? 0); // 提取毫秒数
      const id = msg.id; // 异步回包使用原请求编号
      const timer = setTimeout(() => { // 延迟返回且不阻塞其他请求
        sleeping.delete(id); // 到期后释放记录
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `slept ${ms}ms` }] } }); // 返回实际请求的等待时长
      }, ms); // 指定延时
      sleeping.set(id, timer); // 登记定时器以便中途取消
      return; // 等待异步响应
    } // 延时分支结束

    if (name === 'echo') { // 处理回声
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo:${String(record['text'] ?? '')}` }] } }); // 原样返回文本并加回声前缀
      return; // 本次调用完成
    } // 回声分支结束

    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `unknown tool: ${String(name)}` } }); // 工具不存在时返回参数错误
    return; // 错误已发送
  } // 调用分支结束

  send({ jsonrpc: '2.0', id: msg.id, result: {} }); // 其他请求返回空结果
}); // 输入处理结束

rl.on('close', () => { // 客户端断开后不再返回延时结果
  for (const timer of sleeping.values()) clearTimeout(timer); // 避免长时间占用子进程
  sleeping.clear(); // 释放待处理请求
}); // 服务退出
