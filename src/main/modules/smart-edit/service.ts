import { safeStorage } from 'electron';
import type { AssistantEvent, EditRequest, EditResponse, EditSettings, EditorProject, EditorRect } from '../../../shared/smart-edit';
import { editEfforts } from '../../../shared/smart-edit';
import { snapshotTarget, targetKey, projectDirectory } from '../../../shared/project-ssh';
import { ProjectFileError } from '../project-files/common';
import { askAssistant, type History } from './agent';
import { connectMcp, parseMcpConfig, type EditMcp } from './mcp';
import { cleanAbandonedScratch } from './temporary';

type Stored = Omit<EditSettings, 'hasKey' | 'hasMcp'> & { secret?: string; mcpSecret?: string };
type Session = { project: EditorProject; history: History; mcp?: EditMcp; controller?: AbortController };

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
  capture: (rect: EditorRect) => Promise<string | undefined>, actions: {
    activeMemoryItems: (project: EditorProject) => unknown[];
    preparePython: () => Promise<void>;
    send: (event: AssistantEvent) => void;
  }) {
  const sessions = new Map<string, Session>();
  void cleanAbandonedScratch().catch(() => {});
  function release(session?: Session) {
    session?.controller?.abort();
    session?.mcp?.close();
    if (session) session.mcp = undefined;
  }
  function close() {
    for (const session of sessions.values()) release(session);
    sessions.clear();
  }
  async function handle(request: EditRequest): Promise<EditResponse> {
    try {
      if (request.action === 'stop' || request.action === 'close') {
        release(sessions.get(request.id));
        if (request.action === 'close') sessions.delete(request.id);
        return { done: true };
      }
      const saved = read() as Partial<Stored> | undefined;
      let stored: Stored = { baseUrl: saved?.baseUrl ?? '', model: saved?.model ?? '', secret: saved?.secret, mcpSecret: saved?.mcpSecret,
        multimodal: saved?.multimodal !== false, showThinking: saved?.showThinking !== false,
        thinkingLevel: saved?.thinkingLevel ?? '' };
      if (request.action === 'mcpConfig') return { mcpConfig: decrypt(stored.mcpSecret) };
      if (request.action === 'testMcp') {
        const mcp = await connectMcp(request.mcpConfig, AbortSignal.timeout(30000));
        try { return { mcpTools: [...mcp.routes.values()].map(t => t.server + ' / ' + t.name) }; }
        finally { mcp.close(); }
      }
      if (request.action === 'configure') {
        stored = configure(stored, request.settings, request.apiKey, request.mcpConfig);
        write(stored);
        close();
      }
      const { secret, mcpSecret, ...fields } = stored;
      const settings = { ...fields, hasKey: !!secret, hasMcp: !!mcpSecret };
      if (request.action !== 'ask') return { settings };
      const { id, requestId, source, question, rect } = request;
      const target = snapshotTarget(request.project);
      const projectId = target.projectId;
      if (!projectId) return { error: '此文件未从项目中打开，无法使用智能助手。' };
      if (!settings.baseUrl || !settings.model) return { error: '请先在「设置 → 智能助手」中配置模型。' };
      const session: Session = sessions.get(id) ?? {
        project: { ...target, projectId, conversationId: request.project.conversationId }, history: [],
      };
      const { project } = session;
      if (project.projectId !== projectId || targetKey(project) !== targetKey(target) ||
        projectDirectory(project) !== projectDirectory(target)) return { error: '请在文件所属项目的编辑器中提问。' };
      if (session.controller) return { error: '请等待当前回答完成。' };
      const controller = new AbortController();
      session.controller = controller;
      sessions.set(id, session);
      const { signal } = controller;
      try {
        const image = settings.multimodal && rect && !source.selection ? await capture(rect).catch(() => undefined) : undefined;
        signal.throwIfAborted();
        if (mcpSecret && !session.mcp) {
          const mcp = await connectMcp(decrypt(mcpSecret), signal);
          signal.throwIfAborted();
          session.mcp = mcp;
        }
        const history = await askAssistant(settings, decrypt(secret), {
          source, question, image, mcp: session.mcp, history: session.history, project, signal,
          active: actions.activeMemoryItems(project), preparePython: actions.preparePython,
          emit: update => { if (!signal.aborted) actions.send({ requestId, update }); },
        });
        signal.throwIfAborted();
        session.history = history;
        return { done: true };
      } finally { session.controller = undefined; }
    } catch (error) {
      return { error: error instanceof Error ? error.message : '智能助手暂时无法回答，请重试。' };
    }
  }
  return { handle, close };
}
