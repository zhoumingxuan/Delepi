// macOS 原生安装器，使用系统 JavaScript for Automation 运行。
ObjC.import('AppKit');

function run() {
  const ui = Application.currentApplication();
  ui.includeStandardAdditions = true;
  const files = $.NSFileManager.defaultManager;
  const payload = ObjC.unwrap($.NSBundle.mainBundle.resourcePath);
  const source = payload + '/Delepi.app';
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
        target = paths[0] || (!exists(system) && exists(personal) ? personal : system);
      }
    }
    updating = exists(target);

    if (!valid(source) || Boolean(exists(source + resources + marker)) !== slim) throw Error('安装包不完整，请重新下载。');
    if (slim && !updating) throw Error('未找到已安装的 Delepi。请使用完整安装包。');
    // 一次授权覆盖退出旧进程、暂存和替换。启动新应用仍由原用户完成。
    const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
    const args = [payload + '/install-worker.js', source, target, slim ? 'slim' : 'full', updating ? 'update' : 'install'];
    Progress.totalUnitCount = 1;
    Progress.description = updating ? '正在更新 Delepi…' : '正在安装 Delepi…';
    ui.doShellScript('/usr/bin/osascript -l JavaScript ' + args.map(quote).join(' '), {
      administratorPrivileges: true,
      withPrompt: updating ? '更新 Delepi 需要管理员权限。' : '安装 Delepi 需要管理员权限。',
    });
    Progress.completedUnitCount = 1;
  } catch (error) {
    if (error.errorNumber === -128 || error.number === -128) return;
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
