import test from 'node:test'; // 启动真实命令行进程进行离线验证
import assert from 'node:assert/strict'; // 比较网络和终端结果
import { createServer } from 'node:http'; // 使用仅监听回环地址的模拟模型服务
import { execFile } from 'node:child_process'; // 直接启动当前 Node 运行时
import { dirname, resolve } from 'node:path'; // 分开项目路径与临时工作目录
import { promisify } from 'node:util'; // 等待子进程退出
import { once } from 'node:events'; // 等待本地端口可用
import { testSession, modelResponse } from './helpers.ts'; // 复用临时目录和模型响应

test('命令行通过 HTTP 连续启动两次并恢复中文问答', { timeout: 15000 }, async t => { // 不接触用户的真实配置
  const cwd = dirname(testSession(t).file); // 工作目录内没有私有配置
  const requests: string[] = []; // 记录服务收到的路径和历史规模
  const server = createServer(async (req, res) => { // 模拟模型接口
    let body = ''; // 汇集请求正文
    for await (const part of req.setEncoding('utf8')) body += part; // 按字符解码
    const { messages, stream } = JSON.parse(body); // 检查上下文
    requests.push(`${req.url} ${messages.length}`); // 两次请求应共享同一份历史
    const response = modelResponse(stream, { content: messages[1].content }); // 回显第一轮的问题
    res.end(await response.text()); // 发送真实网络响应
  }); // 本地服务创建完成
  server.listen(0, '127.0.0.1'); // 由系统分配空闲端口
  t.after(() => { server.close(); }); // 结束测试后释放端口
  await once(server, 'listening'); // 确认服务可接收连接
  const address = server.address(); // 获取实际端口
  assert.ok(address && typeof address === 'object'); // 确认使用网络地址
  const env = { OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`, OPENAI_MODEL: 'mock', OPENAI_API_KEY: 'test', SESSION_ID: 'cli' }; // 只注入测试配置
  const run = (STREAM: string, ...args: string[]) => promisify(execFile)(process.execPath, [resolve('src/cli.ts'), ...args], { cwd, env: { ...env, STREAM }, timeout: 6000 }); // 以新进程提问
  assert.equal((await run('1', '我叫小明')).stdout.trim(), '我叫小明'); // 流式输出中文
  assert.equal((await run('0', '我是谁')).stdout.trim(), '我叫小明'); // 非流式进程恢复旧历史
  assert.deepEqual(requests, ['/v1/chat/completions 2', '/v1/chat/completions 4']); // 核对接口路径和消息数
  await assert.rejects(run('0', '--tool', 'get_current_time', '时间'), /未按要求/); // 服务只回显文本时命令必须失败
}); // 进程级验证完成
