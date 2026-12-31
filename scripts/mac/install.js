// macOS 原生安装器，使用系统 JavaScript for Automation 运行。
ObjC.import('AppKit');

function run() {
  const ui = Application.currentApplication();
  ui.includeStandardAdditions = true;
  const files = $.NSFileManager.defaultManager;
  // JXA 将 JavaScript 的 null 转为 NSNull，Objective-C 的空参数需传 nil。
  const nil = $();
  const source = ObjC.unwrap($.NSBundle.mainBundle.resourcePath) + '/Delepi.app';
  const slim = ObjC.unwrap($.NSBundle.mainBundle.bundleIdentifier) === 'com.delepi.updater';
  const resources = '/Contents/Resources';
  const marker = '/.delepi-slim';
  const url = path => $.NSURL.fileURLWithPath(path);
  const bundleId = 'com.delepi.app';
  // JXA 返回的 NSArray.count 可能是字符串 "0"，用 JS 数组长度判断。
  const applications = () => {
    try { return ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId)) || []; }
    catch (_) { return []; }
  };
  const appPath = app => {
    try {
      const location = app.bundleURL;
      return !location || location.isNil() ? '' : ObjC.unwrap(location.path);
    } catch (_) { return ''; }
  };
  const exists = path => files.fileExistsAtPath(path);
  const valid = path => files.isExecutableFileAtPath(path + '/Contents/MacOS/Delepi') &&
    ObjC.unwrap($.NSBundle.bundleWithPath(path).bundleIdentifier) === bundleId;
  const system = '/Applications/Delepi.app';
  const personal = ObjC.unwrap($.NSHomeDirectory()) + '/Applications/Delepi.app';
  let target;
  let updating = false;
  const running = () => applications().filter(app => appPath(app) === target);
  const wait = () => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));

  try {
    const prefix = '--delepi-target=';
    const arg = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments).find(value => value.startsWith(prefix));
    if (arg) {
      target = arg.slice(prefix.length);
      if (!exists(target)) throw Error('发起更新的应用已移动，请重新打开后再试。');
    } else {
      const paths = [...new Set(applications().map(appPath).filter(Boolean))];
      if (paths.length > 1) {
        const selected = ui.chooseFromList(paths, { withPrompt: '请选择要更新的 Delepi' });
        if (!selected) return;
        target = selected[0];
      } else {
        target = paths[0] || (!exists(system) && (exists(personal) || !files.isWritableFileAtPath('/Applications'))
          ? personal : system);
      }
    }
    updating = exists(target);
    const folder = ObjC.unwrap($(target).stringByDeletingLastPathComponent);

    if (!valid(source) || Boolean(exists(source + resources + marker)) !== slim) throw Error('安装包不完整，请重新下载。');
    if (slim && !updating) throw Error('未找到已安装的 Delepi。请使用完整安装包。');
    const direct = path => ObjC.unwrap($(path).stringByResolvingSymlinksInPath) === path;
    if (updating && (!valid(target) || !direct(target))) {
      throw Error('安装位置已有其他文件，请先检查 ' + target + '。');
    }
    if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(folder, true, nil, nil) ||
        !files.isWritableFileAtPath(folder)) throw Error('无法写入 ' + folder + '，请检查目录权限。');

    const runtime = folder + '/.Delepi-runtime';
    const wasSlim = updating && exists(target + resources + marker);
    const migrate = slim && !wasSlim;
    const managed = () => exists(runtime + marker) && direct(runtime);
    const checkRuntime = () => {
      if (exists(runtime) && !managed()) throw Error('无法保留原有组件，请检查 ' + runtime + '。');
    };
    if (migrate) checkRuntime();

    // 命令行组件不一定在 NSRunningApplication 中。只按可执行文件路径匹配，不读取命令参数。
    const roots = [target + '/'];
    if ((wasSlim || migrate) && managed()) roots.push(runtime + '/git/', runtime + '/python/');
    const processes = candidates => {
      if (!updating) return [];
      // 只用下方解析出的数字 PID 复查。进程退出或不可见时，ps 可能返回非零，保留其余可读行。
      const flags = candidates ? '-ww -p ' + candidates.map(proc => proc.pid).join(',') : '-axww';
      const output = ui.doShellScript('/bin/ps ' + flags + ' -o pid= -o comm= 2>/dev/null || :');
      const result = [];
      for (const line of output.split(/[\r\n]+/)) {
        const match = /^\s*([1-9]\d*)\s+(\/.*)$/.exec(line);
        if (match && roots.some(root => match[2].startsWith(root)) && !match[2].includes('/../')) {
          result.push({ pid: match[1], path: match[2] });
        }
      }
      return result;
    };
    const ensureClosed = () => {
      if (updating && (!valid(target) || !direct(target))) throw Error('安装位置已变化，请重新安装。');
      if (running().length || processes().length) throw Error('Delepi 已重新打开，安装已取消。');
    };
    Progress.totalUnitCount = 3;
    const apps = running();
    if (apps.length) {
      Progress.description = '正在退出 Delepi…';
      // JXA 将无参数的 Objective-C 方法映射为属性。
      for (const app of apps) {
        try { app.terminate; } catch (_) { /* 以复查结果为准 */ }
      }
      const deadline = Date.now() + 60000;
      while (running().length) {
        if (Date.now() >= deadline) throw Error('Delepi 仍在运行，安装已取消。');
        wait();
      }
    }
    const remaining = processes();
    if (remaining.length) {
      Progress.description = '正在退出 Delepi 组件…';
      for (const proc of remaining) {
        if (proc.path === target + '/Contents/MacOS/Delepi') continue;
        if (!processes([proc]).some(now => now.pid === proc.pid && now.path === proc.path)) continue;
        try { ui.doShellScript('/bin/kill -TERM ' + proc.pid); } catch (_) { /* 以复查结果为准 */ }
      }
      const deadline = Date.now() + 5000;
      while (processes(remaining).length) {
        if (Date.now() >= deadline) throw Error('Delepi 仍在运行，安装已取消。');
        wait();
      }
    }

    Progress.completedUnitCount = 1;
    Progress.description = updating ? '正在更新 Delepi…' : '正在安装 Delepi…';
    const stage = folder + '/.delepi-' + ObjC.unwrap($.NSUUID.UUID.UUIDString);
    const error = Ref();
    const copy = (from, to) => {
      if (!files.copyItemAtPathToPathError(from, to, error)) throw Error(ObjC.unwrap(error[0].localizedDescription));
    };
    const replace = (from, to, overwrite) => {
      const saved = overwrite
        ? files.replaceItemAtURLWithItemAtURLBackupItemNameOptionsResultingItemURLError(
            url(to), url(from), nil, $.NSFileManagerItemReplacementUsingNewMetadataOnly, nil, error)
        : files.moveItemAtPathToPathError(from, to, error);
      if (!saved) throw Error(ObjC.unwrap(error[0].localizedDescription));
    };
    if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(stage, false, nil, error)) {
      throw Error(ObjC.unwrap(error[0].localizedDescription));
    }
    try {
      const next = stage + '/Delepi.app';
      copy(source, next);
      // 首次从全量版切到主程序更新包，保留原组件，不往已签名的新应用里写文件。
      // 后续主程序更新不再复制组件。复制失败时旧应用仍可使用内置版本。
      if (migrate) {
        const pending = stage + '/runtime';
        if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(pending, false, nil, error)) {
          throw Error(ObjC.unwrap(error[0].localizedDescription));
        }
        copy(source + resources + marker, pending + marker);
        for (const name of ['/python', '/git']) {
          if (exists(target + resources + name)) copy(target + resources + name, pending + name);
        }
        checkRuntime();
        ensureClosed();
        replace(pending, runtime, exists(runtime));
      }
      Progress.completedUnitCount = 2;
      ensureClosed();
      replace(next, target, updating);
    } finally {
      if (exists(stage)) files.removeItemAtPathError(stage, nil);
    }
    Progress.completedUnitCount = 3;
  } catch (error) {
    ui.displayAlert(updating ? '更新未完成' : '安装未完成', { message: error.message, as: 'critical' });
    return;
  }

  const choice = ui.displayDialog(updating ? 'Delepi 已更新。' : 'Delepi 已安装。', {
    withTitle: updating ? '更新完成' : '安装完成', buttons: ['稍后', '立即启动'], defaultButton: '立即启动',
  });
  if (choice.buttonReturned === '立即启动' && !running().length) {
    if (!valid(target) || !$.NSWorkspace.sharedWorkspace.openURL(url(target))) {
      ui.displayAlert('请从“应用程序”手动启动 Delepi。');
    }
  }
}
