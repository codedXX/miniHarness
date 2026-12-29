export type Call = { id: string, type: 'function', function: { name: string, arguments: string } }; // 调用编号关联后续工具结果
export type Definition = { name: string, description: string, parameters: Record<string, unknown> }; // 对模型公开的工具描述
export type Message = { role: 'system' | 'user' | 'assistant' | 'tool', content: string | null, tool_calls?: Call[], tool_call_id?: string }; // 支持模型仅请求工具
type Fragment = { index: number, id?: string, function?: Partial<Call['function']> }; // 增量片段按序号归并
export type Config = { baseUrl: string, apiKey: string, model: string }; // 模型服务配置
type Request = { // 仅在调用者明确要求时指定工具
  messages: Message[], tools?: { type: string, function: Definition }[], // 发送给模型的对话与工具声明
  requiredTool?: string, signal?: AbortSignal, // 工具选择转换为协议字段，中断信号仅供本地使用
}; // 请求参数结束
type Delta = { content?: string, tool_calls?: Fragment[], function_call?: unknown }; // 区分分片调用与旧版协议
type Chunk = { choices: { delta?: Delta, finish_reason?: string | null }[], usage?: { total_tokens: number } }; // 最后一片可能只含用量

export function config(): Config { // 从环境变量读取连接配置
  const { OPENAI_BASE_URL = 'https://api.openai.com/v1', OPENAI_API_KEY, OPENAI_MODEL } = process.env; // 默认使用兼容接口地址
  if (!OPENAI_API_KEY || !OPENAI_MODEL) throw new Error('请设置 OPENAI_API_KEY 和 OPENAI_MODEL'); // 避免发送无效请求
  return { baseUrl: OPENAI_BASE_URL.replace(/\/+$/, ''), apiKey: OPENAI_API_KEY, model: OPENAI_MODEL }; // 统一地址末尾
} // 配置读取结束

async function request({ signal, requiredTool, ...wire }: Request, cfg: Config, stream: boolean) { // 两种响应方式共用请求逻辑
  const tool_choice = requiredTool ? { type: 'function', function: { name: requiredTool } } : undefined; // 未指定时让模型自行决定
  const stream_options = stream ? { include_usage: true } : undefined; // 仅流式请求附加用量选项
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, { // 调用聊天补全接口
    method: 'POST', // 用请求体发送对话
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` }, // 设置鉴权和编码
    body: JSON.stringify({ ...wire, model: cfg.model, stream, stream_options, tool_choice }), // 省略未启用的选项
    signal, // 支持取消正在读取的响应
  }); // 等待服务返回响应头
  if (!res.ok) throw new Error(`模型请求失败 HTTP ${res.status}`); // 避免打印含敏感内容的响应体
  return res; // 交给对应解析器
} // 请求封装结束

export async function chat(req: Request, cfg: Config): Promise<Message> { // 一次性获取完整回复
  const res = await request(req, cfg, false); // 禁用流式输出
  const data = await res.json() as { choices?: { message?: Message & { function_call?: unknown }, finish_reason?: string }[] }; // 一次性响应结构
  const choice = data.choices?.[0]; // 只处理首个候选
  if (!choice?.message) throw new Error('模型响应缺少助手消息'); // 防止把空响应作为对话结束
  const { content, tool_calls, function_call } = choice.message; // 只使用对话协议字段
  if (function_call) throw new Error('不支持旧版 function_call，请使用 tool_calls'); // 避免把旧版调用当成正文
  return assistantMessage(content ?? null, tool_calls ?? [], choice.finish_reason, req.requiredTool); // 两种模式共用结束校验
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

function assistantMessage(content: string | null, calls: Call[], finish?: string, requiredTool?: string): Message { // 两种响应共用调用完整性检查
  if (finish && finish !== 'stop' && finish !== 'tool_calls') throw new Error(`模型未正常完成（${finish}）`); // 截断或过滤的调用不能执行
  if (!Array.isArray(calls) || (finish === 'tool_calls' && !calls.length)) throw new Error('模型未提供完整的工具调用'); // 禁止空调用冒充成功
  const ids = new Set<string>(); // 不同工具结果必须能唯一匹配
  for (const call of calls) { // 在写入日志或执行前拒绝异常响应
    if (typeof call?.id !== 'string' || !call.id.trim() || ids.has(call.id)) throw new Error('工具调用编号缺失或重复'); // 避免重复副作用
    const fn = call.function; // 参数内容稍后由注册表校验
    if (call.type !== 'function' || typeof fn?.name !== 'string' || !fn.name.trim() || typeof fn.arguments !== 'string') { // 先检查协议字段
      throw new Error('工具调用格式无效'); // 不执行不完整的工具请求
    } // 调用结构合法
    ids.add(call.id); // 记录本轮已见编号
  } // 调用结构检查完成
  if (requiredTool && (calls.length !== 1 || calls[0].function.name !== requiredTool)) { // 接口可能忽略指定工具
    throw new Error(`模型未按要求返回唯一的 ${requiredTool} 调用，本轮未执行工具`); // 不执行额外或替代调用
  } // 指定工具检查结束
  return { role: 'assistant', content, ...(calls.length && { tool_calls: calls }) }; // 不附加空工具字段
} // 统一生成助手消息

export async function reply(req: Request, cfg: Config, write: (text: string) => void): Promise<Message> { // 统一两种模式的消息结构
  if (process.env.STREAM === '0') { // 直接使用完整消息
    const message = await chat(req, cfg); // 获取正文或工具请求
    if (message.content && !req.requiredTool) write(message.content); // 指定工具时等执行结果回填后再显示正文
    return message; // 普通响应已完成校验
  } // 流式响应需要手动拼接
  const calls = new Map<number, Call>(); // 按调用序号收集参数
  let content = ''; // 累积正文
  let finish: string | undefined; // 用量分片不能覆盖之前的结束原因
  for await (const chunk of streamChat(req, cfg)) { // 逐片读取
    const choice = chunk.choices?.[0]; // 用量片可能没有增量
    finish = choice?.finish_reason ?? finish; // 保留实际结束原因
    const delta = choice?.delta; // 取本次增量
    if (delta?.function_call) throw new Error('不支持旧版 function_call，请使用 tool_calls'); // 不执行缺少编号的旧版调用
    if (delta?.content) { // 普通对话继续即时输出
      content += delta.content; // 保存完整正文
      if (!req.requiredTool) write(delta.content); // 不提前展示未经工具验证的答复
    } // 本次正文处理结束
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
  return assistantMessage(content, ordered, finish, req.requiredTool); // 发送前校验结束状态和所有编号
} // 响应归并结束
