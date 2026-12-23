import {
  buildSimpleToolResult,
  type ToolResult,
} from './result';
import {
  type ToolRuntimeContext,
} from './runtime-context';
import { ensureErrorMessage } from '../utils/index';
import type { ExecutionTarget } from '../../shared/project-ssh';
import { EXECUTOR_TOOLS } from '../modules/executor-agent/prompt';
import { gitTool } from './git';
import { configManager } from '../modules/config/config-manager';

type ToolSchema = Record<string, unknown>;

const localOnlyTools = new Set(['run_shell', 'read_file', 'fs_search', 'fs_list', 'fs_stat', 'fs_append_text']);

export type ExecutorToolRegistryItem = {
  config: {
    name: string;
    displayName?: string;
    buildDescription: (remote: boolean) => string;
  };
  parameters: ToolSchema;
  execute: (
    input: unknown,
    context: ToolRuntimeContext,
  ) => Promise<ToolResult> | ToolResult;
};

/**
 * 工具注册表（函数式派生）：内置 EXECUTOR_TOOLS（编译期，内容锁定）逐字段派生。
 * 声明（getExecutorOpenAITools）、可用名单（getDefaultEnabledExecutorToolNames）、
 * 执行查找（executeToolCall）统一从本视图派生；纯派生无副作用，每次调用重建。
 */
export function getExecutorToolRegistry(
  target?: ExecutionTarget, hasMcp = false, protocol: ToolRuntimeContext['deliveryProtocol'] = 'report',
): Record<string, ExecutorToolRegistryItem> {
  const registry: Record<string, ExecutorToolRegistryItem> = {};
  for (const [name, tool] of Object.entries({ ...EXECUTOR_TOOLS, git: gitTool })) {
    if (protocol !== 'report' && (name === 'authoritative_brief_write' || name === 'authoritative_brief_read')) continue;
    if (name === 'mcp' && !hasMcp) continue;
    if (name === 'git' && target?.kind === 'local' && !target.projectDirectory) continue;
    if (target?.kind === 'ssh' && localOnlyTools.has(name)) continue;
    if (target?.kind !== 'ssh' && name === 'run_shell_with_project') continue;
    registry[name] = {
      config: {
        name: tool.config.name,
        displayName: tool.config.displayName,
        buildDescription: tool.config.buildDescription,
      },
      parameters: (tool.parameters as ToolSchema) ?? {},
      execute: tool.execute,
    };
  }
  return registry;
}

function parseToolArguments(rawArguments: string): Record<string, unknown> {
  let parsedArguments: unknown;

  try {
    parsedArguments = rawArguments ? JSON.parse(rawArguments) : {};
  } catch (error) {
    throw new Error(`工具参数不是合法 JSON：${ensureErrorMessage(error)}`);
  }

  if (!parsedArguments || typeof parsedArguments !== 'object' || Array.isArray(parsedArguments)) {
    throw new Error('工具参数必须是 JSON 对象');
  }

  const nextArguments = { ...parsedArguments } as Record<string, unknown>;
  delete nextArguments.context;
  return nextArguments;
}

export function getDefaultEnabledExecutorToolNames(hasMcp = false): string[] {
  return Object.values(getExecutorToolRegistry(undefined, hasMcp)).map((item) => item.config.name);
}

export function getExecutorOpenAITools(
  requestedNames?: string[], target?: ExecutionTarget, hasMcp = false, protocol?: ToolRuntimeContext['deliveryProtocol'],
): Array<{
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: ToolSchema;
  };
}> {
  const registry = getExecutorToolRegistry(target, hasMcp, protocol);
  return (requestedNames?.length ? requestedNames : Object.keys(registry)).flatMap((toolName) => {
    const tool = registry[toolName];

    if (!tool) return [];
    return [{
      type: 'function' as const,
      function: {
        name: tool.config.name,
        description: tool.config.buildDescription(target?.kind === 'ssh'),
        parameters: tool.parameters,
      },
    }];
  });
}

export async function executeToolCall(
  toolName: string,
  rawArguments: string,
  toolCallId: string,
  context?: Partial<ToolRuntimeContext>,
): Promise<{ id: string; result: ToolResult }> {
  const normalizedToolName = toolName.trim();
  const registry = getExecutorToolRegistry(context?.executionTarget, !!context?.roleTools?.length, context?.deliveryProtocol);
  const availableToolNames = Object.keys(registry).join(', ');

  if (!normalizedToolName) {
    return buildSimpleToolResult({
      success: false,
      code: 'TOOL_NAME_EMPTY',
      message: `工具名称为空。必须选择一个可用工具调用。可用工具：${availableToolNames}`,
    }, toolCallId);
  }

  const tool = registry[normalizedToolName];

  if (!tool) {
    return buildSimpleToolResult({
      success: false,
      code: 'TOOL_NOT_FOUND',
      message: `未找到工具 ${normalizedToolName}。可用工具：${availableToolNames}`,
    }, toolCallId);
  }

  // 视觉识别总开关关闭时拒绝执行 inspect_media（执行层拦截；声明层过滤见 executor-agent.ts runDelegatedTask）。
  // 判定读本次 run 快照（context.visionEnabled，经 main-agent → runDelegatedTask toolContext
  // 从 RuntimeSettingsSnapshot.visionEnabled 透传）；快照缺失（诊断直调等无 run 上下文场景）
  // 回落全局实时值，保持既有语义。
  const visionEnabledSnapshot = context?.visionEnabled ?? configManager.getSettings().visionEnabled;
  if (normalizedToolName === 'inspect_media' && !visionEnabledSnapshot) {
    return buildSimpleToolResult({
      success: false,
      code: 'TOOL_DISABLED_VISION_OFF',
      message: `视觉识别已关闭，${normalizedToolName} 工具不可用。请在设置中开启视觉识别后重试。`,
    }, toolCallId);
  }

  let parsedArguments: Record<string, unknown>;

  try {
    parsedArguments = parseToolArguments(rawArguments);
  } catch (error) {
    return buildSimpleToolResult({
      success: false,
      code: 'TOOL_ARGUMENTS_INVALID',
      message: `工具 ${normalizedToolName} 参数无效：${ensureErrorMessage(error)}\n请根据错误信息修正工具参数 JSON 后重试。`,
    }, toolCallId);
  }

  try {
    const result = await tool.execute(
      parsedArguments,
      (context ?? {}) as ToolRuntimeContext,
    );
    return {
      id: toolCallId,
      result,
    };
  } catch (error) {
    const errorMessage = ensureErrorMessage(error);

    return buildSimpleToolResult({
      success: false,
      code: 'TOOL_EXECUTION_EXCEPTION',
      message: `工具 ${normalizedToolName} 执行异常：${errorMessage}\n请根据异常信息修正工具参数或执行方式后重试。`,
    }, toolCallId);
  }
}
