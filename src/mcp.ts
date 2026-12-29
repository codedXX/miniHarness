import { existsSync, readFileSync } from 'node:fs'; // 读取本地服务配置
import { Client } from '@modelcontextprotocol/sdk/client/index.js'; // 由客户端负责握手与协议消息
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js'; // 子进程传输
import type { Tool as McpTool } from '@modelcontextprotocol/sdk/types.js'; // 服务端公开的工具定义
import type { Plugin } from './plugins.ts'; // 外部工具也按插件注册
import type { Tool } from './tools.ts'; // 复用本地注册接口

type ServerConfig = StdioServerParameters & { toolCallTimeoutMs?: number }; // 可独立设置服务超时
export type Extensions = { plugins: Plugin[], instructions: string }; // 两种入口共用的服务扩展

function toLocalTool(client: Client, server: string, tool: McpTool, timeout: number): Tool { // 让外部工具复用本地校验和审批
  return { // 保持统一审批和校验
    name: `mcp__${server}__${tool.name}`, // 避免不同服务的工具重名
    description: tool.description ?? tool.name, // 未提供描述时展示名称
    parameters: tool.inputSchema, // 由注册表预编译校验
    run: async (args, signal) => { // 审批后才向子进程转发
      const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout, signal }); // 传递超时和取消
      const text = Array.isArray(result.content) && result.content.length > 0 // 优先保留可读文本
        ? result.content.map(item => item.type === 'text' ? item.text : JSON.stringify(item)).join('\n') // 合并多段内容
        : JSON.stringify(result.structuredContent ?? result); // 兼容仅返回结构化数据的服务
      return result.isError ? 'error: ' + text : text; // 区分服务自报失败
    }, // 转发结束
  }; // 本地工具定义结束
} // 完成单个工具转换

async function listTools(client: Client, name: string, timeout: number): Promise<Tool[]> { // 把服务端工具转换为本地工具
  const tools: Tool[] = []; // 收集此服务的全部工具
  let cursor: string | undefined; // 支持分页发现
  do { // 至少读取第一页
    const page = await client.listTools({ cursor }); // 获取工具参数和描述
    for (const tool of page.tools) tools.push(toLocalTool(client, name, tool, timeout)); // 转换为统一的本地接口
    cursor = page.nextCursor; // 下一页可选
  } while (cursor); // 读取至没有后续页
  return tools; // 所有分页共用同一个服务连接
} // 完成工具发现

export async function connectMcp(file = 'mcp.json') { // 配置文件缺省时仅使用本地工具
  const servers: Record<string, ServerConfig> = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).mcpServers : {}; // 按服务名读取
  const clients: Client[] = []; // 记录所有需要回收的连接
  const plugins: Plugin[] = []; // 每个外部服务对应一个插件
  const notes: string[] = []; // 汇总服务说明
  const close = async () => { await Promise.allSettled(clients.map(client => client.close())); }; // 单个关闭失败不影响其余服务
  try { // 任一服务初始化失败时释放已启动进程
    for (const [name, config] of Object.entries(servers)) { // 依次连接每个服务
      const client = new Client( // 创建独立的客户端
        { name: 'mini-harness', version: '1.0.0' }, // 标识宿主程序
        { capabilities: {} }, // 无需声明额外客户端能力
      ); // 客户端初始化完成

      const transport = new StdioClientTransport({ // 单独配置进程传输通道
        command: config.command, // 可执行文件
        ...(config.args === undefined ? {} : { args: config.args }), // 可选启动参数
        ...(config.env === undefined ? {} : { env: config.env }), // 可选环境变量
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }), // 可选工作目录
      }); // 传输通道配置完成

      clients.push(client); // 记录正在握手的客户端以便失败时清理
      await client.connect(transport); // 启动子进程并完成握手
      const instructions = client.getInstructions(); // 读取服务级说明
      if (instructions) notes.push(`[MCP ${name}] ${instructions}`); // 标注说明的来源
      const tools = await listTools(client, name, config.toolCallTimeoutMs ?? 5000); // 单独限制服务调用时间
      plugins.push({ name: 'mcp.' + name, setup: ctx => tools.forEach(ctx.registerTool) }); // 暴露当前服务插件
    } // 全部服务连接完成
    return { plugins, instructions: notes.join('\n'), close }; // 由应用入口管理生命周期
  } catch (error) { // 回收部分启动的服务
    await close(); // 等待子进程退出
    throw error; // 保留原始启动错误
  } // 初始化失败处理结束
} // 服务连接函数结束
