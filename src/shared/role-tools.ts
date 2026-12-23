import { load, JSON_SCHEMA } from 'js-yaml';

export type ToolFiles = { yaml: string; json: string; scripts: Record<string, string> };
export type RoleTool = ToolFiles & { name: string; conditions: string; protocol?: Protocol };
export type TeamRole = { id: number; name: string; builtin: boolean; members: string[]; toolCount?: number };
export const roleSections = {
  identity: '角色定义',
  workflow: '任务执行逻辑',
  analysis: '专业分析规则',
  constraints: '全局执行约束',
  writing: '表述规范',
} as const;
export type RolePrompt = Record<keyof typeof roleSections, string>;

export function roleSectionText(prompt: RolePrompt, key: keyof RolePrompt): string {
  const content = prompt[key].trim();
  return content ? `# ${roleSections[key]}\n${content}` : '';
}

export type DeliveryType = {
  id: number;
  name: string;
  description: string;
  protocol: 'report' | 'direct';
  prompt: string;
};
export type RoleConfiguration = { deliveryTypeId: number; defaults: RolePrompt; custom: Partial<RolePrompt> };
export type RoleExecution = { prompt: RolePrompt; delivery: DeliveryType };
export type RoleAction =
  | { action: 'list' }
  | { action: 'saveRole'; id?: number; name: string }
  | { action: 'savePrompt'; id: number; deliveryTypeId: number; custom: Partial<RolePrompt> }
  | { action: 'deleteRole'; id: number }
  | { action: 'tools'; id: number }
  | { action: 'saveTool'; id: number; original?: string; files: ToolFiles }
  | { action: 'deleteTool'; id: number; name: string };
export type RoleView = {
  roles: TeamRole[];
  selected?: number;
  tools: ToolFiles[];
  configuration?: RoleConfiguration;
  deliveries?: DeliveryType[];
};
export type RoleApi = (request: RoleAction) => Promise<RoleView>;

type Parameter = { type: 'string' | 'integer' | 'number' | 'boolean'; required?: boolean; description?: string };
type Protocol = { script: string; parameters?: Record<string, Parameter> };
export const maxToolBytes = 1024 * 1024;
export const pythonName = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.py$/iu;
const identifier = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}$/u;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const validScript = (name: string) => pythonName.test(name) && name.length <= 128 &&
  !/^(con|prn|aux|nul|com\d|lpt\d)(?:\.| )/i.test(name);

function readInfo(info: unknown) {
  if (!object(info) || typeof info.name !== 'string' || !identifier.test(info.name)) {
    throw Error('用途 YAML 的 name 请输入 1 至 64 位中英文、数字、下划线、点或短横线，开头不能用点或短横线');
  }
  const conditions = info.applicable_conditions;
  if (typeof conditions !== 'string' || !conditions.trim() || conditions.trim().length > 500) {
    throw Error(info.name + ' 的适用条件不能为空或超过 500 字');
  }
  if (Object.keys(info).some(key => !['name', 'applicable_conditions'].includes(key))) {
    throw Error('用途 YAML 只需 name 和 applicable_conditions');
  }
  return { name: info.name, conditions: conditions.trim() };
}

export function readTools(files: ToolFiles): RoleTool[] {
  const { yaml, json, scripts } = files;
  if (typeof yaml !== 'string' || typeof json !== 'string' || !object(scripts)) throw Error('工具文件格式不正确');
  if (Object.values(scripts).some(value => typeof value !== 'string')) throw Error('脚本内容应为文本');
  if (new TextEncoder().encode(yaml + json + Object.values(scripts).join('')).length > maxToolBytes) {
    throw Error('每个工具包的文本总量不能超过 1 MB');
  }
  let info;
  try { info = load(yaml, { schema: JSON_SCHEMA, maxAliases: 0, maxDepth: 3 }); }
  catch (error) { throw Error('用途 YAML 格式有误，' + (error as Error).message); }
  const interfaces = (Array.isArray(info) ? info : [info]).map(readInfo);
  if (!interfaces.length) throw Error('用途 YAML 至少需要一个接口');
  const keys = new Set<string>();
  for (const { name } of interfaces) {
    if (keys.has(name)) throw Error('接口名称重复，' + name);
    keys.add(name);
  }
  const names = Object.keys(scripts);
  if (names.length > 64) throw Error('每个工具最多支持 64 个脚本');
  for (const name of names) {
    if (!validScript(name) || !scripts[name].trim()) {
      throw Error('请检查脚本文件名和内容，' + name);
    }
  }
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw Error('脚本文件名重复');
  const tools: RoleTool[] = interfaces.map(item => ({ ...item, yaml, json, scripts }));
  if (!json.trim()) return tools;
  let protocols: unknown;
  try { protocols = JSON.parse(json); } catch (error) { throw Error('参数 JSON 格式有误，' + (error as Error).message); }
  if (!object(protocols)) throw Error('参数 JSON 应为对象');
  // 原有单接口协议可直接填写 script。多接口按名称匹配，顺序无关。
  if (typeof protocols.script === 'string') {
    if (tools.length !== 1) throw Error('多个接口请在参数 JSON 中按接口名称分别填写协议');
    tools[0].protocol = readProtocol(protocols);
  } else {
    for (const name of Object.keys(protocols)) {
      if (!keys.has(name)) throw Error('用途 YAML 中没有接口 ' + name);
    }
    for (const tool of tools) {
      if (!Object.hasOwn(protocols, tool.name)) continue;
      try { tool.protocol = readProtocol(protocols[tool.name]); }
      catch (error) { throw Error(tool.name + ' · ' + (error as Error).message); }
    }
  }
  return tools;
}

function readProtocol(protocol: unknown): Protocol {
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
  return protocol as Protocol;
}

export function missingFile(tool: RoleTool) {
  if (!tool.protocol) return '缺少参数 JSON';
  if (!Object.hasOwn(tool.scripts, tool.protocol.script)) return '缺少脚本 ' + tool.protocol.script;
  return '';
}
