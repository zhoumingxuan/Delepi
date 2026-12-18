import type { ProjectSsh } from './project-ssh';

export type TerminalRequest =
  | { action: 'open'; target: ProjectSsh; cols: number; rows: number }
  | { action: 'resize'; cols: number; rows: number }
  | { action: 'input'; data: string }
  | { action: 'read'; bytes: number }
  | { action: 'close' };

export type TerminalEvent =
  | { state: 'ready' }
  | { state: 'output'; data: Uint8Array }
  | { state: 'closed'; reason: string };

export interface TerminalApi {
  send: (id: string, request: TerminalRequest) => void;
  listen: (id: string, listener: (event: TerminalEvent) => void) => () => void;
}
