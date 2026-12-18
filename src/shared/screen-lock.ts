export const screenLockChannel = 'screen-lock';
export const screenLockChanged = 'screen-lock:changed';

export type LockState = { enabled: boolean; locked: boolean };
export type LockRequest =
  | { action: 'status' }
  | { action: 'unlock'; password: string }
  | { action: 'configure'; current: string; next: string | null };

export type ScreenLockApi = {
  request: (request: LockRequest) => Promise<LockState | { error: string }>;
  onChange: (listener: (state: LockState | { error: string }) => void) => () => void;
};
