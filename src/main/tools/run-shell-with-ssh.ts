import { randomUUID } from 'node:crypto';
import type { Client, ClientChannel } from 'ssh2';
import type { ProjectSsh, SshCredentials } from '../../shared/project-ssh';
import {
  DEFAULT_TIMEOUT_SECONDS, TOOL_TIMEOUT_MAX_SECONDS, MAX_COMMAND_LENGTH, MAX_OUTPUT_LENGTH,
  ERR_ABORTED, ERR_COMMAND_EXITED_NON_ZERO, ERR_COMMAND_TOO_LONG, ERR_EXECUTION_ERROR,
  ERR_INVALID_ARGUMENT, ERR_INVALID_WORK_DIR, ERR_OK, ERR_TIMEOUT,
} from '../constants';
import { connectSsh, SshError } from '../modules/ssh/client';
import { buildExecutedToolResultData, buildToolResult, truncateToolOutput, type ToolResult } from './result';

type Input = { command?: unknown; run_dir?: unknown; timeout?: unknown; suspend?: unknown; connect_id?: unknown };
type SshLogin = ProjectSsh & { credentials: SshCredentials };
type Connection = { id: number; client: Client; directory: string; disconnected: AbortSignal };

export class RunShellWithSsh {
  readonly name = 'run_shell_with_ssh';
  private readonly lifetime = new AbortController();
  private readonly connections = new Map<number, Connection>();
  private nextId = 1;

  private quote(value: string) {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }

  private shellPath(dir: string) {
    return dir === '~' || dir.startsWith('~/') ? `"$HOME"/${this.quote(dir.slice(2))}` : this.quote(dir);
  }

  // SSH 只复用传输连接。每条命令独立开通道，工作目录和退出状态互不影响。
  private remoteCommand(command: string, root: string, dir: string, suspend: boolean) {
    const relative = dir && !dir.startsWith('/') && dir !== '~' && !dir.startsWith('~/');
    const cwd = relative ? `${root}/${dir}` : dir || root;
    const enter = `cd ${this.shellPath(cwd)} || exit 125`;
    const run = `exec sh -c ${this.quote(command)} </dev/null`;
    return suspend ? `${enter}; printf '%s\\n' "$$"; ${run} >/dev/null 2>&1` : `${enter}; ${run}`;
  }

  destroy() {
    this.lifetime.abort();
    for (const { client } of this.connections.values()) client.destroy();
    this.connections.clear();
  }

  private async connect({ credentials, ...target }: SshLogin, signal: AbortSignal): Promise<Connection> {
    signal.throwIfAborted();
    const id = this.nextId++;
    const disconnected = new AbortController();
    const client = await connectSsh(target, signal, () => {
      this.connections.delete(id);
      disconnected.abort();
    }, credentials);
    if (signal.aborted || disconnected.signal.aborted) {
      client.destroy();
      signal.throwIfAborted();
      throw new SshError('failed');
    }
    const connection = { id, client, directory: target.directory, disconnected: disconnected.signal };
    this.connections.set(id, connection);
    return connection;
  }

  // 登录资料单独由调用方提供。仅新建连接时解密，不进入模型参数或工具结果。
  async run(input: Input, getLogin: () => Promise<SshLogin>, request?: AbortSignal): Promise<ToolResult> {
    const signal = request ? AbortSignal.any([request, this.lifetime.signal]) : this.lifetime.signal;
    const id = input.connect_id;
    const connection = typeof id === 'number' ? this.connections.get(id) : undefined;
    const fail = (code: string, message: string) => buildToolResult({
      success: false, code, message, data: { current_connect_id: connection?.id ?? null },
    });
    if (id !== undefined && !connection) {
      return fail(ERR_INVALID_ARGUMENT, '未能找到对应connect_id的连接，或已经销毁');
    }
    if (signal.aborted) return fail(ERR_ABORTED, '远端命令已取消');
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || /[\r\n\0]/.test(command)) return fail(ERR_INVALID_ARGUMENT, 'command 必须为单行命令');
    if (command.length > MAX_COMMAND_LENGTH) return fail(ERR_COMMAND_TOO_LONG, `命令行超过 ${MAX_COMMAND_LENGTH} 字符`);
    const dir = input.run_dir ?? '';
    if (typeof dir !== 'string' || /[\r\n\0]/.test(dir)) return fail(ERR_INVALID_WORK_DIR, 'run_dir 必须为远端目录路径');
    const timeout = typeof input.timeout === 'number' && input.timeout > 0
      ? Math.min(input.timeout, TOOL_TIMEOUT_MAX_SECONDS) : DEFAULT_TIMEOUT_SECONDS;
    try {
      const current = connection ?? await this.connect(await getLogin(), signal);
      const suspend = input.suspend === true;
      const result = await this.execute(current, this.remoteCommand(command, current.directory, dir, suspend), timeout, suspend, signal);
      // 首次命令被取消时调用方拿不到新 ID。已交付的连接可能还在执行其他命令。
      if (!connection && signal.aborted) {
        this.connections.delete(current.id);
        current.client.destroy();
        return fail(ERR_ABORTED, '远端命令已取消');
      }
      return result;
    } catch (error) {
      if (signal.aborted) return fail(ERR_ABORTED, '远端命令已取消');
      return fail(ERR_EXECUTION_ERROR, error instanceof SshError ? error.message : '无法执行远端命令');
    }
  }

  private execute(connection: Connection, command: string, timeout: number, suspend: boolean, signal: AbortSignal) {
    const { id, client, disconnected } = connection;
    return new Promise<ToolResult>(resolve => {
      let channel: ClientChannel | undefined;
      let stdout = '', stderr = '';
      let finished = false;
      const timer = setTimeout(() => cancel(ERR_TIMEOUT, 124, `远端命令执行超时（${timeout} 秒）`), timeout * 1000);
      function finish(code: string, returncode: number, message: string, pid?: number) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        disconnected.removeEventListener('abort', lost);
        resolve(buildToolResult({
          success: code === ERR_OK, code, message,
          data: buildExecutedToolResultData({
            returncode, stdout: pid ? '' : truncateToolOutput(stdout), stderr: truncateToolOutput(stderr),
            execId: randomUUID(), responseId: randomUUID(),
            extra: { current_connect_id: disconnected.aborted ? null : id, ...(pid && { pid }) },
          }),
        }));
      }
      function cancel(code: string, returncode: number, message: string) {
        finish(code, returncode, message);
        channel?.signal('TERM');
        channel?.close();
      }
      const abort = () => cancel(ERR_ABORTED, 130, '远端命令已取消');
      const lost = () => finish(ERR_EXECUTION_ERROR, -1, 'SSH 连接已断开，无法确认命令执行结果');
      const failed = () => finish(ERR_EXECUTION_ERROR, -1, '远端命令通道异常');
      if (signal.aborted) return abort();
      if (disconnected.aborted) return lost();
      signal.addEventListener('abort', abort, { once: true });
      disconnected.addEventListener('abort', lost, { once: true });
      try {
        client.exec(command, (error, stream) => {
          if (error) return failed();
          channel = stream;
          stream.on('error', failed);
          stream.stderr.on('error', failed);
          if (finished) {
            stream.signal('TERM');
            return stream.close();
          }
          // 始终消费两路输出，达到截断长度后不再累积。
          stream.stderr.setEncoding('utf8').on('data', (text: string) => {
            if (stderr.length <= MAX_OUTPUT_LENGTH) stderr += text.slice(0, MAX_OUTPUT_LENGTH + 1 - stderr.length);
          });
          stream.setEncoding('utf8').on('data', (text: string) => {
            if (stdout.length <= MAX_OUTPUT_LENGTH) stdout += text.slice(0, MAX_OUTPUT_LENGTH + 1 - stdout.length);
            if (suspend && /^\d+\n$/.test(stdout)) finish(ERR_OK, 0, '远端进程已启动', Number(stdout));
          });
          stream.once('close', (status?: number) => {
            if (typeof status !== 'number') return failed();
            if (status === 0) finish(ERR_OK, status, '远端命令执行完成');
            else finish(ERR_COMMAND_EXITED_NON_ZERO, status, `远端命令执行失败，退出码 ${status}`);
          });
        });
      } catch { failed(); }
    });
  }
}
