type SseEvent = { event?: string, data: string }; // 一个事件可由多个数据行组成

function parseEvent(block: string): SseEvent | undefined { // 只处理已完整收到的事件
  let event: string | undefined; // 未指定类型时沿用原文的默认值
  const lines: string[] = []; // 收集同一事件的所有数据行
  for (const line of block.split(/\r?\n/)) { // 同时支持两种常见换行符
    if (line.startsWith('event:')) event = line.slice(6).trim(); // 提取事件类型
    if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, '')); // 只去掉分隔用的一个空格
  } // 注释和心跳不属于事件正文
  if (lines.length) return { event, data: lines.join('\n') }; // 按发送顺序恢复多行数据
} // 单个事件解析完成

export async function* parseSse(body: ReadableStream<Uint8Array>) { // 网络分片和事件边界彼此独立
  const decoder = new TextDecoder(); // 保留尚未收齐的汉字字节
  let buffer = ''; // 缓存最后一个未完成事件
  for await (const bytes of body) { // 顺序读取响应字节
    buffer += decoder.decode(bytes, { stream: true }); // 增量解码
    const blocks = buffer.split(/\r?\n\r?\n/); // 用空行分隔完整事件
    buffer = blocks.pop()!; // 最后一段留给下一批字节
    for (const block of blocks) { // 同一分片可以携带多个事件
      const ev = parseEvent(block); // 还原事件结构
      if (ev) yield ev; // 跳过纯心跳
    } // 完成本批事件
  } // 连接结束时不提交缺少分隔符的半个事件
} // 字节流解析结束
