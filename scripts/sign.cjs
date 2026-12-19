"use strict";
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
// 第三方运行时保留上游文件和签名。重新加时间戳会使相同组件在两次构建中得到不同的哈希。
exports.sign = async function sign(configuration, packager) {
  const filePath = configuration.path;
  if (/(?:^|[\\/])resources[\\/](?:python|git)[\\/]/i.test(filePath)) return true;

  const args = configuration.computeSignToolArgs(true);
  const signingManager = await packager.signingManager.value;
  const toolInfo = await signingManager.getToolPath(true);
  console.log(`[sign] ${configuration.hash} ${filePath}`);
  await execFileAsync(toolInfo.path, args, {
    env: { ...process.env, ...(toolInfo.env || {}) },
    timeout: parseInt(process.env.SIGNTOOL_TIMEOUT, 10) || 10 * 60 * 1000,
  });
  return true;
};
