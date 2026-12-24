import { safeStorage } from 'electron';
import type { EditRequest, EditResponse, EditSettings } from '../../../shared/smart-edit';
import { editEfforts } from '../../../shared/smart-edit';
import { ProjectFileError } from '../project-files/common';
import { SmartEditAssistant, type AssistantActions } from './agent';
import { connectMcp, parseMcpConfig } from './mcp';
import { cleanAbandonedScratch } from './temporary';

type Stored = Omit<EditSettings, 'hasKey' | 'hasMcp'> & { secret?: string; mcpSecret?: string };

function encrypt(text: string) {
  if (!text.trim()) return undefined;
  if (!safeStorage.isEncryptionAvailable()) throw new ProjectFileError('系统加密存储不可用，无法保存敏感配置');
  return safeStorage.encryptString(text.trim()).toString('base64');
}
const decrypt = (text?: string) => text ? safeStorage.decryptString(Buffer.from(text, 'base64')) : '';

function configure(previous: Stored, input: EditSettings, key?: string, mcpConfig?: string): Stored {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const model = input.model.trim();
  if (!baseUrl || !model) throw new ProjectFileError('请先配置智能助手的接口地址和模型名称');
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
  return { baseUrl, model, secret, mcpSecret, multimodal: input.multimodal !== false, showThinking: input.showThinking !== false,
    thinkingLevel: editEfforts.includes(input.thinkingLevel) ? input.thinkingLevel : '' };
}

export function createSmartEditService(read: () => unknown, write: (value: Stored) => void,
  actions: AssistantActions) {
  let current: { id: string; assistant: SmartEditAssistant } | undefined;
  void cleanAbandonedScratch().catch(() => {});
  function close() {
    current?.assistant.destroy();
    current = undefined;
  }
  async function handle(request: EditRequest): Promise<EditResponse> {
    try {
      const assistant = 'id' in request && current?.id === request.id ? current?.assistant : undefined;
      if (request.action === 'close') {
        if (assistant) close();
        return { done: true };
      }
      if (request.action === 'answer') {
        if (!assistant) return { error: '智能助手已关闭。' };
        assistant.answer(request);
        return { done: true };
      }
      if (request.action === 'stop' || request.action === 'newConversation') {
        if (request.action === 'stop') assistant?.stop();
        else assistant?.newConversation();
        return { done: true };
      }
      const saved = read() as Partial<Stored> | undefined;
      const previous: Stored = { baseUrl: saved?.baseUrl ?? '', model: saved?.model ?? '', secret: saved?.secret, mcpSecret: saved?.mcpSecret,
        multimodal: saved?.multimodal !== false, showThinking: saved?.showThinking !== false,
        thinkingLevel: saved?.thinkingLevel ?? '' };
      if (request.action === 'mcpConfig') return { mcpConfig: decrypt(previous.mcpSecret) };
      if (request.action === 'testMcp') {
        const mcp = await connectMcp(request.mcpConfig, AbortSignal.timeout(30000));
        try { return { mcpTools: [...mcp.routes.values()].map(t => t.server + ' / ' + t.name) }; }
        finally { mcp.close(); }
      }
      const stored = request.action === 'configure'
        ? configure(previous, request.settings, request.apiKey, request.mcpConfig) : previous;
      const { secret, mcpSecret, ...fields } = stored;
      const settings = { ...fields, hasKey: !!secret, hasMcp: !!mcpSecret };
      if (request.action === 'configure') {
        write(stored);
        close();
      }
      if (request.action !== 'ask') return { settings };
      if (!settings.baseUrl || !settings.model) return { error: '请先在「设置 → 智能助手」中配置模型。' };
      if (!current) current = { id: request.id, assistant: new SmartEditAssistant(actions) };
      if (current.id !== request.id) return { error: '智能助手会话已切换。' };
      await current.assistant.askAssistant(settings, decrypt(secret), request, () => decrypt(mcpSecret));
      return { done: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : '智能助手暂时无法回答，请重试。' };
    }
  }
  return { handle, close, stop: () => current?.assistant.stop() };
}
