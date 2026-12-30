import { app, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

// 安装器在独立进程里退出旧应用。主进程结束后仍要等待安装器退出，再卸载本次挂载的映像。
export async function launchMacInstaller(file: string) {
  const mount = await mkdtemp(path.join(app.getPath('temp'), 'delepi-install-'));
  const run = promisify(execFile);
  let attached = false;
  try {
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file]);
    attached = true;
    // 服务端只约定映像名。按挂载后实际提供的入口选择安装器。
    const updater = path.join(mount, '更新 Delepi.app');
    const installer = (await stat(updater).catch(() => null))?.isDirectory()
      ? updater : path.join(mount, '安装 Delepi.app');
    if (!(await stat(installer).catch(() => null))?.isDirectory()) {
      // 兼容旧版只有 Delepi.app 的全量映像，仍由 Finder 打开。
      if ((await stat(path.join(mount, 'Delepi.app')).catch(() => null))?.isDirectory() &&
          !await shell.openPath(mount)) return;
      throw Error('未找到 Mac 安装器');
    }
    // 多份安装共存时，让更新器定位发起更新的应用包。
    const target = path.resolve(process.resourcesPath, '../..');
    const child = spawn('/bin/sh', ['-c',
      '/usr/bin/open -n -W "$1" --args "--delepi-target=$3"; /usr/bin/hdiutil detach "$2" && /bin/rmdir "$2"',
      'delepi-install', installer, mount, target], { detached: true, cwd: '/', stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  } catch (error) {
    if (attached) await run('/usr/bin/hdiutil', ['detach', mount]).catch(() => {});
    await rmdir(mount).catch(() => {});
    throw error;
  }
}
