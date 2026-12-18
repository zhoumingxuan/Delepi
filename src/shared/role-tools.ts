import { load, JSON_SCHEMA } from 'js-yaml';

export type ToolFiles = { yaml: string; json: string; scripts: Record<string, string> };
export type RoleTool = ToolFiles & { name: string; conditions: string; protocol?: Protocol };
export type TeamRole = { id: number; name: string; builtin: boolean; members: string[]; toolCount?: number };
export type RoleAction =
  | { action: 'list' }
  | { action: 'saveRole'; id?: number; name: string }
  | { action: 'deleteRole'; id: number }
  | { action: 'tools'; id: number }
  | { action: 'saveTool'; id: number; original?: string; files: ToolFiles }
  | { action: 'deleteTool'; id: number; name: string };
export type RoleView = { roles: TeamRole[]; selected?: number; tools: ToolFiles[] };
export type RoleApi = (request: RoleAction) => Promise<RoleView>;

type Parameter = { type: 'string' | 'integer' | 'number' | 'boolean'; required?: boolean; description?: string };
type Protocol = { script: string; parameters?: Record<string, Parameter> };
export const maxToolBytes = 1024 * 1024;
export const pythonName = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.py$/iu;
const identifier = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}$/u;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function readTool(files: ToolFiles): RoleTool {
  const { yaml, json, scripts } = files;
  if (typeof yaml !== 'string' || typeof json !== 'string' || !object(scripts)) throw Error('工具文件格式不正确');
  if (Object.values(scripts).some(value => typeof value !== 'string')) throw Error('脚本内容应为文本');
  if (new TextEncoder().encode(yaml + json + Object.values(scripts).join('')).length > maxToolBytes) {
    throw Error('每个工具包的文本总量不能超过 1 MB');
  }
  let info;
  try { info = load(yaml, { schema: JSON_SCHEMA, maxAliases: 0, maxDepth: 3 }); }
  catch (error) { throw Error('用途 YAML 格式有误，' + (error as Error).message); }
  if (!object(info) || typeof info.name !== 'string' || !identifier.test(info.name)) {
    throw Error('用途 YAML 的 name 请输入 1 至 64 位中英文、数字、下划线、点或短横线，开头不能用点或短横线');
  }
  const conditions = info.applicable_conditions;
  if (typeof conditions !== 'string' || !conditions.trim() || conditions.trim().length > 500) {
    throw Error('用途 YAML 的 applicable_conditions 请填写适用条件，限 500 字');
  }
  if (Object.keys(info).some(key => !['name', 'applicable_conditions'].includes(key))) {
    throw Error('用途 YAML 只需 name 和 applicable_conditions');
  }
  const names = Object.keys(scripts);
  if (names.length > 64) throw Error('每个工具最多支持 64 个脚本');
  const validScript = (name: string) => pythonName.test(name) && name.length <= 128 &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(?:\.| )/i.test(name);
  for (const name of names) {
    if (!validScript(name) || !scripts[name].trim()) {
      throw Error('请检查脚本文件名和内容，' + name);
    }
  }
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw Error('脚本文件名重复');
  const tool: RoleTool = { yaml, json, scripts, name: info.name, conditions: conditions.trim() };
  if (!json.trim()) return tool;
  let protocol;
  try { protocol = JSON.parse(json); } catch (error) { throw Error('参数 JSON 格式有误，' + (error as Error).message); }
  if (!object(protocol) || typeof protocol.script !== 'string' || !validScript(protocol.script)) {
    throw Error('参数 JSON 的 script 请填写包内的 .py 文件名，例如 count.py');
  }
  if (protocol.parameters !== undefined && !object(protocol.parameters)) throw Error('parameters 应为参数名与参数定义组成的对象');
  for (const [name, field] of Object.entries(protocol.parameters ?? {})) {
    if (!identifier.test(name)) throw Error('参数名无效，' + name);
    if (!object(field) || typeof field.type !== 'string' || !['string', 'number', 'integer', 'boolean'].includes(field.type) ||
        (field.required !== undefined && typeof field.required !== 'boolean') ||
        (field.description !== undefined && typeof field.description !== 'string')) {
      throw Error('请检查参数 ' + name + ' 的 type、required 和 description');
    }
  }
  tool.protocol = protocol as Protocol;
  return tool;
}

export function missingFile(tool: RoleTool) {
  if (!tool.protocol) return '缺少参数 JSON';
  if (!Object.hasOwn(tool.scripts, tool.protocol.script)) return '缺少脚本 ' + tool.protocol.script;
  return '';
}
