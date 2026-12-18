import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 使用独立目录和窗口事件替身。实际写入、校验、删除均由主进程模块执行。
test('锁屏只看 .lock，验证、修改、移除口令以及重建窗口', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delepi-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, '.lock');
  const credential = path.join(dir, 'screen-lock');
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/main/modules/screen-lock.ts', import.meta.url))],
    write: false, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  let send;
  const electron = {
    app: { isPackaged: true, getPath: key => key === 'exe' ? path.join(dir, 'Delepi.exe') : dir },
    ipcMain: { handle: (_, handler) => { send = handler; }, removeHandler: () => { send = undefined; } },
  };
  new Function('module', 'require', outputFiles[0].text)(mod, name => name === 'electron' ? electron : require(name));
  const contents = Object.assign(new EventEmitter(), { mainFrame: {}, send: () => {} });
  function start() { mod.exports.registerScreenLock({ webContents: contents }); }
  const call = input => send({ senderFrame: contents.mainFrame }, input);
  const status = () => call({ action: 'status' });
  const set = (current, next) => call({ action: 'configure', current, next });
  const unlock = password => call({ action: 'unlock', password });
  const shortcut = (code = 'KeyL') => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault: () => { prevented = true; } },
      { type: 'keyDown', control: true, code });
    return prevented;
  };
  start();
  assert.equal(shortcut(), false);
  assert.equal(existsSync(marker), false);
  assert.ok((await set('', '   ')).error);
  assert.deepEqual(await set('', 'sample pass'), { enabled: true, locked: false });
  assert.equal(shortcut('KeyK'), false);
  assert.equal(existsSync(marker), false);
  const first = readFileSync(credential, 'utf8');
  assert.match(first, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(shortcut(), true);
  assert.equal(readFileSync(marker, 'utf8'), first);
  assert.ok((await set('sample pass', null)).error);
  assert.ok((await unlock('wrong')).error);
  assert.equal(existsSync(marker), true);
  assert.equal((await mod.exports.createScreenLock(dir, credential).request({action:'status'})).locked, true);
  assert.deepEqual(await unlock('sample pass'), { enabled: true, locked: false });
  assert.equal(existsSync(marker), false);
  assert.equal((await mod.exports.createScreenLock(dir, credential).request({action:'status'})).locked, false);
  assert.ok((await set('wrong', 'new pass')).error);
  assert.equal((await set('sample pass', 'new pass')).enabled, true);
  assert.notEqual(readFileSync(credential, 'utf8'), first);
  assert.equal(shortcut(), true);
  assert.ok((await unlock('sample pass')).error);
  assert.equal((await unlock('new pass')).locked, false);
  assert.ok((await set('wrong', null)).error);
  await set('new pass', null);
  assert.deepEqual(await status(), { enabled: false, locked: false });
  assert.equal(shortcut(), false);
  assert.equal(existsSync(credential), false);
  assert.equal(existsSync(marker), false);
});
