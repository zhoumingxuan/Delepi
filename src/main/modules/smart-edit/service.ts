import type { ProjectPath } from '../../../shared/project-files';
import { safeStorage } from 'electron';
import type { EditRequest, EditResponse, EditSettings, EditSource } from '../../../shared/smart-edit';
import { editEfforts } from '../../../shared/smart-edit';
import { officeLimit, ProjectFileError, requireVersion } from '../project-files/common';
import { readLocal, replaceLocal } from '../project-files/local';
import { withProjectPath } from '../ssh/directory';
import { readSnapshot, replaceSnapshot } from '../ssh/project-file';
import { createAgent, type EditAgent, type Memory } from './agent';
import { textDraft } from './draft';
import { officeDraft } from './office';
import { draftDiff } from './diff';
import { cleanAbandonedDrafts } from './temporary';
import { connectMcp, parseMcpConfig } from './mcp';

type Stored = Omit<EditSettings, 'hasKey' | 'hasMcp'> & { secret?: string; mcpSecret?: string };
type Session = {
  source: EditSource;
  agent?: EditAgent;
  busy: boolean;
  ready: boolean;
  controller: AbortController;
};

async function officeFile(source: Exclude<EditSource, { kind: 'text' }>, signal: AbortSignal, bytes?: Buffer) {
  const { file, version, kind } = source;
  const path = file.kind === 'local' ? file.path : file.relative;
  if (!path.toLowerCase().endsWith(kind === 'word' ? '.docx' : '.xlsx')) throw new ProjectFileError('不支持此文件格式');
  if (file.kind === 'local') {
    const original = await readLocal(path, officeLimit);
    requireVersion(original, version);
    signal.throwIfAborted();
    if (bytes) await replaceLocal(original, bytes, officeLimit);
    return original.bytes;
  }
  const result = await withProjectPath(file.target, file.relative, '无法访问远端文件', async (sftp, path) => {
    const original = await readSnapshot(sftp, path, officeLimit);
    requireVersion(original, version);
    signal.throwIfAborted();
    if (bytes) await replaceSnapshot(sftp, path, original, bytes, officeLimit);
    return original.bytes;
  });
  if ('error' in result) throw new ProjectFileError(result.error);
  return result;
}

function encrypt(text: string) {
  if (!text.trim()) return undefined;
  if (!safeStorage.isEncryptionAvailable()) throw new ProjectFileError('系统加密存储不可用，无法保存敏感配置');
  return safeStorage.encryptString(text.trim()).toString('base64');
}
const decrypt = (text?: string) => text ? safeStorage.decryptString(Buffer.from(text, 'base64')) : '';

function configure(previous: Stored, input: EditSettings, key?: string, mcpConfig?: string): Stored {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const model = input.model.trim();
  const enabled = input.enabled === true;
  if (enabled && (!baseUrl || !model)) throw new ProjectFileError('请先配置智能编辑的接口地址和模型名称');
  if (baseUrl) {
    const url = URL.canParse(baseUrl) && new URL(baseUrl);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new ProjectFileError('请填写完整的 HTTP 或 HTTPS 接口地址，不含密钥、参数和片段');
    }
  }
  let secret = previous.secret;
  if (secret && baseUrl !== previous.baseUrl && key === undefined) throw new ProjectFileError('接口地址已更改，请重新输入或清除密钥');
  if (key !== undefined) secret = encrypt(key);
  if (mcpConfig !== undefined) parseMcpConfig(mcpConfig);
  const mcpSecret = mcpConfig === undefined ? previous.mcpSecret : encrypt(mcpConfig);
  return { enabled, baseUrl, model, mcpSecret,
    multimodal: input.multimodal !== false, secret, showThinking: input.showThinking === true,
    thinkingLevel: editEfforts.includes(input.thinkingLevel) ? input.thinkingLevel : '' };
}

export function createSmartEditService(read: () => unknown, write: (value: Stored) => void,
  capture: (rect: Electron.Rectangle & { panel?: string }) => Promise<string | undefined>, memory?: Memory,
  onSaved?: (file: ProjectPath) => void) {
  const sessions = new Map<string, Session>();
  void cleanAbandonedDrafts().catch(() => {});
  let stored: Stored | undefined;
  function cancel(id: string) {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.controller.abort();
    session?.agent?.close();
  }
  function close() { for (const id of sessions.keys()) cancel(id); }
  async function handle(request: EditRequest): Promise<EditResponse> {
    let owned: Session | undefined;
    let fallback = '智能编辑配置不可用';
    try {
      if (!stored) {
        const saved = read() as Partial<Stored> | undefined;
        stored = { enabled: saved?.enabled === true, baseUrl: saved?.baseUrl ?? '', model: saved?.model ?? '',
          multimodal: saved?.multimodal !== false, thinkingLevel: saved?.thinkingLevel ?? '',
          showThinking: saved?.showThinking === true, secret: saved?.secret, mcpSecret: saved?.mcpSecret };
      }
      if (request.action === 'mcpConfig') return { mcpConfig: decrypt(stored.mcpSecret) };
      if (request.action === 'testMcp') {
        const mcp = await connectMcp(request.mcpConfig, AbortSignal.timeout(30000));
        try { return { mcpTools: [...mcp.routes.values()].map(t => t.server + ' / ' + t.name) }; }
        finally { mcp.close(); }
      }
      if (request.action === 'configure') {
        const updated = configure(stored, request.settings, request.apiKey, request.mcpConfig);
        write(updated);
        stored = updated;
        close();
      }
      const { secret, mcpSecret, ...fields } = stored;
      const settings = { ...fields, hasKey: !!secret, hasMcp: !!mcpSecret };
      if (request.action === 'settings' || request.action === 'configure') return { settings };
      const { id } = request;
      if (request.action === 'cancel') {
        cancel(id);
        return { done: true };
      }
      if (!settings.enabled || !settings.model || !settings.baseUrl) return { error: '请先在设置的智能助手中启用智能编辑' };
      const existing = sessions.get(id);
      if (existing?.busy) return { error: '正在处理，请稍候' };
      if (request.action === 'apply') {
        if (!existing?.ready || !existing.agent) return { error: '草稿已失效，请重新生成' };
        owned = existing;
        owned.busy = true;
        const { source, controller } = existing;
        if (source.kind !== 'text') {
          fallback = '无法保存文件，请检查文件是否被占用以及目录权限';
          await officeFile(source, controller.signal, existing.agent.draft.serialize!());
          onSaved?.(source.file);
        }
        const draft = existing.agent.draft.result();
        cancel(id);
        return { done: true, text: draft && 'text' in draft ? draft.text : undefined };
      }
      if (request.action !== 'screen' && (!('instruction' in request) || !request.instruction.trim() || request.instruction.length > 8000)) {
        return { error: '请输入 1 至 8000 字的编辑要求' };
      }
      if (request.action === 'start') {
        if (existing || sessions.size >= 8) return { error: '请先关闭其他未完成的智能编辑' };
        const { source } = request;
        owned = { source, busy: true, ready: false, controller: new AbortController() };
        sessions.set(id, owned);
        const { signal } = owned.controller;
        fallback = '无法读取文档，请检查文件是否加密或损坏';
        const draft = source.kind === 'text' ? textDraft(source.text) : officeDraft(source.kind, await officeFile(source, signal));
        signal.throwIfAborted();
        fallback = '无法解密智能编辑密钥，请重新填写并保存';
        const key = decrypt(secret);
        const mcpConfig = decrypt(mcpSecret);
        fallback = '智能编辑连接失败，请核对专用模型、接口地址和密钥';
        const { conversationId, projectId } = request.origin ?? {};
        const agent = await createAgent(settings, key, source, draft, memory, { conversationId, projectId }, mcpConfig, signal);
        if (signal.aborted) { agent.close(); return { error: '已停止' }; }
        owned.agent = agent;
      } else {
        if (!existing?.agent) return { error: '草稿已失效，请重新生成' };
        if (existing.agent.wantsScreen !== (request.action === 'screen')) return { error: '草稿状态已变化' };
        owned = existing;
        owned.busy = true;
        owned.ready = false;
      }
      fallback = '智能编辑请求失败，请检查专用模型配置及工具调用支持';
      const signal = AbortSignal.any([owned.controller.signal, AbortSignal.timeout(120000)]);
      const image = request.action === 'screen' && settings.multimodal && request.rect
        ? await capture(request.rect).catch(() => undefined) : undefined;
      const response = await owned.agent!.run('instruction' in request ? request.instruction : '', signal, image,
        request.action === 'reply' && request.approvePython === true, request.action === 'reply' && request.approveMcp === true);
      if (settings.showThinking && ('question' in response || 'summary' in response)) {
        response.thinking = owned.agent!.takeThinking();
      }
      if ('summary' in response) {
        const { source } = owned;
        const lines = (side: 'before' | 'after') => response.changes!.map(c =>
          c.label + '  │  ' + c[side].replace(/\r?\n/g, ' ↵ ')).join('\n') + '\n';
        const before = source.kind === 'text' ? source.text : lines('before');
        const after = source.kind === 'text' ? response.text! : lines('after');
        fallback = '生成差异失败，请缩小编辑范围';
        response.patch = await draftDiff(source.name, before, after, signal);
      }
      signal.throwIfAborted();
      owned.ready = 'summary' in response;
      owned.busy = false;
      return response;
    } catch (error) {
      if (owned && 'id' in request && sessions.get(request.id) === owned) cancel(request.id);
      if (error instanceof ProjectFileError) return { error: error.message };
      if (error instanceof Error && error.name === 'TimeoutError') return { error: '智能编辑请求超时，请重试' };
      const status = error instanceof Error && error.message.match(/\b[45]\d\d\b/)?.[0];
      return { error: fallback + (status ? '（HTTP ' + status + '）' : '') };
    }
  }
  return { handle, close, resetSettings() { stored = undefined; close(); } };
}
