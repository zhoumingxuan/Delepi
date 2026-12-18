import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { missingFile, type RoleTool } from '@shared/role-tools';
import { runRoleScript } from '@/main/tools/role-python';
import { buildToolResult, truncateToolOutput } from './result';
import type { ToolRuntimeContext } from './runtime-context';

export function mcpInventory(available: RoleTool[]) {
  if (!available.length) return '';
  const tools = available.map(({ name, conditions }) => ({ name, applicable_conditions: conditions }));
  return `# 可用MCP工具清单
   \`\`\`json
    ${JSON.stringify(tools)}
   \`\`\`
  `;
}

// 保留 Windows 路径的反斜线，成对引号只用于划分参数。整个过程不经过 shell。
function parseOptions(line: string) {
  if (/[\0\r\n]/.test(line)) throw Error('调用参数须为单行');
  const fields = new Map<string, string>();
  const pair = /\s*--([\p{L}\p{N}_.-]+)(?:\s+|=)(?:"((?:\\["]|[^"])*)"|'([^']*)'|((?!--)[^\s"']+))(?=\s|$)/uy;
  line = line.trim();
  while (pair.lastIndex < line.length) {
    const match = pair.exec(line);
    if (!match) throw Error('请使用 --参数名 值，含空格的值用引号包裹');
    const [, name, quoted, single, value] = match;
    if (fields.has(name)) throw Error('参数重复 --' + name);
    fields.set(name, quoted?.replace(/\\"/g, '"') ?? single ?? value);
  }
  return fields;
}

function scriptArgs(tool: RoleTool, fields: Map<string, string>) {
  const schema = tool.protocol?.parameters ?? {};
  for (const [name, param] of Object.entries(schema)) {
    if (param.required && !fields.has(name)) throw Error('缺少参数 --' + name);
  }
  const args: string[] = [];
  for (const [name, value] of fields) {
    if (!Object.hasOwn(schema, name)) throw Error('协议未定义参数 --' + name);
    const { type } = schema[name];
    if ((type === 'integer' && !/^[+-]?\d+$/.test(value)) ||
        (type === 'number' && (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)))) ||
        (type === 'boolean' && !['true', 'false'].includes(value))) throw Error('--' + name + ' 应为 ' + type);
    args.push('--' + name, value);
  }
  return args;
}

async function execute(input: unknown, context: ToolRuntimeContext) {
  const { operation, tool_name, args = '' } = (input ?? {}) as { operation?: unknown; tool_name?: unknown; args?: unknown };
  if (operation !== '查询协议' && operation !== '发起调用') throw Error('操作类型请选择查询协议或发起调用');
  if (typeof tool_name !== 'string' || !tool_name.trim()) throw Error('请指定工具名称');
  if (typeof args !== 'string') throw Error('调用参数应为字符串');
  const name = tool_name.trim();
  const tool = context.roleTools?.find(t => t.name === name);
  if (!tool) throw Error('当前角色没有该接口');
  const missing = missingFile(tool);
  if (!tool.protocol || missing) throw Error(missing);
  if (operation === '查询协议') {
    if (args.trim()) throw Error('查询协议无需调用参数');
    return buildToolResult({ success: true, message: name, data: tool.protocol });
  }
  const argv = scriptArgs(tool, parseOptions(args));
  context.signal?.throwIfAborted();
  const dir = await mkdtemp(path.join(tmpdir(), 'delepi-mcp-'));
  try {
    for (const [file, text] of Object.entries(tool.scripts)) {
      await writeFile(path.join(dir, file), text, { flag: 'wx', mode: 0o600 });
    }
    const result = await runRoleScript(path.join(dir, tool.protocol.script), argv, context);
    return buildToolResult({
      success: result.returncode === 0,
      message: result.timedOut ? name + ' 调用超时' : name + (result.returncode ? ' 调用失败' : ' 调用完成'),
      data: { returncode: result.returncode, stdout: truncateToolOutput(result.stdout), stderr: truncateToolOutput(result.stderr) },
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

export const mcpTool = {
  config: {
    name: 'mcp', displayName: 'MCP 工具查询和调用',
    buildDescription: () => `
    【高优先级】
    MCP 工具查询和调用
    - a.【可用MCP工具清单】提供工具名称和适用条件，需根据适用条件择优选取工具。
    - b. 选好工具之后，先根据【工具名称】调用【查询协议】获取【协议格式】，然后再根据【协议格式】发起调用。
    - **必须注意**：工具调用在【本机环境】执行，若已经【明确】某个【工具名称】的协议格式，则不得重复查询该【工具名称】的【协议格式】。
    `,
  },
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['查询协议', '发起调用'], description: '操作类型' },
      tool_name: { type: 'string', description: '工具名称' },
      args: { type: 'string', description: '调用参数，按 GNU 风格的长选项格式填写。' },
    },
    required: ['operation', 'tool_name'], additionalProperties: false,
  },
  execute,
};
