import { spawn } from 'node:child_process';
import path from 'node:path';
import { DEFAULT_TIMEOUT_SECONDS, MAX_OUTPUT_LENGTH } from '../constants';
import { pythonManager } from '../modules/python';
import { killProcessTree } from '../utils/process-kill';
import { markTaskProcessClosed, registerTaskProcess } from './task-job-list';
import { closeJobHandle, createJobForChild } from './win-job-object';
import type { ToolRuntimeContext } from './runtime-context';

// Windows 内置解释器使用 ._pth 隔离路径，需显式加入包内辅助模块所在目录。
const launch = [
  'import sys, runpy, os',
  'sys.argv = sys.argv[1:]',
  'sys.path.insert(0, os.path.dirname(sys.argv[0]))',
  'runpy.run_path(sys.argv[0], run_name="__main__")',
].join('\n');

export async function runRoleScript(script: string, argv: string[], { signal, jobList, runDir }: ToolRuntimeContext) {
  signal?.throwIfAborted();
  const python = pythonManager.getPythonPath();
  if (!python || python !== pythonManager.getPythonExePath()) {
    throw Error(pythonManager.getStatus().error || '内置 Python 尚未就绪');
  }
  const child = spawn(python, ['-B', '-X', 'utf8', '-c', launch, script, ...argv], {
    cwd: runDir || path.dirname(script), windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  const job = createJobForChild(child);
  registerTaskProcess(jobList, child.pid, 'mcp', false, child);
  let timedOut = false;
  const stop = () => killProcessTree(child, 'mcp', job);
  const timer = setTimeout(() => { timedOut = true; stop(); }, DEFAULT_TIMEOUT_SECONDS * 1000);
  signal?.addEventListener('abort', stop, { once: true });
  let stdout = '', stderr = '';
  const limit = MAX_OUTPUT_LENGTH + 1;
  child.stdout.setEncoding('utf8').on('data', data => { if (stdout.length < limit) stdout += data.slice(0, limit - stdout.length); });
  child.stderr.setEncoding('utf8').on('data', data => { if (stderr.length < limit) stderr += data.slice(0, limit - stderr.length); });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (child.pid) markTaskProcessClosed(jobList, child.pid, timedOut ? 'timeout' : signal?.aborted ? 'abort' : 'natural', code);
    signal?.throwIfAborted();
    return { returncode: timedOut ? 124 : code ?? 1, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    closeJobHandle(job);
  }
}
