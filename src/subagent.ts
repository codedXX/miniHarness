import type { Config } from './llm.ts'; // 子任务复用服务配置
import type { Extensions } from './mcp.ts'; // 共享已连接的外部服务
import { createRegistry, type Plugin } from './plugins.ts'; // 通过插件装配主工具
import { createToolRegistry, type Approval, type Registry } from './registry.ts'; // 父子共享审批通道
import { openSession } from './session.ts'; // 每次委派建立独立会话
import { builtinPlugins, type Tool } from './tools.ts'; // 将委派表示为普通工具
import { runAgentLoop } from './turn.ts'; // 复用主智能体的完整循环

const SUBAGENT_TOOL_NAME = 'subagent'; // 从子工具清单中排除自身
const SWALLOW_SINK = { write: () => {} }; // 子任务不向主终端输出中间内容
const CHILD_PROMPT = '你是独立的子智能体。完成交付的任务，只返回最终结果。'; // 独立的角色提示

export type SubagentOptions = { // 委派所需的宿主能力
  cfg: Config; // 复用同一模型服务
  registry: Registry; // 从主注册表获取可见的基础工具
  approval: Approval; // 子任务调用工具仍需原通道批准
  dir?: string; // 子会话独立存储在指定目录
  childSystemPrompt?: string; // 可附加外部工具的使用说明
  timeoutMs?: number; // 整个委派任务的超时
  maxRounds?: number; // 子任务自己的请求上限
}; // 委派选项结束

export function createSubagentTool(options: SubagentOptions): Tool { // 按原文把独立任务封装成工具
  const { cfg, maxRounds, childSystemPrompt = CHILD_PROMPT, timeoutMs = options.registry.timeoutMs } = options; // 未覆盖时沿用宿主上限
  return { // 对外暴露普通工具接口
    name: SUBAGENT_TOOL_NAME, // 供模型选择的名称
    description: // 沿用原文的委派条件
      '把一个自包含的任务委派给子 agent（一个在自己上下文里工作的独立 agent），' // 说明上下文隔离
      + '用于卸载聚焦、独立的工作 —— 调研、范围明确的实现、分析 —— 让它不占用当前对话的上下文。' // 适合交给子任务的工作
      + '子 agent 只返回最终结果，不返回中间步骤；它看不到当前对话的历史，所以 prompt 必须包含它需要的全部信息。', // 要求提供完整信息
    parameters: { // 声明参数结构
      type: 'object', additionalProperties: false, // 严格限制字段
      properties: { // 区分日志摘要和任务正文
        description: { type: 'string', minLength: 1, description: '被委派任务的简短描述（3-5 个词），只用于终端留痕' }, // 终端任务简述
        prompt: { // 子会话的唯一输入
          type: 'string', minLength: 1, // 拒绝空字符串
          description: '交给子 agent 的完整、自包含的任务。它不共享当前对话的上下文，所以要写清它需要的全部信息。', // 说明子任务看不到主会话
        }, // 完整任务定义结束
      }, // 参数列表结束
      required: ['description', 'prompt'], // 两项都必须提供
    }, // 入参约束结束
    timeoutMs, // 交给执行管线控制总时长

    run: async (args, signal) => { // 仅在审批通过后创建子会话
      const session = openSession(undefined, options.dir); // 不复制主会话历史
      const childTools = options.registry.list().filter(tool => tool.name !== SUBAGENT_TOOL_NAME); // 禁止递归委派
      const childRegistry = createToolRegistry(childTools, { // 每次调用都有独立注册表
        timeoutMs: options.registry.timeoutMs, approval: options.approval, // 继承工具执行上限与审批通道
      }); // 子工具就绪

      const result = await runAgentLoop({ // 在独立上下文中运行相同的模型循环
        session, cfg, input: String(args.prompt), // 单独记录子任务
        systemPrompt: childSystemPrompt, // 使用独立的系统提示
        signal, // 传递父任务的取消和超时
        registry: childRegistry, // 仅开放过滤后的工具
        maxRounds, // 限制子任务轮数
        sink: SWALLOW_SINK, // 不转发中间输出
      }); // 等待子任务结束
      return result; // 只有最终文本进入主会话的工具结果
    }, // 委派结束
  }; // 返回工具定义
} // 子智能体工具创建结束

export function createAgentRegistry(cfg: Config, approval: Approval, extensions?: Extensions, dir?: string, log?: (text: string) => void) { // 两种入口共用主工具表
  const childSystemPrompt = [CHILD_PROMPT, extensions?.instructions].filter(Boolean).join('\n'); // 保留外部工具说明
  const subagent: Plugin = { // 委派只在主注册表注册一次
    name: 'builtin.subagent', // 内置插件标识
    setup({ registerTool, registry }) { // 使用已装配的主注册表
      registerTool(createSubagentTool({ cfg, registry, approval, dir, childSystemPrompt })); // 无需为每次委派重新启动插件
    }, // 注册完成
  }; // 委派插件定义结束
  const plugins = [...builtinPlugins, ...(extensions?.plugins ?? []), subagent]; // 先注册基础和外部工具
  return createRegistry(plugins, approval, undefined, log); // 主循环统一调用
} // 主工具表创建结束
