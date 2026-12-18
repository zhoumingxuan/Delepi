import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';

export function loadModules(source, mocks = {}) {
  const bundle = buildSync({
    stdin: { contents: source, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  const electron = { app: { isPackaged: false, getPath: () => process.cwd() } };
  new Function('module', 'require', bundle.outputFiles[0].text)(mod, id => mocks[id] ?? (id === 'electron' ? electron : require(id)));
  return mod.exports;
}
