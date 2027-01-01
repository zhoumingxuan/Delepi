// 由安装器在用户授权后运行。重新核对安装源和目标，避免等待授权期间路径发生变化。
ObjC.import('AppKit');

function run(args) {
  const ui = Application.currentApplication();
  ui.includeStandardAdditions = true;
  const files = $.NSFileManager.defaultManager;
  // JXA 将 JavaScript 的 null 转为 NSNull，Objective-C 的空参数需传 nil。
  const nil = $();
  const [source, target, kind, operation] = args;
  const slim = kind === 'slim';
  const updating = operation === 'update';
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
  const running = () => applications().filter(app => appPath(app) === target);
  const wait = () => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));

  if (!target.startsWith('/') || !target.endsWith('.app') || target === source ||
      (!updating && target !== '/Applications/Delepi.app') || Boolean(exists(target)) !== updating) {
    throw Error('安装位置已变化，请重新安装。');
  }
  const folder = ObjC.unwrap($(target).stringByDeletingLastPathComponent);

  if (!valid(source) || Boolean(exists(source + resources + marker)) !== slim) throw Error('安装包不完整，请重新下载。');
  if (slim && !updating) throw Error('未找到已安装的 Delepi。请使用完整安装包。');
  const direct = path => ObjC.unwrap($(path).stringByResolvingSymlinksInPath) === path;
  if (updating && (!valid(target) || !direct(target))) {
    throw Error('安装位置已有其他文件，请先检查 ' + target + '。');
  }
  if (!files.isWritableFileAtPath(folder)) throw Error('无法写入 ' + folder + '，请检查目录权限。');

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
    let output;
    try { output = ui.doShellScript('/bin/ps ' + flags + ' -o pid= -o comm= 2>/dev/null || :'); }
    catch (_) { return []; }
    const result = [];
    for (const line of output.split(/[\r\n]+/)) {
      const match = /^\s*([1-9]\d*)\s+(\/.*)$/.exec(line);
      if (match && roots.some(root => match[2].startsWith(root)) && !match[2].includes('/../') &&
          (!candidates || candidates.some(proc => proc.pid === match[1] && proc.path === match[2]))) {
        result.push({ pid: match[1], path: match[2] });
      }
    }
    return result;
  };
  const ensureClosed = () => {
    if (Boolean(exists(target)) !== updating || (updating && (!valid(target) || !direct(target)))) throw Error('安装位置已变化，请重新安装。');
    if (running().length || processes().length) throw Error('Delepi 已重新打开，安装已取消。');
  };
  const apps = running();
  if (apps.length) {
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
    for (const proc of remaining) {
      if (proc.path === target + '/Contents/MacOS/Delepi' && running().length) continue;
      if (!processes([proc]).some(now => now.pid === proc.pid && now.path === proc.path)) continue;
      try { ui.doShellScript('/bin/kill -TERM ' + proc.pid); } catch (_) { /* 以复查结果为准 */ }
    }
    const deadline = Date.now() + 5000;
    while (processes(remaining).length) {
      if (Date.now() >= deadline) throw Error('Delepi 仍在运行，安装已取消。');
      wait();
    }
  }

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
    ensureClosed();
    replace(next, target, updating);
  } finally {
    if (exists(stage)) files.removeItemAtPathError(stage, nil);
  }
}
