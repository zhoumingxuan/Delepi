"use strict";
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
// 第三方运行时保留上游文件和签名。重新加时间戳会使相同组件在两次构建中得到不同的哈希。
exports.sign = async function sign(configuration) {
  const filePath = configuration.path;
  if (/(?:^|[\\/])resources[\\/](?:python|git)[\\/]/i.test(filePath)) return true;

  // 与更新包共用 npm 依赖内的 SignTool，避免 builder 另行下载 winCodeSign。
  const signTool = require.resolve('@electron/windows-sign/vendor/signtool.exe');
  const args = configuration.computeSignToolArgs(true);
  // builder 的旧版参数会省略首轮 SHA-1 的 /fd，新版 SignTool 需要显式指定。
  if (!args.includes('/fd')) args.splice(1, 0, '/fd', configuration.hash);
  console.log(`[sign] ${configuration.hash} ${filePath}`);
  await execFileAsync(signTool, args, {
    windowsHide: true,
    timeout: parseInt(process.env.SIGNTOOL_TIMEOUT, 10) || 10 * 60 * 1000,
  });
  return true;
};
