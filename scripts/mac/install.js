// macOS 原生安装器，使用系统 JavaScript for Automation 运行。
ObjC.import('AppKit');

function run() {
  const ui = Application.currentApplication();
  ui.includeStandardAdditions = true;
  const files = $.NSFileManager.defaultManager;
  const source = ObjC.unwrap($.NSBundle.mainBundle.resourcePath) + '/Delepi.app';
  const slim = ObjC.unwrap($.NSBundle.mainBundle.bundleIdentifier) === 'com.delepi.updater';
  const resources = '/Contents/Resources';
  const marker = '/.delepi-slim';
  const url = path => $.NSURL.fileURLWithPath(path);
  const bundleId = 'com.delepi.app';
  const running = () => $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
  const exists = path => files.fileExistsAtPath(path);
  const valid = path => files.isExecutableFileAtPath(path + '/Contents/MacOS/Delepi') &&
    ObjC.unwrap($.NSBundle.bundleWithPath(path).bundleIdentifier) === bundleId;
  const system = '/Applications/Delepi.app';
  const personal = ObjC.unwrap($.NSHomeDirectory()) + '/Applications/Delepi.app';
  const apps = running();
  const current = apps.count ? ObjC.unwrap(apps.objectAtIndex(0).bundleURL.path) : '';
  const target = current || (!exists(system) && (exists(personal) || !files.isWritableFileAtPath('/Applications'))
    ? personal : system);
  const updating = exists(target);
  const folder = ObjC.unwrap($(target).stringByDeletingLastPathComponent);

  try {
    if (!valid(source) || Boolean(exists(source + resources + marker)) !== slim) throw Error('安装包不完整，请重新下载。');
    if (slim && !updating) throw Error('未找到已安装的 Delepi。请使用完整安装包。');
    if (updating && (!valid(target) || ObjC.unwrap($(target).stringByResolvingSymlinksInPath) !== target)) {
      throw Error('安装位置已有其他文件，请先检查 ' + target + '。');
    }
    if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(folder, true, null, null) ||
        !files.isWritableFileAtPath(folder)) throw Error('无法写入 ' + folder + '，请检查目录权限。');

    Progress.totalUnitCount = 3;
    Progress.description = '正在退出 Delepi…';
    for (let i = 0; i < apps.count; i++) {
      const app = apps.objectAtIndex(i);
      // JXA 将无参数的 Objective-C 方法映射为属性。请求退出后仍须等待进程结束。
      app.terminate;
    }
    const deadline = Date.now() + 60000;
    while (running().count) {
      if (Date.now() >= deadline) throw Error('Delepi 仍在运行，安装已取消。');
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));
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
            url(to), url(from), null, $.NSFileManagerItemReplacementUsingNewMetadataOnly, null, error)
        : files.moveItemAtPathToPathError(from, to, error);
      if (!saved) throw Error(ObjC.unwrap(error[0].localizedDescription));
    };
    if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(stage, false, null, error)) {
      throw Error(ObjC.unwrap(error[0].localizedDescription));
    }
    try {
      const next = stage + '/Delepi.app';
      copy(source, next);
      // 首次从全量版切到主程序更新包，保留原组件，不往已签名的新应用里写文件。
      // 后续主程序更新不再复制组件。复制失败时旧应用仍可使用内置版本。
      if (slim && !exists(target + resources + marker)) {
        const runtime = folder + '/.Delepi-runtime';
        const pending = stage + '/runtime';
        if (exists(runtime) && (!exists(runtime + marker) || ObjC.unwrap($(runtime).stringByResolvingSymlinksInPath) !== runtime)) {
          throw Error('无法保留原有组件，请检查 ' + runtime + '。');
        }
        if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(pending, false, null, error)) {
          throw Error(ObjC.unwrap(error[0].localizedDescription));
        }
        copy(source + resources + marker, pending + marker);
        for (const name of ['/python', '/git']) {
          if (exists(target + resources + name)) copy(target + resources + name, pending + name);
        }
        replace(pending, runtime, exists(runtime));
      }
      Progress.completedUnitCount = 2;
      if (running().count) throw Error('Delepi 已重新打开，安装已取消。');
      if (updating && !valid(target)) throw Error('安装位置已变化，请重新安装。');
      replace(next, target, updating);
    } finally {
      if (exists(stage)) files.removeItemAtPathError(stage, null);
    }
    Progress.completedUnitCount = 3;
  } catch (error) {
    ui.displayAlert(updating ? '更新未完成' : '安装未完成', { message: error.message, as: 'critical' });
    return;
  }

  const choice = ui.displayDialog(updating ? 'Delepi 已更新。' : 'Delepi 已安装。', {
    withTitle: updating ? '更新完成' : '安装完成', buttons: ['稍后', '立即启动'], defaultButton: '立即启动',
  });
  if (choice.buttonReturned === '立即启动' && !running().count) {
    if (!valid(target) || !$.NSWorkspace.sharedWorkspace.openURL(url(target))) {
      ui.displayAlert('请从“应用程序”手动启动 Delepi。');
    }
  }
}
