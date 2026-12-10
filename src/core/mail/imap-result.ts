export type ImapFailureStage = 'connect' | 'auth' | 'recv' | 'timeout';

export interface ImapFailure {
  ok: false;
  stage: ImapFailureStage;
  error: string;
}

export type ImapResult<T> = { ok: true; data: T } | ImapFailure;
