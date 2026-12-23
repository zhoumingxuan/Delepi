#!/usr/bin/env node
/**
 * Delepi 0.8.6 双版本发布脚本（Windows）
 * ---------------------------------------------------------------
 * 用法（两个发布入口）：
 *   npm run release:win10-intranet   → 内网版（注入 http://10.1.52.167:8033）
 *   npm run release:win10-internet   → 外网版（注入 https://update.ai-cnlab.com）
 *
 * 职责（顺序执行）：
 *   1. 目标参数校验；
 *   2. 环境免疫：强制覆盖 DELEPI_UPDATE_BASE_URL 为目标字面量、显式清空 DELEPI_UPDATE_ACCESS_KEY
 *      （对进程 env / 注册表 HKCU、HKLM 中的历史残留均免疫：显式赋值优先于继承）；
 *   3. 清空 dist/ 与 release-win10/：vite-plugin-electron 子构建 emptyOutDir:false，
 *      陈旧 chunk 可能携带旧地址字面量并被 electron-builder 收进 app.asar；
 *   4. 以受控 env 执行 npm run pack:win10（既有打包链，零改动）；
 *   5. 验证：注入正向断言（dist/main 与 app.asar 必含注入地址）+
 *      release-win10 全目录（win-unpacked/**、exe、latest.yml、*.blockmap、app.asar 原始字节）
 *      utf8+utf16le 双编码禁串扫描 + asar 头解析（package.json scripts 字段 / scripts 目录核查）。
 *
 * 退出码：0 成功；2 参数错误；3 打包链失败；4 验证失败（注入缺失或禁串命中）。
 * 依赖：仅 Node 标准库；本脚本不进 asar（electron-builder-win10.yml files 白名单仅 dist/**\/* 与 package.json）。
 */
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** 双版本目标表：真实环境地址字面量在全工程的唯一存放处（src/ 内禁止出现） */
const TARGETS = {
  intranet: {
    label: '内网版',
    url: 'http://10.1.52.167:8033',
    forbidden: ['update.ai-cnlab.com'], // 内网版产物禁串
  },
  internet: {
    label: '外网版',
    url: 'https://update.ai-cnlab.com',
    forbidden: ['10.1.52.167'], // 外网版产物禁串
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

  // ---- 4. 注入正向断言 + 防泄漏扫描 ----
  const hits = [];
  assertInjection(target, hits);
  scanDirectory(RELEASE_DIR, target.forbidden, hits);
  checkAppAsar(target, hits);

  if (hits.length > 0) {
    console.error('[release][失败] 共 ' + hits.length + ' 处问题，禁止发布：');
    for (const h of hits) console.error('  - ' + h);
    process.exit(4);
  }
  console.log('[release][通过] 注入正向断言 + 防泄漏扫描（禁串：' + target.forbidden.join(' / ') + '）');
  console.log('[release][成功] ' + target.label + '发布完成：' + RELEASE_DIR);
}

/** 注入正向断言：define 必须已把地址烧进主进程产物（防 typeof 守卫降级成空串的静默坏包） */
function assertInjection(target, hits) {
  const mainDir = path.join(DIST_DIR, 'main');
  if (!fs.existsSync(mainDir)) {
    hits.push('注入断言失败：缺少 ' + mainDir);
    return;
  }
  const files = listFiles(mainDir).filter((p) => p.endsWith('.js'));
  const needle = Buffer.from(target.url, 'utf8');
  const ok = files.some((p) => fs.readFileSync(p).includes(needle));
  if (!ok) {
    hits.push('注入断言失败：dist/main 产物未包含注入地址 ' + target.url + '（define 未生效，产物地址为空）');
  }
}

/** 递归扫描目录下所有文件的原始字节（utf8 + utf16le 双编码；二进制/文本无差别处理） */
function scanDirectory(dir, forbidden, hits) {
  if (!fs.existsSync(dir)) {
    hits.push('目录不存在：' + dir);
    return;
  }
  for (const p of listFiles(dir)) {
    const buf = fs.readFileSync(p);
    for (const word of forbidden) {
      if (buf.includes(Buffer.from(word, 'utf8'))) {
        hits.push('utf8 命中禁串 "' + word + '"：' + p);
      }
      if (buf.includes(Buffer.from(word, 'utf16le'))) {
        hits.push('utf16le 命中禁串 "' + word + '"：' + p);
      }
    }
  }
}

/** 解析 app.asar 头：正向断言注入值 + 核查 package.json（scripts 字段/禁串）与 scripts/ 目录不进包 */
function checkAppAsar(target, hits) {
  const asarPath = path.join(RELEASE_DIR, 'win-unpacked', 'resources', 'app.asar');
  if (!fs.existsSync(asarPath)) {
    hits.push('缺少 ' + asarPath + '（win-unpacked 布局异常，无法核验）');
    return;
  }
  const buf = fs.readFileSync(asarPath);
  // asar 头布局（与 @electron/asar readArchiveHeader 对齐）：
  // [0:4]=4  [4:8]=头pickle总长N  [8:12]=头pickle载荷长  [12:16]=JSON串长strLen  [16:16+strLen]=头JSON  数据区起点=8+N
  const headerPickleSize = buf.readUInt32LE(4);
  const strLen = buf.readUInt32LE(12);
  const header = JSON.parse(buf.slice(16, 16 + strLen).toString('utf8'));
  const dataBase = 8 + headerPickleSize;

  // 1) 正向断言：注入地址必须已在 asar 内（主进程常量内联）
  if (!buf.includes(Buffer.from(target.url, 'utf8'))) {
    hits.push('注入断言失败：app.asar 未包含注入地址 ' + target.url);
  }
  // 2) 结构核查：scripts/ 目录不得进 asar（发布脚本含真实地址字面量）
  if (header.files && Object.prototype.hasOwnProperty.call(header.files, 'scripts')) {
    hits.push('asar 文件树包含 scripts/ 目录（发布脚本不得进包）');
  }
  // 3) 内容核查：asar 内 package.json 无禁串、scripts 字段应为空（electron-builder 默认移除）
  const pkgNode = header.files && header.files['package.json'];
  if (!pkgNode || typeof pkgNode.offset !== 'string') {
    hits.push('asar 头中未找到 package.json 条目');
    return;
  }
  const off = dataBase + Number(pkgNode.offset);
  const pkgRaw = buf.slice(off, off + Number(pkgNode.size)).toString('utf8');
  for (const word of target.forbidden) {
    if (pkgRaw.indexOf(word) !== -1) {
      hits.push('asar 内 package.json 命中禁串 "' + word + '"');
    }
  }
  const pkg = JSON.parse(pkgRaw);
  if (pkg.scripts && Object.keys(pkg.scripts).length > 0) {
    hits.push('asar 内 package.json 仍含 scripts 字段：' + JSON.stringify(Object.keys(pkg.scripts)));
  }
}

/** 递归收集目录下全部文件绝对路径 */
function listFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const name of fs.readdirSync(current)) {
      const p = path.join(current, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile()) out.push(p);
    }
  }
  return out;
}

if (require.main === module) main();
module.exports = { TARGETS };
