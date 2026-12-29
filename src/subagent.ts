import type { Config } from './llm.ts'; // 子任务复用服务配置
import type { Extensions } from './mcp.ts'; // 共享已连接的外部服务
import { createRegistry } from './plugins.ts'; // 使用容器装配主子工具
import type { Approval } from './registry.ts'; // 父子共用审批通道但隔离注册表
import { openSession } from './session.ts'; // 每次委派建立独立会话
import { builtinPlugins, type Tool } from './tools.ts'; // 将委派表示为普通工具
import { runTurn } from './turn.ts'; // 子任务复用完整工具循环

export function createAgentRegistry(cfg: Config, approve: Approval, extensions?: Extensions, dir?: string, log?: (text: string) => void) { // 为两种入口创建主工具表
  const plugins = [...builtinPlugins, ...(extensions?.plugins ?? [])]; // 父子都能使用的基础工具
  const subagent: Tool = { // 只有主智能体拥有委派权限
    name: 'subagent', // 供模型发起独立任务
    description: '把独立任务委派给子智能体。它看不到当前对话，prompt 必须包含全部必要信息。只返回最终结果。', // 明确上下文边界
    parameters: { // 任务简述和完整要求各有用途
      type: 'object', additionalProperties: false, // 限定允许的字段
      properties: { // 描述可见参数
        description: { type: 'string', minLength: 1, description: '任务简述，供审批和记录使用' }, // 记录在主会话
        prompt: { type: 'string', minLength: 1, description: '完整、自包含的任务' }, // 子会话唯一的初始输入
      }, // 参数说明结束
      required: ['description', 'prompt'], // 禁止空任务
    }, // 参数约束结束
    run: async ({ prompt }, signal) => { // 审批后创建子任务
      const registry = createRegistry(plugins, approve); // 不注册委派工具以防递归
      return runTurn(openSession(undefined, dir), String(prompt), { // 不复制主会话历史
        cfg, registry, signal, instructions: extensions?.instructions, // 继承取消信号和外部工具说明
        system: '你是独立的子智能体。完成交付的任务，只返回最终结果。', // 设置独立角色
        write: () => {}, // 不把中间输出写入主终端
      }); // 最终文本作为一次工具结果返回
    }, // 子任务结束
  }; // 委派工具定义完成
  return createRegistry([...plugins, { name: 'builtin.subagent', setup: ctx => ctx.registerTool(subagent) }], approve, undefined, log); // 只在主注册表增加委派
} // 主工具表构建完成
