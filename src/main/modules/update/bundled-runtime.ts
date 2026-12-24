import { existsSync } from 'node:fs';
import path from 'node:path';

// 只有 Mac 主程序更新包使用安装器保留的组件。全量安装仍使用应用内的版本。
export function bundledRuntimePath(name: 'git' | 'python') {
  const resources = process.resourcesPath;
  return process.platform === 'darwin' && existsSync(path.join(resources, '.delepi-slim'))
    ? path.resolve(resources, '../../..', '.Delepi-runtime', name)
    : path.join(resources, name);
}
