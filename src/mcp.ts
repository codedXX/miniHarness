import { existsSync, readFileSync } from 'node:fs'; // 读取本地服务配置
import { Client } from '@modelcontextprotocol/sdk/client/index.js'; // 由客户端负责握手与协议消息
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js'; // 子进程传输
import type { Plugin } from './plugins.ts'; // 外部工具也按插件注册
import type { Tool } from './tools.ts'; // 复用本地注册接口

type ServerConfig = StdioServerParameters & { toolCallTimeoutMs?: number }; // 可独立设置服务超时
export type Extensions = { plugins: Plugin[], instructions: string }; // 两种入口共用的服务扩展
export async function connectMcp(file = 'mcp.json') { // 配置文件缺省时仅使用本地工具
  const servers: Record<string, ServerConfig> = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).mcpServers : {}; // 按服务名读取
  const clients: Client[] = []; // 记录所有需要回收的连接
  const plugins: Plugin[] = []; // 每个外部服务对应一个插件
  const notes: string[] = []; // 汇总服务说明
  const close = async () => { await Promise.allSettled(clients.map(client => client.close())); }; // 单个关闭失败不影响其余服务
  try { // 任一服务初始化失败时释放已启动进程
    for (const [name, { toolCallTimeoutMs: timeout = 5000, ...config }] of Object.entries(servers)) { // 分离调用超时与进程配置
      const client = new Client({ name: 'mini-harness', version: '1.0.0' }, { capabilities: {} }); // 每个服务单独连接
      clients.push(client); // 握手前登记便于异常清理
      await client.connect(new StdioClientTransport(config)); // 启动子进程并初始化
      const instructions = client.getInstructions(); // 读取服务级说明
      if (instructions) notes.push(`[MCP ${name}] ${instructions}`); // 标注说明的来源
      const tools: Tool[] = []; // 收集此服务的全部工具
      let cursor: string | undefined; // 支持分页发现
      do { // 至少读取第一页
        const page = await client.listTools({ cursor }); // 获取工具参数和描述
        for (const tool of page.tools) { // 转换为本地工具
          tools.push({ // 保持统一审批和校验
            name: `mcp__${name}__${tool.name}`, // 避免不同服务的工具重名
            description: tool.description ?? tool.name, // 未提供描述时展示名称
            parameters: tool.inputSchema, // 由注册表预编译校验
            run: async (args, signal) => { // 审批后才向子进程转发
              const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout, signal }); // 传递超时和取消
              const text = Array.isArray(result.content) // 文本以外的结果保留结构
                ? result.content.map(item => item.type === 'text' ? item.text : JSON.stringify(item)).join('\n') // 合并多段内容
                : JSON.stringify(result); // 兼容没有内容数组的响应
              return result.isError ? 'error: ' + text : text; // 区分服务自报失败
            }, // 转发结束
          }); // 添加到当前服务
        } // 完成本页转换
        cursor = page.nextCursor; // 下一页可选
      } while (cursor); // 读取至没有后续页
      plugins.push({ name: 'mcp.' + name, setup: ctx => tools.forEach(ctx.registerTool) }); // 暴露当前服务插件
    } // 全部服务连接完成
    return { plugins, instructions: notes.join('\n'), close }; // 由应用入口管理生命周期
  } catch (error) { // 回收部分启动的服务
    await close(); // 等待子进程退出
    throw error; // 保留原始启动错误
  } // 初始化失败处理结束
} // 服务连接函数结束
