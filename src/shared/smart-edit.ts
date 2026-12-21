import type { ExecutionTarget } from './project-ssh';
import type { MemoryRecordInput } from './types/memory';

export const editEfforts = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface EditSettings {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  hasMcp: boolean;
  multimodal: boolean;
  thinkingLevel: typeof editEfforts[number];
  showThinking: boolean;
  confirmMemory: boolean;
}

export type EditSource = {
  kind: 'text' | 'word' | 'sheet';
  name: string;
  path: string;
  text?: string;
  selection?: boolean;
};
export type EditorProject = ExecutionTarget & { projectId: string; conversationId?: string };
export type OpenEditorFile = { path: string; visible: boolean };
export type EditorRect = { panel?: string; x: number; y: number; width: number; height: number };
export type EditRequest =
  | { action: 'settings' }
  | { action: 'configure'; settings: EditSettings; apiKey?: string; mcpConfig?: string }
  | { action: 'mcpConfig' }
  | { action: 'testMcp'; mcpConfig: string }
  | { action: 'open'; id: string; project: EditorProject }
  | { action: 'ask'; id: string; requestId: string; project: EditorProject; source: EditSource; files: OpenEditorFile[]; question: string; rect?: EditorRect }
  | { action: 'answer'; id: string; requestId: string; questionId: string; answer: string }
  | { action: 'stop' | 'newConversation' | 'close'; id: string };

export type EditResponse = { mcpConfig: string } | { mcpTools: string[] } | { error: string } | { settings: EditSettings; keepConversation?: boolean } | { done: true };
export type AssistantMemory = Omit<MemoryRecordInput, 'related_ids'> & { id: number; related_ids?: number[] };
export const memoryChoices = ['录入', '不录入'] as const;
export type AssistantQuestion = {
  questionId: string;
  callId: string;
  question: string;
  options: string[];
  memories?: AssistantMemory[];
};
export type CompressionStatus = 'in-progress' | 'completed' | 'failed';
export type AssistantUpdate =
  | { type: 'compression'; status: CompressionStatus }
  | ({ type: 'question' } & AssistantQuestion)
  | { type: 'content' | 'reasoning'; delta: string }
  | { type: 'retry' }
  | { type: 'turn'; content: string; thinking?: string; calls: { id: string; name: string; arguments: string }[] }
  | { type: 'result'; id: string; success: boolean; result: string };
export type AssistantEvent = { requestId: string; update: AssistantUpdate };
