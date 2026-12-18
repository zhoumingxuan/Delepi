import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ProjectFileError } from '../project-files/common';

type Strings = Record<string, string>;
type Server = { command: string; args?: string[]; cwd?: string; env?: Strings } | { url: string; headers?: Strings };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): v is Strings | undefined =>
  v === undefined || object(v) && Object.values(v).every(s => typeof s === 'string');

export function parseMcpConfig(json: string) {
  const servers = new Map<string, Server>();
  if (!json.trim()) return servers;
  let input: unknown;
  try { input = JSON.parse(json); }
  catch { throw new ProjectFileError('MCP 配置需要合法的 JSON'); }
  if (!object(input) || !object(input.mcpServers)) throw new ProjectFileError('请在 mcpServers 下配置 MCP 服务器');
  for (const [name, server] of Object.entries(input.mcpServers)) {
    if (!name.trim() || !object(server)) throw new ProjectFileError('请检查 MCP 服务名称和配置');
    if (server.disabled === true) continue;
    const { type, url, headers, command, args, env, cwd } = server;
    if (typeof command === 'string' && command.trim() && url === undefined && (type === undefined || type === 'stdio') &&
        (args === undefined || Array.isArray(args) && args.every(a => typeof a === 'string')) &&
        strings(env) && (cwd === undefined || typeof cwd === 'string')) {
      servers.set(name, { command, args, cwd, env });
    } else if (typeof url === 'string' && command === undefined && strings(headers) &&
        (type === undefined || type === 'http' || type === 'streamable-http' || type === 'streamableHttp') &&
        URL.canParse(url) && ['http:', 'https:'].includes(new URL(url).protocol)) {
      servers.set(name, { url, headers });
    } else throw new ProjectFileError('请检查 MCP 服务 ' + name + ' 的 stdio 或 Streamable HTTP 配置');
  }
  return servers;
}

// The model sees a unique function name. MCP always receives the original server tool name.
function functionName(server: string, name: string) {
  const raw = 'mcp__' + server + '__' + name;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(raw) && !server.includes('__') && !name.includes('__')) return raw;
  const suffix = createHash('sha256').update(JSON.stringify([server, name])).digest('hex').slice(0, 12);
  return raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50) + '__' + suffix;
}

export async function connectMcp(json: string, signal: AbortSignal) {
  const servers = parseMcpConfig(json);
  const clients: Client[] = [];
  const routes = new Map<string, { client: Client; server: string; name: string }>();
  const tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: object } }> = [];
  function close() {
    signal.removeEventListener('abort', close);
    for (const client of clients.splice(0)) void client.close().catch(() => {});
  }
  signal.addEventListener('abort', close, { once: true });
  for (const [server, config] of servers) {
    try {
      signal.throwIfAborted();
      const client = new Client({ name: 'delepi-smart-edit', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
      clients.push(client);
      const transport = 'command' in config
        ? new StdioClientTransport({ ...config, stderr: 'ignore' })
        : new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
      const options = { signal, timeout: 15000 };
      await client.connect(transport, options);
      const result = await client.listTools({}, options);
      for (const spec of result.tools) {
        const name = functionName(server, spec.name);
        if (routes.has(name)) throw new Error('duplicate tool');
        routes.set(name, { client, server, name: spec.name });
        tools.push({ type: 'function', function: { name, description: [server + ' / ' + spec.name, spec.description].filter(Boolean).join('\n'),
          parameters: spec.inputSchema } });
      }
    } catch {
      close();
      signal.throwIfAborted();
      throw new ProjectFileError('无法连接或读取 MCP 服务 ' + server + ' 的工具，请检查配置与服务状态');
    }
  }
  return { tools, routes, close };
}

export type EditMcp = Awaited<ReturnType<typeof connectMcp>>;
