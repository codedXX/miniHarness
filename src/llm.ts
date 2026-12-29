export type Call = { id: string, type: 'function', function: { name: string, arguments: string } }; // 调用编号关联后续工具结果
export type Definition = { name: string, description: string, parameters: Record<string, unknown> }; // 对模型公开的工具描述
export type Message = { role: 'system' | 'user' | 'assistant' | 'tool', content: string | null, tool_calls?: Call[], tool_call_id?: string }; // 支持模型仅请求工具
type Fragment = { index: number, id?: string, function?: Partial<Call['function']> }; // 增量片段按序号归并
export type Config = { baseUrl: string, apiKey: string, model: string }; // 模型服务配置
type Request = { messages: Message[], tools?: { type: string, function: Definition }[], signal?: AbortSignal }; // 中断信号仅在本地使用
type Chunk = { choices: { delta: { content?: string, tool_calls?: Fragment[] } }[], usage?: { total_tokens: number } }; // 末片可能只含用量

export function config(): Config { // 从环境变量读取连接配置
  const { OPENAI_BASE_URL = 'https://api.openai.com/v1', OPENAI_API_KEY, OPENAI_MODEL } = process.env; // 默认使用兼容接口地址
  if (!OPENAI_API_KEY || !OPENAI_MODEL) throw new Error('请设置 OPENAI_API_KEY 和 OPENAI_MODEL'); // 避免发送无效请求
  return { baseUrl: OPENAI_BASE_URL.replace(/\/+$/, ''), apiKey: OPENAI_API_KEY, model: OPENAI_MODEL }; // 统一地址末尾
} // 配置读取结束

async function request({ signal, ...wire }: Request, cfg: Config, stream: boolean) { // 两种响应方式共用请求逻辑
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, { // 调用聊天补全接口
    method: 'POST', // 用请求体发送对话
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` }, // 设置鉴权和编码
    body: JSON.stringify({ ...wire, model: cfg.model, stream, stream_options: stream ? { include_usage: true } : undefined }), // 仅流式请求附加用量选项
    signal, // 支持取消正在读取的响应
  }); // 等待服务返回响应头
  if (!res.ok) throw new Error(`模型请求失败 HTTP ${res.status}`); // 避免打印含敏感内容的响应体
  return res; // 交给对应解析器
} // 请求封装结束

export async function chat(req: Request, cfg: Config): Promise<Message> { // 一次性获取完整回复
  const res = await request(req, cfg, false); // 禁用流式输出
  const data = await res.json() as { choices: { message: Message }[] }; // 声明普通响应的消息结构
  return data.choices[0].message; // 只取首个候选答案
} // 非流式对话结束

export async function* parseSse(body: ReadableStream<Uint8Array>) { // 按事件边界还原数据
  let buffer = ''; // 保存尚未收到空行的部分
  const decoder = new TextDecoder(); // 跨分片保留未解码的汉字字节
  for await (const bytes of body) { // 顺序读取网络分片
    buffer += decoder.decode(bytes, { stream: true }); // 增量解码
    const events = buffer.split(/\r?\n\r?\n/); // 同时支持两种换行符
    buffer = events.pop()!; // 留下最后一个未完成的事件
    for (const event of events) { // 一个分片可以包含多个事件
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()); // 忽略心跳和事件元数据
      if (data.length) yield data.join('\n'); // 按顺序合并多行数据
    } // 完成本批事件
  } // 结束网络读取
} // 事件解析结束

export async function* streamChat(req: Request, cfg: Config): AsyncGenerator<Chunk> { // 流式返回模型增量
  const res = await request(req, cfg, true); // 请求事件流
  if (!res.body) throw new Error('模型未返回响应流'); // 拒绝空响应
  for await (const data of parseSse(res.body)) { // 按完整事件处理
    if (data === '[DONE]') return; // 正常结束标记
    yield JSON.parse(data) as Chunk; // 保留用量和正文等字段
  } // 缺少结束标记时不能保存残缺回答
  throw new Error('模型响应流意外中断'); // 将断流告知调用方
} // 流式对话结束

function assistantMessage(content: string | null, calls: Call[] = []): Message { // 两种响应共用调用完整性检查
  const ids = new Set<string>(); // 不同工具结果必须能唯一匹配
  for (const call of calls) { // 在写入日志或执行前拒绝异常响应
    if (typeof call?.id !== 'string' || !call.id.trim() || ids.has(call.id)) throw new Error('工具调用编号缺失或重复'); // 避免重复副作用
    if (call.type !== 'function' || !call.function?.name || typeof call.function.arguments !== 'string') throw new Error('工具调用格式无效'); // 参数内容由注册表校验
    ids.add(call.id); // 记录本轮已见编号
  } // 调用结构检查完成
  return { role: 'assistant', content, ...(calls.length && { tool_calls: calls }) }; // 不附加空工具字段
} // 统一生成助手消息

export async function reply(req: Request, cfg: Config, write: (text: string) => void): Promise<Message> { // 统一两种模式的消息结构
  if (process.env.STREAM === '0') { // 直接使用完整消息
    const message = await chat(req, cfg); // 获取正文或工具请求
    if (message.content) write(message.content); // 正文可以为空
    return assistantMessage(message.content ?? null, message.tool_calls ?? []); // 只保留对话字段
  } // 流式响应需要手动拼接
  const calls = new Map<number, Call>(); // 按调用序号收集参数
  let content = ''; // 累积正文
  for await (const chunk of streamChat(req, cfg)) { // 逐片读取
    const delta = chunk.choices[0]?.delta; // 用量片可能没有增量
    if (delta?.content) { content += delta.content; write(delta.content); } // 同步显示并保存正文
    for (const part of delta?.tool_calls ?? []) { // 同一片可以含多个工具
      if (!Number.isSafeInteger(part.index) || part.index < 0) throw new Error('工具分片序号无效'); // 防止异常序号写入数组
      const call: Call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }; // 首片初始化
      calls.set(part.index, call); // 允许各工具交错送达
      if (part.id) call.id = part.id; // 编号通常只在第一片出现
      call.function.name += part.function?.name ?? ''; // 拼接函数名
      call.function.arguments += part.function?.arguments ?? ''; // 等所有片段到齐后再解析
    } // 完成本片调用合并
  } // 完整消息已就绪
  const ordered = Array.from({ length: calls.size }, (_, index) => calls.get(index)!); // 恢复连续顺序，缺片由统一校验拦截
  return assistantMessage(content, ordered); // 发送前校验所有编号
} // 响应归并结束
