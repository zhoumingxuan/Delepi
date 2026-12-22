import type { Client, ClientChannel } from 'ssh2';
import { PROJECT_REMOTE_TIMEOUT_MS, type ProjectSsh } from '../../../shared/project-ssh';
import type { TerminalEvent, TerminalRequest } from '../../../shared/ssh-terminal';
import { connectSsh, SshError } from './client';

function startShell(directory: string) {
  const home = directory === '~' || directory.startsWith('~/');
  const literal = (home ? directory.slice(2) : directory).replaceAll("'", "'\\''");
  const dir = (home ? '"$HOME"/' : '') + "'" + literal + "'";
  return 'cd ' + dir + ' || exit 125; exec "${SHELL:-/bin/sh}" -i';
}

function validSize(cols: number, rows: number) {
  return [cols, rows].every(value => Number.isInteger(value) && value > 0 && value <= 4096);
}

// 每个窗口独占连接。连接尝试以 controller 区分，旧连接的迟到事件不能关闭新终端。
export function createTerminal(target: ProjectSsh, emit: (event: TerminalEvent) => void) {
  let attempt: AbortController | undefined;
  let connection: Client | undefined;
  let channel: ClientChannel | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pending = 0;

  function close(reason?: string) {
    const current = attempt;
    attempt = undefined;
    clearTimeout(timer);
    current?.abort();
    channel = undefined;
    connection?.destroy();
    connection = undefined;
    pending = 0;
    if (current && reason) emit({ state: 'closed', reason });
  }

  async function open(cols: number, rows: number) {
    if (attempt || !validSize(cols, rows)) return;
    const current = attempt = new AbortController();
    const lost = () => {
      if (attempt === current && connection) close('连接已断开');
    };
    // 除 SSH 握手和认证外，预留 10 秒启动远端 Shell。
    timer = setTimeout(() => close('连接超时'), PROJECT_REMOTE_TIMEOUT_MS + 10_000);
    try {
      const client = await connectSsh(target, current.signal, lost);
      if (current.signal.aborted) return void client.destroy();
      connection = client;
      client.exec(startShell(target.directory), { pty: { term: 'xterm-256color', cols, rows } }, (error, stream) => {
        if (current.signal.aborted) return;
        if (error) return close('无法启动终端，请检查远端是否允许交互式 Shell');
        clearTimeout(timer);
        channel = stream;
        const output = (chunk: Buffer) => {
          if (channel !== stream) return;
          pending += chunk.length;
          if (pending >= 256 * 1024) {
            stream.pause();
            stream.stderr.pause();
          }
          emit({ state: 'output', data: new Uint8Array(chunk) });
        };
        stream.on('error', lost);
        stream.stderr.on('error', lost);
        stream.once('close', (code?: number) => {
          if (channel !== stream) return;
          close(code === 125 ? '无法进入项目目录' : typeof code === 'number' ? '终端已退出' : '连接已断开');
        });
        emit({ state: 'ready' });
        stream.on('data', output);
        stream.stderr.on('data', output);
      });
    } catch (error) {
      if (attempt === current) close(error instanceof SshError ? error.message : '无法连接远端');
    }
  }

  function receive(request: TerminalRequest) {
    if (request?.action === 'close') return close();
    if (request?.action === 'open') return void open(request.cols, request.rows);
    if (!channel || !request) return;
    if (request.action === 'input' && typeof request.data === 'string') channel.write(request.data);
    if (request.action === 'resize' && validSize(request.cols, request.rows)) {
      channel.setWindow(request.rows, request.cols, 0, 0);
    }
    if (request.action === 'read' && Number.isSafeInteger(request.bytes) && request.bytes > 0) {
      pending = Math.max(0, pending - request.bytes);
      if (pending < 64 * 1024 && channel.isPaused()) {
        channel.resume();
        channel.stderr.resume();
      }
    }
  }
  return { receive, close };
}
