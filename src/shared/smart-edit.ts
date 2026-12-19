import type { ProjectPath } from './project-files';

export const editEfforts = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface EditSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  hasMcp: boolean;
  multimodal: boolean;
  thinkingLevel: typeof editEfforts[number];
  showThinking: boolean;
}

export type EditSource =
  | { kind: 'text'; name: string; text: string; selection: boolean }
  | { kind: 'word' | 'sheet'; name: string; file: ProjectPath; version: string };

export type EditOrigin = { conversationId?: string; projectId?: string };
export type EditRequest =
  | { action: 'settings' }
  | { action: 'configure'; settings: EditSettings; apiKey?: string; mcpConfig?: string }
  | { action: 'mcpConfig' }
  | { action: 'testMcp'; mcpConfig: string }
  | { action: 'start'; id: string; source: EditSource; instruction: string; origin?: EditOrigin }
  | { action: 'reply'; id: string; instruction: string; approvePython?: boolean; approveMcp?: boolean }
  | { action: 'screen'; id: string; rect?: { panel?: string; x: number; y: number; width: number; height: number } }
  | { action: 'apply' | 'cancel'; id: string };

export type OfficeChange = { label: string; before: string; after: string };
export type EditResponse =
  | { error: string }
  | { settings: EditSettings }
  | { mcpConfig: string }
  | { mcpTools: string[] }
  | { capture: true }
  | { done: true; text?: string }
  | { question: string; options: string[]; pythonCode?: string; mcpArgs?: string; thinking?: string }
  | { summary: string; text?: string; changes?: OfficeChange[]; patch?: string; thinking?: string };
