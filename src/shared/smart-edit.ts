import type { ExecutionTarget } from './project-ssh';

export const editEfforts = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface EditSettings {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  hasMcp: boolean;
  multimodal: boolean;
  thinkingLevel: typeof editEfforts[number];
  showThinking: boolean;
}

export type EditSource = {
  kind: 'text' | 'word' | 'sheet';
  name: string;
  path: string;
  text?: string;
  selection?: boolean;
};
export type EditorProject = ExecutionTarget & { projectId: string; conversationId?: string };
export type EditorRect = { panel?: string; x: number; y: number; width: number; height: number };
export type EditRequest =
  | { action: 'settings' }
  | { action: 'configure'; settings: EditSettings; apiKey?: string; mcpConfig?: string }
  | { action: 'mcpConfig' }
  | { action: 'testMcp'; mcpConfig: string }
  | { action: 'ask'; id: string; requestId: string; project: EditorProject; source: EditSource; question: string; rect?: EditorRect }
  | { action: 'stop' | 'close'; id: string };

export type EditResponse = { mcpConfig: string } | { mcpTools: string[] } | { error: string } | { settings: EditSettings } | { done: true };
export type AssistantUpdate =
  | { type: 'content' | 'reasoning'; delta: string }
  | { type: 'retry' }
  | { type: 'turn'; content: string; thinking?: string; calls: { id: string; name: string; arguments: string }[] }
  | { type: 'result'; id: string; success: boolean; result: string };
export type AssistantEvent = { requestId: string; update: AssistantUpdate };
