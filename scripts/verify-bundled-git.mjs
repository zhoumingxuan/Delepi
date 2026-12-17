// 只构建内置 Git 验证包，独立于应用发布、证书及真实用户目录。
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, Platform } from 'electron-builder';
import { load } from 'js-yaml';
import { build as bundle } from 'esbuild';

const require = createRequire(import.meta.url);
const platform = Platform.current();
const input = platform === Platform.WINDOWS ? '' : platform === Platform.MAC ? '-mac' : '-linux';
const configs = await Promise.all(['', '-win10', '-mac', '-linux'].map(async suffix => ({
  suffix, ...load(await readFile('electron-builder' + suffix + '.yml', 'utf8')),
})));
const config = configs.find(item => item.suffix === input);
const gitResources = config.extraResources.filter(item => item.to === 'git');
assert.equal(gitResources.length, 1);
for (const other of configs) {
  assert.deepEqual(other.extraResources.filter(item => item.to === 'git'), gitResources);
}
await mkdir('.smoke-compiled', { recursive: true });
const projectDir = await mkdtemp(path.resolve('.smoke-compiled/git-package-'));
const output = path.join(projectDir, 'out');
await mkdir(path.join(projectDir, 'dist'), {recursive:true});
await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
  name:'delepi-git-check', version:'1.0.0', description:'Git check', author:'Delepi', main:'dist/index.js',
}));
await bundle({
  stdin: { contents: "export {openStore} from './src/main/modules/project-files/version-store'", resolveDir:process.cwd() },
  bundle:true, platform:'node', format:'cjs', outfile:path.join(projectDir, 'dist/index.js'),
  plugins:[{ name:'electron-fixture',setup(b){
    b.onResolve({filter:/^electron$/},()=>({path:'electron',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const app={isPackaged:true,getPath:()=>process.resourcesPath}'}));
  }}],
});
await build({projectDir, targets: platform.createTarget('dir'), config:{
  appId:'com.delepi.git-check', productName:'DelepiGitCheck', files:config.files,
  directories:{output}, extraResources:gitResources.map(item=>({...item,from:path.resolve(item.from)})),
  electronDist:path.resolve('node_modules/electron/dist'), electronVersion:require('electron/package.json').version,
  npmRebuild:false, win:{signAndEditExecutable:false}, mac:{identity:null},
}});
const folder = (await readdir(output)).find(x => x.endsWith('unpacked') || x.startsWith('mac'));
const resources = path.join(output, folder, platform === Platform.MAC ? 'DelepiGitCheck.app/Contents/Resources' : 'resources');
const asar = require('@electron/asar');
const archive = path.join(resources,'app.asar');
assert.ok(!asar.listPackage(archive).some(entry => entry.includes('dugite')));
const main = path.join(projectDir,'packed.cjs');
await writeFile(main, asar.extractFile(archive,'dist/index.js'));
const repo = await mkdtemp(path.join(tmpdir(),'delepi-git-'));
execFileSync(path.join(resources,'git',platform===Platform.WINDOWS?'cmd/git.exe':'bin/git'),['--version'],{stdio:'inherit'});
Object.defineProperty(process,'resourcesPath',{value:resources,configurable:true});
const {openStore}=require(main);
process.env.PATH='';
const store=await openStore(repo,true);
assert.equal(store.head,'');
assert.match(await store.text('--version'),/^git version/);
await rm(repo, {recursive:true,force:true});
console.log('内置 Git 校验通过',resources);
