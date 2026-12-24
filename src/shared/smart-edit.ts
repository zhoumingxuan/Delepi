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

export type EditorProject = ExecutionTarget & { projectId: string; conversationId?: string };
export type EditRequest =
  | { action: 'settings' }
  | { action: 'configure'; settings: EditSettings; apiKey?: string; mcpConfig?: string }
  | { action: 'mcpConfig' }
  | { action: 'testMcp'; mcpConfig: string }
  | { action: 'ask'; id: string; requestId: string; question: string }
  | { action: 'answer'; id: string; requestId: string; questionId: string; answer: string }
  | { action: 'stop' | 'newConversation' | 'close'; id: string };

export type EditResponse = { mcpConfig: string } | { mcpTools: string[] } | { error: string } | { settings: EditSettings } | { done: true };
export type AssistantQuestion = {
  questionId: string;
  callId: string;
  question: string;
  options: string[];
};
export type CompressionStatus = 'in-progress' | 'completed' | 'failed';
export type AssistantUpdate =
  | { type: 'computer'; shortcut: boolean }
  | { type: 'compression'; status: CompressionStatus }
  | ({ type: 'question' } & AssistantQuestion)
  | { type: 'content' | 'reasoning'; delta: string }
  | { type: 'retry' }
  | { type: 'discardMessage' }
  | { type: 'turn'; content: string; thinking?: string; calls: { id: string; name: string; arguments: string }[] }
  | { type: 'result'; id: string; success: boolean; result: string };
export type AssistantEvent = { requestId: string; update: AssistantUpdate };
