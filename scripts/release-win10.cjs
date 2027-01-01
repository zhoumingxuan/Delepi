#!/usr/bin/env node
// Windows 发布入口负责注入所选渠道的地址，并在干净的输出目录中执行构建。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** 双版本目标表：真实环境地址字面量在全工程的唯一存放处（src/ 内禁止出现） */
const TARGETS = {
  intranet: {
    label: '内网版',
    url: 'http://10.1.52.167:8033',
  },
  internet: {
    label: '外网版',
    url: 'https://update.ai-cnlab.com',
  },
};

const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const RELEASE_DIR = path.join(ROOT, 'release-win10');

function main() {
  const targetKey = process.argv[2];
  const target = TARGETS[targetKey];
  if (!target) {
    console.error('[release] 参数错误：node scripts/release-win10.cjs <' + Object.keys(TARGETS).join('|') + '>');
    process.exit(2);
  }
  console.log('[release] 目标：' + target.label + '（' + targetKey + '）注入地址：' + target.url);

  // ---- 1. 环境免疫 ----
  const env = { ...process.env };
  if (env.DELEPI_UPDATE_BASE_URL && env.DELEPI_UPDATE_BASE_URL.trim() !== target.url) {
    console.warn('[release][警告] 环境残留 DELEPI_UPDATE_BASE_URL="' + env.DELEPI_UPDATE_BASE_URL + '"，已强制覆盖为目标地址');
  }
  if (env.DELEPI_UPDATE_ACCESS_KEY) {
    console.warn('[release][警告] 环境残留 DELEPI_UPDATE_ACCESS_KEY，已强制清空（授权码恒走源码默认值，机制冻结）');
  }
  env.DELEPI_UPDATE_BASE_URL = target.url; // 唯一权威注入源
  env.DELEPI_UPDATE_ACCESS_KEY = '';       // 防残留授权码经任何 define 通道混入

  // ---- 2. 清空陈旧产物 ----
  for (const dir of [DIST_DIR, RELEASE_DIR]) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log('[release] 已清空 ' + dir);
    }
  }

  // ---- 3. 执行既有打包链 ----
  // Windows 下 npm 实为 npm.cmd，须经 shell 调用；参数固定无空格，无注入风险。
  const result = spawnSync('npm', ['run', 'pack:win10'], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  if (result.error) {
    console.error('[release] 启动打包链失败：' + result.error.message);
    process.exit(3);
  }
  if (result.status !== 0) {
    console.error('[release] 打包链失败，退出码 ' + result.status);
    process.exit(3);
  }

  console.log('[release][成功] ' + target.label + '发布完成：' + RELEASE_DIR);
}

if (require.main === module) main();
module.exports = { TARGETS };
