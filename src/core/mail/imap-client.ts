import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions as TlsConnectionOptions, type TLSSocket } from 'node:tls';
import type { MailEndpoint } from './mail-endpoint';
import { maskAuthCode } from './smtp-client';

export type ImapFailureStage = 'connect' | 'auth' | 'recv' | 'timeout';

export interface ImapFailure {
  ok: false;
  stage: ImapFailureStage;
  error: string;
}

export type ImapResult<T> = { ok: true; data: T } | ImapFailure;

export interface RawImapMessage {
  uid: number;
  internalDateRaw: string;
  body: Buffer;
}

export interface ImapFetchResult {
  uidvalidity: number;
  uidnext: number;
  messages: RawImapMessage[];
}

export interface ImapAuthParams {
  endpoint: MailEndpoint;
  mailbox: string;
  authCode: string;
  timeoutMs?: number;
  tlsOptions?: TlsConnectionOptions;
  socketFactory?: (endpoint: MailEndpoint) => Promise<Socket>;
}

class ImapStageError extends Error {
  readonly stage: ImapFailureStage;

  constructor(stage: ImapFailureStage, message: string) {
    super(message);
    this.name = 'ImapStageError';
    this.stage = stage;
  }
}

export type ImapToken =
  | { kind: 'atom'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'literal'; value: Buffer }
  | { kind: 'list'; items: ImapToken[] };

export interface ImapResponse {
  tag: string;
  status: string;
  tokens: ImapToken[];
}

interface ParseOk {
  ok: true;
  response: ImapResponse;
  consumed: number;
}
interface ParseNeedMore {
  ok: false;
  needMore: true;
}
interface ParseError {
  ok: false;
  needMore: false;
  error: string;
}
type ParseOutcome = ParseOk | ParseNeedMore | ParseError;

export function parseImapResponseAt(buffer: Buffer): ParseOutcome {
  let i = 0;
  while (i < buffer.length && buffer[i] !== 0x20 && buffer[i] !== 0x0d && buffer[i] !== 0x0a) {
    i += 1;
  }
  if (i >= buffer.length) {
    return { ok: false, needMore: true };
  }
  const tag = buffer.subarray(0, i).toString('latin1');
  while (i < buffer.length && (buffer[i] === 0x20 || buffer[i] === 0x09)) {
    i += 1;
  }

  const root: ImapToken[] = [];
  const stack: ImapToken[][] = [root];
  const push = (token: ImapToken): void => {
    stack[stack.length - 1].push(token);
  };

  for (;;) {
    if (i >= buffer.length) {
      return { ok: false, needMore: true };
    }
    const byte = buffer[i];
    if (byte === 0x0d) {
      if (i + 1 >= buffer.length) {
        return { ok: false, needMore: true };
      }
      i += buffer[i + 1] === 0x0a ? 2 : 1;
      break;
    }
    if (byte === 0x0a) {
      i += 1;
      break;
    }
    if (byte === 0x20 || byte === 0x09) {
      i += 1;
      continue;
    }
    if (byte === 0x28) {
      const list: ImapToken[] = [];
      push({ kind: 'list', items: list });
      stack.push(list);
      i += 1;
      continue;
    }
    if (byte === 0x29) {
      if (stack.length > 1) {
        stack.pop();
      }
      i += 1;
      continue;
    }
    if (byte === 0x22) {
      let j = i + 1;
      let text = '';
      let closed = false;
      while (j < buffer.length) {
        const inner = buffer[j];
        if (inner === 0x5c) {
          if (j + 1 >= buffer.length) {
            return { ok: false, needMore: true };
          }
          text += String.fromCharCode(buffer[j + 1]);
          j += 2;
          continue;
        }
        if (inner === 0x22) {
          closed = true;
          j += 1;
          break;
        }
        text += String.fromCharCode(inner);
        j += 1;
      }
      if (!closed) {
        return { ok: false, needMore: true };
      }
      push({ kind: 'string', value: text });
      i = j;
      continue;
    }
    if (byte === 0x7b) {
      let j = i + 1;
      let digits = '';
      while (j < buffer.length && buffer[j] >= 0x30 && buffer[j] <= 0x39) {
        digits += String.fromCharCode(buffer[j]);
        j += 1;
      }
      const isLiteral = digits.length > 0 && j < buffer.length && buffer[j] === 0x7d;
      if (isLiteral) {
        j += 1;
        if (j >= buffer.length) {
          return { ok: false, needMore: true };
        }
        if (buffer[j] === 0x0d) {
          if (j + 1 >= buffer.length) {
            return { ok: false, needMore: true };
          }
          if (buffer[j + 1] !== 0x0a) {
            return { ok: false, needMore: false, error: 'IMAP literal 头后缺少 CRLF' };
          }
          j += 2;
        } else if (buffer[j] === 0x0a) {
          j += 1;
        } else {
          return { ok: false, needMore: false, error: 'IMAP literal 头后缺少换行' };
        }
        const length = Number(digits);
        if (!Number.isFinite(length) || length < 0 || length > 64 * 1024 * 1024) {
          return { ok: false, needMore: false, error: `IMAP literal 长度非法：${digits}` };
        }
        if (buffer.length < j + length) {
          return { ok: false, needMore: true };
        }
        push({ kind: 'literal', value: buffer.subarray(j, j + length) });
        i = j + length;
        continue;
      }
    }
    let k = i;
    while (k < buffer.length) {
      const inner = buffer[k];
      if (inner === 0x20 || inner === 0x09 || inner === 0x0d || inner === 0x0a || inner === 0x28 || inner === 0x29) {
        break;
      }
      k += 1;
    }
    if (k >= buffer.length) {
      return { ok: false, needMore: true };
    }
    push({ kind: 'atom', value: buffer.subarray(i, k).toString('utf8') });
    i = k;
  }

  const response = buildResponse(tag, root);
  return { ok: true, response, consumed: i };
}

function buildResponse(tag: string, root: ImapToken[]): ImapResponse {
  if (tag === '+') {
    return { tag, status: 'CONTINUATION', tokens: root };
  }
  if (tag === '*') {
    return { tag, status: 'UNTAGGED', tokens: root };
  }
  const first = root[0];
  const status = first && first.kind === 'atom' ? first.value.toUpperCase() : '';
  return { tag, status, tokens: root };
}

export function flattenTokens(tokens: ImapToken[], out: ImapToken[] = []): ImapToken[] {
  for (const token of tokens) {
    if (token.kind === 'list') {
      flattenTokens(token.items, out);
      continue;
    }
    out.push(token);
  }
  return out;
}

export function extractResponseCodeNumber(responses: ImapResponse[], code: string): number {
  const wanted = `[${code.toUpperCase()}`;
  for (const response of responses) {
    const flat = flattenTokens(response.tokens);
    for (let i = 0; i < flat.length; i += 1) {
      const token = flat[i];
      if (token.kind !== 'atom' || token.value.toUpperCase() !== wanted) {
        continue;
      }
      const next = flat[i + 1];
      if (next && next.kind === 'atom') {
        const parsed = Number(next.value.replace(/\]$/, ''));
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
    }
  }
  return 0;
}

export function parseFetchResponses(responses: ImapResponse[]): RawImapMessage[] {
  const byUid = new Map<number, RawImapMessage>();
  for (const response of responses) {
    if (response.tag !== '*' || response.status !== 'UNTAGGED') {
      continue;
    }
    const flat = flattenTokens(response.tokens);
    const hasFetch = flat.some((token) => token.kind === 'atom' && token.value.toUpperCase() === 'FETCH');
    if (!hasFetch) {
      continue;
    }
    let uid = 0;
    let internalDateRaw = '';
    let body: Buffer | null = null;
    for (let i = 0; i < flat.length; i += 1) {
      const token = flat[i];
      if (token.kind === 'atom') {
        const upper = token.value.toUpperCase();
        if (upper === 'UID') {
          const next = flat[i + 1];
          if (next && next.kind === 'atom' && /^\d+$/.test(next.value)) {
            uid = Number(next.value);
          }
        } else if (upper === 'INTERNALDATE') {
          const next = flat[i + 1];
          if (next && next.kind === 'string') {
            internalDateRaw = next.value;
          } else if (next && next.kind === 'atom') {
            internalDateRaw = next.value;
          }
        }
      } else if (token.kind === 'literal') {
        if (body === null || token.value.length > body.length) {
          body = token.value;
        }
      }
    }
    if (uid <= 0) {
      continue;
    }
    const existing = byUid.get(uid);
    if (!existing) {
      byUid.set(uid, { uid, internalDateRaw, body: body ?? Buffer.alloc(0) });
      continue;
    }
    if (!existing.internalDateRaw && internalDateRaw) {
      existing.internalDateRaw = internalDateRaw;
    }
    if (body && body.length > existing.body.length) {
      existing.body = body;
    }
  }
  return [...byUid.values()].sort((a, b) => a.uid - b.uid);
}

export function parseSearchResponse(responses: ImapResponse[]): number[] {
  const uids = new Set<number>();
  for (const response of responses) {
    if (response.tag !== '*' || response.status !== 'UNTAGGED') {
      continue;
    }
    const flat = flattenTokens(response.tokens);
    const head = flat[0];
    if (!head || head.kind !== 'atom' || head.value.toUpperCase() !== 'SEARCH') {
      continue;
    }
    for (let i = 1; i < flat.length; i += 1) {
      const token = flat[i];
      if (token.kind === 'atom' && /^\d+$/.test(token.value)) {
        uids.add(Number(token.value));
      }
    }
  }
  return [...uids].sort((a, b) => a - b);
}

interface ResponseWaiter {
  resolve: (response: ImapResponse) => void;
  reject: (error: Error) => void;
}

export class ImapResponseReader {
  private buffer: Buffer = Buffer.alloc(0);
  private queue: ImapResponse[] = [];
  private waiter: ResponseWaiter | null = null;
  private fatal: Error | null = null;
  private socket: Socket | null = null;
  private readonly onData = (chunk: Buffer): void => {
    this.feed(chunk);
  };
  private readonly onError = (error: Error): void => {
    this.fail(new ImapStageError('connect', `IMAP socket 错误：${error.message}`));
  };
  private readonly onClose = (): void => {
    this.fail(new ImapStageError('connect', 'IMAP 连接已被对端关闭'));
  };
  private readonly onTimeout = (): void => {
    this.fail(new ImapStageError('timeout', 'IMAP 空闲超时，已销毁连接'));
  };

  attach(socket: Socket): void {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.on('timeout', this.onTimeout);
  }

  detach(): void {
    const socket = this.socket;
    if (!socket) {
      return;
    }
    socket.removeListener('data', this.onData);
    socket.removeListener('error', this.onError);
    socket.removeListener('close', this.onClose);
    socket.removeListener('timeout', this.onTimeout);
    this.socket = null;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.queue = [];
    this.fatal = null;
  }

  get failed(): boolean {
    return this.fatal !== null;
  }

  next(): Promise<ImapResponse> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    if (this.fatal) {
      return Promise.reject(this.fatal);
    }
    return new Promise<ImapResponse>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  fail(error: Error): void {
    if (!this.fatal) {
      this.fatal = error;
    }
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = null;
      waiter.reject(this.fatal);
    }
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      try {
        socket.destroy();
      } catch {
      }
    }
  }

  private feed(chunk: Buffer): void {
    if (this.fatal || !chunk || chunk.length === 0) {
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const outcome = parseImapResponseAt(this.buffer);
      if (outcome.ok) {
        this.buffer = this.buffer.subarray(outcome.consumed);
        this.deliver(outcome.response);
        continue;
      }
      if (outcome.needMore) {
        return;
      }
      this.fail(new ImapStageError('recv', `IMAP 响应解析失败：${outcome.error}`));
      return;
    }
  }

  private deliver(response: ImapResponse): void {
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = null;
      waiter.resolve(response);
      return;
    }
    this.queue.push(response);
  }
}

const DEFAULT_TIMEOUT_MS = 45_000;

function quoteImapString(value: string): string {
  const cleaned = String(value ?? '').replace(/[\r\n]/g, '');
  return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function describeResponse(response: ImapResponse): string {
  const flat = flattenTokens(response.tokens);
  const text = flat
    .map((token) => {
      if (token.kind === 'atom' || token.kind === 'string') {
        return token.value;
      }
      if (token.kind === 'literal') {
        return `<literal ${token.value.length}B>`;
      }
      return '';
    })
    .filter((part) => part.length > 0)
    .join(' ');
  return `${response.status} ${text}`.trim().slice(0, 300);
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function openSocket(
  endpoint: MailEndpoint,
  timeoutMs: number,
  tlsOptions: TlsConnectionOptions | undefined,
  stage: ImapFailureStage,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(new ImapStageError(stage, `IMAP 建连失败（${endpoint.host}:${endpoint.port}）：${error.message}`));
    };
    if (endpoint.encryption === 'ssl') {
      const socket = tlsConnect({
        host: endpoint.host,
        port: endpoint.port,
        ...(isIpLiteral(endpoint.host) ? {} : { servername: endpoint.host }),
        rejectUnauthorized: true,
        ...tlsOptions,
      });
      socket.setTimeout(timeoutMs);
      socket.once('secureConnect', () => resolve(socket));
      socket.once('error', onError);
      return;
    }
    const socket = netConnect({ host: endpoint.host, port: endpoint.port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => resolve(socket));
    socket.once('error', onError);
  });
}

function upgradeSocketToTls(
  socket: Socket,
  host: string,
  timeoutMs: number,
  tlsOptions: TlsConnectionOptions | undefined,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const secured = tlsConnect({
      socket,
      ...(isIpLiteral(host) ? {} : { servername: host }),
      rejectUnauthorized: true,
      ...tlsOptions,
    });
    secured.setTimeout(timeoutMs);
    secured.once('secureConnect', () => resolve(secured));
    secured.once('error', (error: Error) => {
      reject(new ImapStageError('connect', `IMAP STARTTLS 升级失败：${error.message}`));
    });
  });
}

async function runCommand(
  reader: ImapResponseReader,
  socket: Socket,
  tag: string,
  command: string,
  label: string,
  stage: ImapFailureStage,
): Promise<{ tagged: ImapResponse; untagged: ImapResponse[] }> {
  socket.write(`${tag} ${command}\r\n`, 'utf8');
  const untagged: ImapResponse[] = [];
  for (;;) {
    const response = await reader.next();
    if (response.tag !== tag) {
      if (response.tag === '*') {
        untagged.push(response);
        continue;
      }
      if (response.tag === '+') {
        throw new ImapStageError(stage, `${label} 收到意外的续行请求`);
      }
      continue;
    }
    if (response.status !== 'OK') {
      throw new ImapStageError(stage, `${label} 失败（${describeResponse(response)}）`);
    }
    return { tagged: response, untagged };
  }
}

async function readGreeting(reader: ImapResponseReader): Promise<ImapResponse> {
  const response = await reader.next();
  const statusText = describeResponse(response);
  if (response.tag === '*' && (response.status === 'UNTAGGED')) {
    const flat = flattenTokens(response.tokens);
    const head = flat[0];
    const word = head && head.kind === 'atom' ? head.value.toUpperCase() : '';
    if (word === 'OK' || word === 'PREAUTH') {
      return response;
    }
    throw new ImapStageError('connect', `IMAP 服务端问候异常（${statusText}）`);
  }
  throw new ImapStageError('connect', `IMAP 服务端问候异常（${statusText}）`);
}

interface SessionContext {
  socket: Socket;
  reader: ImapResponseReader;
  nextTag: () => string;
  uidvalidity: number;
  uidnext: number;
}

async function withImapSession<T>(
  params: ImapAuthParams,
  action: (context: SessionContext) => Promise<T>,
): Promise<ImapResult<T>> {
  const timeoutMs = typeof params.timeoutMs === 'number' && params.timeoutMs > 0 ? Math.floor(params.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const endpoint = params.endpoint;
  let socket: Socket | null = null;
  const reader = new ImapResponseReader();
  const deadline = setTimeout(() => {
    reader.fail(new ImapStageError('timeout', `IMAP 操作超时（${timeoutMs}ms），已销毁连接`));
  }, timeoutMs);

  try {
    socket = params.socketFactory
      ? await params.socketFactory(endpoint)
      : await openSocket(endpoint, timeoutMs, params.tlsOptions, 'connect');
    socket.setTimeout(timeoutMs);
    reader.attach(socket);
    await readGreeting(reader);

    let tagSeq = 0;
    const nextTag = (): string => {
      tagSeq += 1;
      return `A${String(tagSeq).padStart(3, '0')}`;
    };

    if (endpoint.encryption === 'starttls' && !params.socketFactory) {
      const startTls = await runCommand(reader, socket, nextTag(), 'STARTTLS', 'STARTTLS', 'connect');
      if (startTls.tagged.status !== 'OK') {
        throw new ImapStageError('connect', 'STARTTLS 未被服务端接受');
      }
      reader.detach();
      reader.reset();
      const secured = await upgradeSocketToTls(socket, endpoint.host, timeoutMs, params.tlsOptions);
      socket = secured;
      reader.attach(secured);
    }

    const login = await runCommand(
      reader,
      socket,
      nextTag(),
      `LOGIN ${quoteImapString(params.mailbox)} ${quoteImapString(params.authCode)}`,
      'LOGIN',
      'auth',
    );
    if (login.tagged.status !== 'OK') {
      throw new ImapStageError('auth', 'LOGIN 未被服务端接受');
    }

    try {
      await runCommand(
        reader,
        socket,
        nextTag(),
        'ID ("name" "Delepi" "version" "1.0")',
        'ID',
        'recv',
      );
    } catch {
    }

    const selected = await runCommand(reader, socket, nextTag(), 'EXAMINE "INBOX"', 'EXAMINE INBOX', 'recv');
    const uidvalidity = extractResponseCodeNumber(selected.untagged, 'UIDVALIDITY');
    const uidnext = extractResponseCodeNumber(selected.untagged, 'UIDNEXT');

    const context: SessionContext = { socket, reader, nextTag, uidvalidity, uidnext };
    const result = await action(context);

    try {
      socket.write(`${nextTag()} LOGOUT\r\n`, 'utf8');
      await Promise.race([
        reader.next().then(() => undefined).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 800)),
      ]);
      socket.end();
    } catch {
    }
    return { ok: true, data: result };
  } catch (error) {
    return toFailure(error, params.authCode);
  } finally {
    clearTimeout(deadline);
    reader.detach();
    if (socket && !socket.destroyed) {
      try {
        socket.destroy();
      } catch {
      }
    }
  }
}

function toFailure(error: unknown, authCode: string): ImapFailure {
  const message = error instanceof Error ? error.message : String(error);
  const stage: ImapFailureStage = error instanceof ImapStageError ? error.stage : 'recv';
  return { ok: false, stage, error: maskAuthCode(message, authCode).slice(0, 500) };
}

async function sessionCommand(
  context: SessionContext,
  command: string,
  label: string,
  stage: ImapFailureStage,
): Promise<{ tagged: ImapResponse; untagged: ImapResponse[] }> {
  return runCommand(context.reader, context.socket, context.nextTag(), command, label, stage);
}

export async function imapSelfTest(params: ImapAuthParams): Promise<ImapResult<{ uidvalidity: number; uidnext: number }>> {
  return withImapSession(params, async (context) => ({
    uidvalidity: context.uidvalidity,
    uidnext: context.uidnext,
  }));
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatImapSearchDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getDate())}-${MONTH_ABBR[date.getMonth()]}-${date.getFullYear()}`;
}

export async function imapPollSinceDate(
  params: ImapAuthParams & { sinceDate: string; maxUids?: number },
): Promise<ImapResult<ImapFetchResult>> {
  const sinceDate = String(params.sinceDate ?? '').trim();
  if (!/^\d{1,2}-[A-Za-z]{3}-\d{4}$/.test(sinceDate)) {
    return { ok: false, stage: 'recv', error: `sinceDate 非法（须为 DD-Mon-YYYY）：${sinceDate.slice(0, 40)}` };
  }
  const maxUids = typeof params.maxUids === 'number' && params.maxUids > 0 ? Math.floor(params.maxUids) : 50;
  return withImapSession(params, async (context) => {
    const searched = await sessionCommand(context, `UID SEARCH SINCE ${sinceDate}`, 'UID SEARCH SINCE', 'recv');
    const candidates = parseSearchResponse(searched.untagged).slice(-maxUids);
    const messages: RawImapMessage[] = [];
    if (candidates.length > 0) {
      const fetched = await sessionCommand(
        context,
        `UID FETCH ${candidates.join(',')} (INTERNALDATE BODY.PEEK[])`,
        'UID FETCH',
        'recv',
      );
      messages.push(...parseFetchResponses(fetched.untagged));
    }
    return { uidvalidity: context.uidvalidity, uidnext: context.uidnext, messages };
  });
}
