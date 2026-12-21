import { desktop } from '../modules/task-server/desktop';
import { dialog } from 'electron';
import { openStore, type ProjectRoot } from '../modules/project-files/version-store';
import { changes, versions } from '../modules/project-files/versions';
import { MAX_OUTPUT_LENGTH } from '../constants';
import { buildToolResult } from './result';
import type { ToolRuntimeContext } from './runtime-context';
import { ProjectFileError } from '../modules/project-files/common';

function parse(input: unknown) {
  const command = (input as { command?: unknown })?.command;
  if (typeof command !== 'string' || command.length > 4096 || /[\0\r\n]/.test(command)) {
    throw new ProjectFileError('请输入一条 Git 命令');
  }
  const parts: string[] = [];
  const token = /\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?=\s|$)/y;
  const line = command.trim();
  while (token.lastIndex < line.length) {
    const match = token.exec(line);
    if (!match) throw new ProjectFileError('请检查 Git 命令的引号');
    parts.push(match[1] ?? match[2] ?? match[3]);
  }
  if (parts[0] === 'git') parts.shift();
  if (!parts.length) throw new ProjectFileError('请输入一条 Git 命令');
  const op = parts.shift()!;
  const sep = parts.indexOf('--');
  const args = sep < 0 ? parts : parts.slice(0, sep);
  const files = sep < 0 ? [] : parts.slice(sep + 1);
  if (files.length > 1 || files.some(f => !f || /[:\\]/.test(f) ||
      f.split('/').some(s => !s || s === '.' || s === '..' || /^\.git$/i.test(s)))) {
    throw new ProjectFileError('请用 -- 指定一个项目内的相对路径');
  }
  return { op, args, file: files[0] };
}

async function confirmCommit(target: ProjectRoot, relative: string, message: string, signal?: AbortSignal) {
  const view = await versions({ action: 'compare', target, relative });
  if (!view || 'error' in view) throw new ProjectFileError(view?.error ?? '无法读取文件');
  if (!view.changed) throw new ProjectFileError('没有可提交的更改');
  const root = typeof target === 'string' ? target : target.username + '@' + target.host + ':' + target.port + ' ' + target.directory;
  signal?.throwIfAborted();
  const options: Electron.MessageBoxOptions = {
    type: 'question', title: '确认 Git 提交', message: '提交这一个文件的更改？',
    detail: [root, relative, message, typeof target === 'string' ? '' : '提交到本机版本库', view.patch?.slice(0, 800)].filter(Boolean).join('\n'),
    buttons: ['取消', '确认提交'], cancelId: 0, defaultId: 0, noLink: true,
  };
  const answer = await (desktop ? desktop.call('confirmGit', options) : dialog.showMessageBox(options));
  if (answer.response !== 1 || signal?.aborted) throw new ProjectFileError('已取消提交');
  const result = await versions({ action: 'save', target, relative, message, last: view.last, version: view.version });
  if (!result || 'error' in result) throw new ProjectFileError(result?.error ?? '提交失败');
  return result.last;
}

async function query(input: unknown, { executionTarget, signal }: ToolRuntimeContext) {
  const target = executionTarget?.kind === 'ssh' ? executionTarget.ssh : executionTarget?.projectDirectory;
  if (!target) throw new ProjectFileError('当前任务未绑定项目目录');
  signal?.throwIfAborted();
  const { op, args, file } = parse(input);
  if (op === 'commit' && args.length === 2 && args[0] === '-m' && args[1].trim() && args[1].length <= 120 && file) {
    return confirmCommit(target, file, args[1], signal);
  }
  const allowed: Record<string, RegExp> = {
    status: /^(?:-s|--short|--porcelain|--branch|-b|-sb)$/,
    diff: /^(?:HEAD|--stat|--name-only|--name-status|--cached|--staged|-U[0-9]{1,2})$/,
    log: /^(?:--oneline|--stat|--name-only|--no-merges|-n?[1-9]\d?|--max-count=[1-9]\d?)$/,
    show: /^(?:HEAD(?:~\d{1,3})?|[a-f0-9]{7,64}|--stat|--name-only|--oneline)$/,
    'ls-files': /^(?:--stage|-s)$/,
    'rev-parse': /^(?:--short|HEAD|--abbrev-ref)$/,
    branch: /^(?:--list|--show-current|-a|-v)$/,
    '--version': /^$/,
  };
  if (!Object.hasOwn(allowed, op) || args.some(arg => !allowed[op].test(arg)) ||
      (file && !['status', 'diff', 'log', 'show', 'ls-files'].includes(op))) {
    throw new ProjectFileError('不支持该 Git 命令或参数');
  }
  const store = await openStore(target, false, signal);
  if (typeof target !== 'string' && (op === 'status' || op === 'diff')) {
    if (args.some(arg => !['-s', '--short', '--porcelain', 'HEAD', '--name-only', '--name-status'].includes(arg))) {
      throw new ProjectFileError('远端仅支持工作文件与本机版本对比');
    }
    const result = file && op === 'diff' && !args.includes('--name-only') && !args.includes('--name-status')
      ? { files: [{ relative: file, status: 'M' }] } : await changes(target);
    if ('error' in result) throw new ProjectFileError(result.error);
    const lines: string[] = [];
    for (const item of result.files) {
      signal?.throwIfAborted();
      if (file && file !== item.relative) continue;
      if (op === 'status' || args.includes('--name-status')) lines.push(item.status + '\t' + item.relative);
      else if (args.includes('--name-only')) lines.push(item.relative);
      else {
        if (!file && item.status === 'A') continue;
        const view = await versions({ action: 'compare', target, relative: item.relative });
        lines.push(view && 'error' in view ? view.error : view?.patch ?? (item.relative + ' ' + (view?.notice || '')));
      }
      if (lines.join('\n').length > MAX_OUTPUT_LENGTH) break;
    }
    if ('notice' in result && result.notice) lines.push(result.notice);
    return lines.join('\n');
  }
  if (op === 'diff' || op === 'show') args.unshift('--no-ext-diff', '--no-textconv');
  if (op === 'log' && !args.some(arg => /\d/.test(arg))) args.unshift('-20');
  if (op === 'ls-files' && typeof target !== 'string') {
    return store.head ? store.text('ls-tree', '-r', '--name-only', 'HEAD', '--', file || '.') : '';
  }
  const scope = ['log', 'diff', 'status', 'ls-files'].includes(op) || file ? ['--', file || '.'] : [];
  return store.text(op, ...args, ...scope);
}

export const gitTool = {
  config: {
    name: 'git', displayName: 'Git 版本管理',
    buildDescription: (remote: boolean) => `
    - Git 版本管理工具
    - a.可查询项目状态、差异与历史，拉取和提交等等所有Git命令。
    - b.若有明确发起 Git 提交需求或得到Git 提交授权，则允许发起提交；否则禁止自行发起提交。
    ${remote ? '- 项目文件位于【目标环境】，Git 仓库位于【本机环境】。' : ''}
    `,
  },
  parameters: {
    type: 'object', additionalProperties: false, required: ['command'],
    properties: {
      command: {
        type: 'string',
        description: '必填。单条 Git 命令，最多指定一个相对于【项目主目录】的文件路径。',
      },
    },
  },
  async execute(input: unknown, context: ToolRuntimeContext) {
    try {
      const output = await query(input, context);
      context.signal?.throwIfAborted();
      return buildToolResult({ success: true, code: 'OK', message: 'Git 操作完成',
        data: { stdout: output.slice(0, MAX_OUTPUT_LENGTH), truncated: output.length > MAX_OUTPUT_LENGTH } });
    } catch (error) {
      return buildToolResult({ success: false, code: 'GIT_ERROR', message: context.signal?.aborted ? '已取消' :
        error instanceof ProjectFileError ? error.message : '无法访问项目版本库' });
    }
  },
};
