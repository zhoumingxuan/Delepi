import type { EditMcp } from './mcp';
import path from 'node:path';
import type { ExecutionTarget } from '../../../shared/project-ssh';
import { getExecutorOpenAITools, executeToolCall } from '../../tools/executor-registry';
import { buildMainMemoryQueryTool } from '../main-agent/memory-tools';
import { executeMemoryTool, MAIN_MEMORY_QUERY_TOOL_NAME } from '../../tools/memory-tools';
import type { EditorProject } from '../../../shared/smart-edit';
import { withScratch } from './temporary';

const fileTools = ['read_file', 'fs_search'];

export function assistantTools(target: ExecutionTarget) {
  const tools = getExecutorOpenAITools([...fileTools, 'run_with_python'], target);
  for (const { function: tool } of tools) {
    if (tool.name !== 'run_with_python') continue;
    const { code, encoding, timeout } = tool.parameters.properties as Record<string, unknown>;
    tool.parameters = { ...tool.parameters, properties: { code, encoding, timeout } };
    tool.description = '在本机临时目录运行 Python，计算或分析数据并打印结果。远端文件请先用 read_file 读取。';
  }
  return [buildMainMemoryQueryTool(), ...tools];
}

export async function executeAssistantTool(name: string, raw: string, id: string, project: EditorProject,
  signal: AbortSignal, preparePython: () => Promise<void>, mcp?: EditMcp) {
  signal.throwIfAborted();
  if (name === MAIN_MEMORY_QUERY_TOOL_NAME) return executeMemoryTool(name, raw, project);
  const args = JSON.parse(raw);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('工具参数应为 JSON 对象');
  const route = mcp?.routes.get(name);
  if (route) {
    const { content, structuredContent, isError } = await route.client.callTool({ name: route.name, arguments: args }, { signal });
    return { success: !isError, content, structuredContent, isError };
  }
  if (!fileTools.includes(name) && name !== 'run_with_python') throw Error('智能助手不支持此工具');
  if (name === 'run_with_python') {
    await preparePython();
    const { code, timeout, encoding } = args;
    return withScratch(async runDir => {
      signal.throwIfAborted();
      return (await executeToolCall(name, JSON.stringify({ code, timeout, encoding }), id, { runDir, signal })).result;
    });
  }
  if (name === 'fs_search' && !args.directory && !args.file_path) args.directory = '.';
  if (project.kind === 'local' && project.projectDirectory) {
    for (const key of ['path', 'file_path', 'directory']) {
      if (typeof args[key] === 'string' && args[key].trim()) args[key] = path.resolve(project.projectDirectory, args[key]);
    }
  }
  return (await executeToolCall(name, JSON.stringify(args), id, { executionTarget: project, signal })).result;
}
