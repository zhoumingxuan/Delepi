import { isDeepStrictEqual } from 'node:util';
import { safeStorage } from 'electron';
import type { EditRequest, EditResponse, EditSettings } from '../../../shared/smart-edit';
import { editEfforts } from '../../../shared/smart-edit';
import { snapshotTarget, targetKey, projectDirectory } from '../../../shared/project-ssh';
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
    confirmMemory: input.confirmMemory !== false,
    thinkingLevel: editEfforts.includes(input.thinkingLevel) ? input.thinkingLevel : '' };
}

export function createSmartEditService(read: () => unknown, write: (value: Stored) => void,
  capture: AssistantActions['capture'], actions: Omit<AssistantActions, 'capture'>) {
  const assistants = new Map<string, SmartEditAssistant>();
  void cleanAbandonedScratch().catch(() => {});
  function release(id: string) {
    assistants.get(id)?.destroy();
    assistants.delete(id);
  }
  function close() {
    for (const id of assistants.keys()) release(id);
  }
  async function handle(request: EditRequest): Promise<EditResponse> {
    try {
      if (request.action === 'open') {
        const target = snapshotTarget(request.project);
        const projectId = target.projectId;
        if (!projectId) return { error: '此文件未从项目中打开，无法使用智能助手。' };
        if (!assistants.has(request.id)) {
          const project = { ...target, projectId, conversationId: request.project.conversationId };
          assistants.set(request.id, new SmartEditAssistant(project, { capture, ...actions }));
        }
        return { done: true };
      }
      if (request.action === 'close') {
        release(request.id);
        return { done: true };
      }
      if (request.action === 'answer') {
        const assistant = assistants.get(request.id);
        if (!assistant) return { error: '智能助手已关闭。' };
        assistant.answer(request);
        return { done: true };
      }
      if (request.action === 'stop' || request.action === 'newConversation') {
        const assistant = assistants.get(request.id);
        if (request.action === 'stop') assistant?.stop();
        else assistant?.newConversation();
        return { done: true };
      }
      const saved = read() as Partial<Stored> | undefined;
      const previous: Stored = { baseUrl: saved?.baseUrl ?? '', model: saved?.model ?? '', secret: saved?.secret, mcpSecret: saved?.mcpSecret,
        multimodal: saved?.multimodal !== false, showThinking: saved?.showThinking !== false,
        confirmMemory: saved?.confirmMemory !== false,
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
        // 单独调整记忆确认从下一次提问生效，保留当前对话和待确认的内容。
        if (stored.confirmMemory !== previous.confirmMemory &&
          isDeepStrictEqual({ ...previous, confirmMemory: stored.confirmMemory }, stored)) {
          return { settings, keepConversation: true };
        }
        for (const assistant of assistants.values()) {
          assistant.stop();
          assistant.newConversation();
        }
      }
      if (request.action !== 'ask') return { settings };
      const target = snapshotTarget(request.project);
      const projectId = target.projectId;
      if (!projectId) return { error: '此文件未从项目中打开，无法使用智能助手。' };
      if (!settings.baseUrl || !settings.model) return { error: '请先在「设置 → 智能助手」中配置模型。' };
      const assistant = assistants.get(request.id);
      if (!assistant) return { error: '智能助手已关闭，请重新打开编辑器。' };
      const { project } = assistant;
      if (project.projectId !== projectId || targetKey(project) !== targetKey(target) ||
        projectDirectory(project) !== projectDirectory(target)) return { error: '请在文件所属项目的编辑器中提问。' };
      await assistant.askAssistant(settings, decrypt(secret), request, () => decrypt(mcpSecret));
      return { done: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : '智能助手暂时无法回答，请重试。' };
    }
  }
  return { handle, close };
}
