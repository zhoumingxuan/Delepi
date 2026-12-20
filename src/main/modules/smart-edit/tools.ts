import path from 'node:path';
import type { EditorProject } from '../../../shared/smart-edit';
import { fsSearch } from '../../tools/fs-search';
import { InspectMedia } from '../../tools/inspect-media';
import { executeQueryMemories } from '../../tools/memory-tools';
import { readFileTool } from '../../tools/read-file';
import type { ToolResult } from '../../tools/result';
import { runWithPython } from '../../tools/run-with-python';
import type { RunShellWithSsh } from '../../tools/run-shell-with-ssh';
import type { ModelConfig } from '../llm/openai-client';
import { loginCredentials } from '../ssh/credentials';
import type { EditMcp } from './mcp';
import { withScratch } from './temporary';
import { toolPrompts } from './tool-prompts';

export type AssistantToolContext = {
  project: EditorProject;
  signal: AbortSignal;
  askUser: (question: string, options: string[]) => Promise<string>;
  preparePython: () => Promise<void>;
  sshShell: RunShellWithSsh;
  visionModelConfig?: ModelConfig;
  mcp?: EditMcp;
};

type Arguments = Record<string, unknown>;
type Handler = (args: Arguments) => ToolResult | Promise<ToolResult>;

// 每次问答独立绑定项目、取消信号和 MCP 连接。工具声明和执行入口在同一处配对。
export function createAssistantTools({ project, signal, askUser, preparePython, sshShell, visionModelConfig, mcp }: AssistantToolContext) {
  const handlers = new Map<string, Handler>();
  const tools: EditMcp['tools'] = [];
  function register(name: keyof typeof toolPrompts, parameters: object, run: Handler) {
    const prompt = toolPrompts[name].description;
    const description = typeof prompt === 'function' ? prompt(project.kind === 'ssh') : prompt;
    tools.push({ type: 'function', function: {
      name, description, parameters: { type: 'object', additionalProperties: false, ...parameters },
    } });
    handlers.set(name, run);
  }

  register('ask_user', {
    properties: {
      question: { type: 'string', description: toolPrompts.ask_user.question },
      options: { type: 'array', items: { type: 'string' }, minItems: 2, description: toolPrompts.ask_user.options },
    },
    required: ['question', 'options'],
  }, async ({ question, options }) => {
    if (typeof question !== 'string' || !question.trim()) throw Error('请提供明确的题干。');
    if (!Array.isArray(options) || options.length < 2 || options.some(item => typeof item !== 'string' || !item.trim())) {
      throw Error('请提供至少两个非空的文字选项。');
    }
    const choices = options.map(item => item.trim());
    if (new Set(choices).size !== choices.length) throw Error('选项不能重复。');
    const answer = await askUser(question.trim(), choices);
    return { success: true, code: 'OK', message: '用户已回答', data: { question: question.trim(), answer } };
  });

  register('query_memories', {
    properties: {
      ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: toolPrompts.query_memories.ids },
      start_time: { type: 'string', description: toolPrompts.query_memories.start_time },
      end_time: { type: 'string', description: toolPrompts.query_memories.end_time },
    },
    oneOf: [{ required: ['ids'] }, { required: ['start_time', 'end_time'] }],
  }, args => executeQueryMemories(args, project.conversationId));

  function resolveFile(value: unknown) {
    if (project.kind !== 'local' || !project.projectDirectory || typeof value !== 'string' || !value.trim()) return value;
    return path.resolve(project.projectDirectory, value);
  }

  if (project.kind === 'local') {
    const files = { executionTarget: project, signal };
    register('read_file', {
      properties: {
        path: { type: 'string', description: toolPrompts.read_file.path },
        start_line: { type: 'integer', minimum: 1, description: toolPrompts.read_file.start_line },
        end_line: { type: 'integer', minimum: 1, description: toolPrompts.read_file.end_line },
        encoding: { type: 'string', default: 'utf-8', description: toolPrompts.read_file.encoding },
        include_total_lines: { type: 'boolean', default: false, description: toolPrompts.read_file.include_total_lines },
      },
      required: ['path', 'start_line'],
    }, args => readFileTool({ ...args, path: resolveFile(args.path) }, files));

    register('fs_search', {
      properties: {
        directory: { type: 'string', description: toolPrompts.fs_search.directory },
        file_path: { type: 'string', description: toolPrompts.fs_search.file_path },
        depth: { type: 'integer', minimum: 0, maximum: 3, default: 0, description: toolPrompts.fs_search.depth },
        content: { type: 'string', description: toolPrompts.fs_search.content },
        regex: { type: 'boolean', default: false, description: toolPrompts.fs_search.regex },
        case_sensitive: { type: 'boolean', default: false, description: toolPrompts.fs_search.case_sensitive },
      },
      required: ['content'],
    }, args => fsSearch({
      ...args,
      directory: resolveFile(args.directory || (args.file_path ? undefined : '.')),
      file_path: resolveFile(args.file_path),
    }, files));
  }

  register('run_with_python', {
    properties: {
      code: { type: 'string', description: toolPrompts.run_with_python.code },
      encoding: { type: 'string', description: toolPrompts.run_with_python.encoding },
      timeout: { type: 'number', maximum: 3600, description: toolPrompts.run_with_python.timeout },
    },
    required: ['code'],
  }, async ({ code, timeout, encoding }) => {
    await preparePython();
    signal.throwIfAborted();
    return withScratch(runDir => {
      signal.throwIfAborted();
      return runWithPython({ code, timeout, encoding }, { runDir, signal });
    });
  });

  if (project.kind === 'ssh') {
    const prompts = toolPrompts.run_shell_with_project;
    register('run_shell_with_project', {
      properties: {
        command: { type: 'string', description: prompts.command },
        connect_id: { type: 'integer', minimum: 1, description: prompts.connect_id },
        run_dir: { type: 'string', description: prompts.run_dir },
        timeout: { type: 'number', maximum: 3600, description: prompts.timeout },
        suspend: { type: 'boolean', default: false, description: prompts.suspend },
      },
      required: ['command'],
    }, args => sshShell.run(args, async () => ({
      ...project.ssh, credentials: await loginCredentials(project.ssh),
    }), signal));
  }

  if (visionModelConfig) {
    const prompts = toolPrompts.inspect_media;
    register('inspect_media', {
      properties: {
        file_path: { type: 'string', description: prompts.file_path },
        type: { type: 'string', enum: ['image', 'video'], description: prompts.type, default: 'image' },
        query_target: { type: 'string', description: prompts.query_target },
      },
      required: ['file_path', 'query_target'],
    }, args => InspectMedia({ ...args, file_path: resolveFile(args.file_path) }, { visionModelConfig, signal }));
  }

  async function execute(name: string, raw: string) {
    signal.throwIfAborted();
    const run = handlers.get(name);
    const args = JSON.parse(raw);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('工具参数应为 JSON 对象');
    if (run) return run(args);
    const route = mcp?.routes.get(name);
    if (!route) throw Error('智能助手不支持此工具');
    const { content, structuredContent, isError } = await route.client.callTool({ name: route.name, arguments: args }, { signal });
    return { success: !isError, content, structuredContent, isError };
  }

  if (mcp) tools.push(...mcp.tools);
  return { tools, execute };
}
