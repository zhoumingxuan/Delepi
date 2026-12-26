import type { AssistantQuestion } from '../../../shared/smart-edit';
import type { ComputerUse } from '../../tools/computer-use/computer-use';
import { fsSearch } from '../../tools/fs-search';
import { InspectMedia } from '../../tools/inspect-media';
import { executeQueryMemories } from '../../tools/memory-tools';
import { readFileTool } from '../../tools/read-file';
import type { ToolResult } from '../../tools/result';
import { runWithPython } from '../../tools/run-with-python';
import type { ModelConfig } from '../llm/openai-client';
import type { EditMcp } from './mcp';
import { withScratch } from './temporary';
import { desktopInputPrompts, toolPrompts } from './tool-prompts';

export type AssistantToolContext = {
  computer?: ComputerUse;
  signal: AbortSignal;
  askUser: (prompt: Omit<AssistantQuestion, 'questionId'>) => Promise<string>;
  preparePython: () => Promise<void>;
  visionModelConfig?: ModelConfig;
  mcp?: EditMcp;
};

type Arguments = Record<string, unknown>;
type Handler = (args: Arguments, callId: string, allowScreenshot: boolean) => ToolResult | Promise<ToolResult>;

// 只回传最后一次请求的画面。所有输入仍须校验原始参数。
export function inputScreenshotIndex(calls: readonly { function: { name: string } }[], args: unknown[]) {
  for (let i = calls.length - 1; i >= 0; i--) {
    const { name } = calls[i].function;
    const arg = args[i] as Arguments | null;
    if (name === 'computer_screenshot' && arg?.display_id !== undefined) return -1;
    if (name === 'computer_window' && arg?.action === 'activate') return arg.screenshot === true ? i : -1;
    if (arg?.screenshot === undefined) continue;
    if (name === 'computer_mouse' && arg.action !== 'position') return i;
    if (name === 'computer_keyboard' && arg.action !== 'clipboard_read' && arg.action !== 'clipboard_write') return i;
  }
  return -1;
}

// 共享工具保留原有协议。助手只将本轮判断、溯源和续读所需的信息送回模型。
function assistantResult(name: string, result: ToolResult) {
  const { success, message, data } = result;
  if (!data || typeof data === 'string') return { success, message, data };
  if (name === 'run_with_python') {
    const { returncode, stdout, stderr } = data;
    return {
      success, message: !success || message.includes('\n') ? message : undefined,
      data: { returncode, stdout, stderr: stderr || undefined },
    };
  }
  if (!success) return { success, message, data };
  if (name === 'read_file') {
    const { file_name, file_size, read_start_line, read_line_count, total_lines, read_content } = data;
    // 共享工具的 read_end_line 是请求上限，可能超过截断位置或文件末尾。
    const end = typeof read_start_line === 'number' && typeof read_line_count === 'number' && read_line_count > 0
      ? read_start_line + read_line_count - 1 : undefined;
    return {
      success, message: end ? undefined : message,
      data: { file_name, file_size, read_start_line, read_end_line: end, read_line_count, total_lines, read_content },
    };
  }
  return { success, data };
}

export function createAssistantTools({ signal, askUser, preparePython, computer, visionModelConfig, mcp }: AssistantToolContext) {
  const handlers = new Map<string, Handler>();
  const tools: EditMcp['tools'] = [];
  function register(name: keyof typeof toolPrompts, parameters: object, run: Handler) {
    const { description } = toolPrompts[name];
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
  }, async ({ question, options }, callId) => {
    if (typeof question !== 'string' || !question.trim()) throw Error('请提供明确的题干。');
    if (!Array.isArray(options) || options.length < 2 || options.some(item => typeof item !== 'string' || !item.trim())) {
      throw Error('请提供至少两个非空的文字选项。');
    }
    const choices = options.map(item => item.trim());
    if (new Set(choices).size !== choices.length) throw Error('选项不能重复。');
    const answer = await askUser({ callId, question: question.trim(), options: choices });
    return { success: true, code: 'OK', message: '用户已回答', data: { question: question.trim(), answer } };
  });

  register('query_memories', {
    properties: {
      ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: toolPrompts.query_memories.ids },
      start_time: { type: 'string', description: toolPrompts.query_memories.start_time },
      end_time: { type: 'string', description: toolPrompts.query_memories.end_time },
    },
    oneOf: [{ required: ['ids'] }, { required: ['start_time', 'end_time'] }],
  }, args => executeQueryMemories(args));

  register('read_file', {
    properties: {
      path: { type: 'string', description: toolPrompts.read_file.path },
      start_line: { type: 'integer', minimum: 1, description: toolPrompts.read_file.start_line },
      end_line: { type: 'integer', minimum: 1, description: toolPrompts.read_file.end_line },
      encoding: { type: 'string', default: 'utf-8', description: toolPrompts.read_file.encoding },
      include_total_lines: { type: 'boolean', default: false, description: toolPrompts.read_file.include_total_lines },
    },
    required: ['path', 'start_line'],
  }, args => readFileTool(args, { signal }));

  register('fs_search', {
    properties: {
      directory: { type: 'string', description: toolPrompts.fs_search.directory },
      file_path: { type: 'string', description: toolPrompts.fs_search.file_path },
      depth: { type: 'integer', minimum: 0, maximum: 3, default: 0, description: toolPrompts.fs_search.depth },
      content: { type: 'string', description: toolPrompts.fs_search.content },
      regex: { type: 'boolean', default: false, description: toolPrompts.fs_search.regex },
      case_sensitive: { type: 'boolean', default: false, description: toolPrompts.fs_search.case_sensitive },
    },
    required: ['content'], oneOf: [{ required: ['directory'] }, { required: ['file_path'] }],
  }, args => fsSearch(args, { signal }));

  if (computer) {
    const coordinate = { type: 'integer', minimum: 0 };
    const dimension = { type: 'integer', minimum: 1 };
    const shot = toolPrompts.computer_screenshot;
    const screenshotProperties = {
      display_id: { type: 'string', description: shot.display_id },
      region: {
        type: 'object', description: shot.region, additionalProperties: false,
        properties: { x: coordinate, y: coordinate, width: dimension, height: dimension },
        required: ['x', 'y', 'width', 'height'],
      },
      delay_ms: { type: 'integer', minimum: 0, maximum: 10000, description: shot.delay_ms },
    };
    register('computer_screenshot', {
      properties: screenshotProperties,
      oneOf: [{ maxProperties: 0 }, { required: ['display_id'] }],
    }, args => computer.execute('computer_screenshot', args));

    const inputTarget = {
      window_id: { type: 'string', description: desktopInputPrompts.window_id },
      screenshot: {
        type: 'object', description: desktopInputPrompts.screenshot, additionalProperties: false,
        properties: screenshotProperties, required: ['display_id'],
      },
    };
    const mouse = toolPrompts.computer_mouse;
    register('computer_mouse', {
      properties: {
        ...inputTarget,
        action: { type: 'string', enum: ['position', 'move', 'click', 'double_click', 'right_click', 'middle_click', 'scroll', 'drag', 'down', 'up'], description: mouse.action },
        button: { type: 'string', enum: ['left', 'middle', 'right'], description: mouse.button },
        modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'meta'] }, description: mouse.modifiers },
        duration_ms: { ...coordinate, maximum: computer.maxDurationMs, description: mouse.duration_ms },
        x: { type: 'integer', minimum: 0, description: mouse.x },
        y: { type: 'integer', minimum: 0, description: mouse.y },
        end_x: { type: 'integer', minimum: 0, description: mouse.end_x },
        end_y: { type: 'integer', minimum: 0, description: mouse.end_y },
        delta: { type: 'integer', description: mouse.delta },
        axis: { type: 'string', enum: ['horizontal', 'vertical'], description: mouse.axis },
      }, required: ['action'],
      anyOf: [{ properties: { action: { const: 'position' } } }, { required: ['x', 'y'] }],
    }, (args, _, allowScreenshot) => computer.execute('computer_mouse', args, allowScreenshot));

    const keyboard = toolPrompts.computer_keyboard;
    register('computer_keyboard', {
      properties: {
        ...inputTarget,
        action: { type: 'string', enum: ['type', 'press', 'down', 'up', 'clipboard_read', 'clipboard_write'], description: keyboard.action },
        duration_ms: { ...coordinate, maximum: computer.maxDurationMs, description: keyboard.duration_ms },
        text: { type: 'string', minLength: 1, description: keyboard.text },
        keys: { type: 'array', items: { type: 'string' }, minItems: 1, description: keyboard.keys },
      }, oneOf: [
        { required: ['text'], properties: { action: { enum: ['type', 'clipboard_write'] } } },
        { required: ['keys'], properties: { action: { enum: ['press', 'down', 'up'] } } },
        { required: ['action'], properties: { action: { const: 'clipboard_read' } } },
      ],
    }, (args, _, allowScreenshot) => computer.execute('computer_keyboard', args, allowScreenshot));

    const window = toolPrompts.computer_window;
    register('computer_window', {
      properties: {
        action: { type: 'string', enum: ['list', 'active', 'activate'], description: window.action },
        window_id: { type: 'string', description: window.window_id },
        screenshot: { type: 'boolean', description: window.screenshot },
      }, required: ['action'],
    }, (args, _, allowScreenshot) => computer.execute('computer_window', args, allowScreenshot));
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
    }, args => InspectMedia(args, { visionModelConfig, signal }));
  }

  if (mcp) tools.push(...mcp.tools);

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

  async function execute(name: string, input: unknown, callId: string, allowScreenshot = true) {
    signal.throwIfAborted();
    const run = handlers.get(name);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('工具参数应为 JSON 对象');
    const args = input as Arguments;
    if (run) return assistantResult(name, await run(args, callId, allowScreenshot));
    const route = mcp?.routes.get(name);
    if (!route) throw Error('智能助手不支持此工具');
    const { content, structuredContent, isError } = await route.client.callTool({ name: route.name, arguments: args }, { signal });
    return { success: !isError, content, structuredContent, isError };
  }

  return { tools, execute };
}
