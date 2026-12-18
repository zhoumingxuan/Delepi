// JSON lines bridge between Playwright and the production smart edit service. Synthetic files only.
import { createInterface } from 'node:readline';
import path from 'node:path';
import { loadModules } from './smart-edit-loader.mjs';

if (process.env.SMART_EDIT_UI_LIVE === '1' && process.argv[2]) await serve(process.argv[2]);

async function serve(folder) {
  const root = path.resolve(folder);
  const files = new Set(['styled.docx', 'orders.xlsx'].map(name => path.join(root, name)));
  const { SMART_EDIT_URL: baseUrl, SMART_EDIT_MODEL: model, SMART_EDIT_API_KEY: apiKey } = process.env;
  delete process.env.SMART_EDIT_API_KEY;
  const electron = { app: { isPackaged: false, getPath: () => root },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: x => Buffer.from(x), decryptString: x => x.toString() } };
  const { createSmartEditService } = loadModules("export * from './src/main/modules/smart-edit/service'", { electron });
  const service = createSmartEditService(() => ({}), () => {}, async () => undefined);
  const init = await service.handle({ action:'configure', settings:{ enabled:true, baseUrl, model,
    multimodal:true, showThinking:false, thinkingLevel:'' }, apiKey });
  if (!('settings' in init)) throw Error('测试配置无效');
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.action === 'configure' || request.approvePython ||
        (request.action === 'start' && (request.source.file?.kind !== 'local' || !files.has(request.source.file.path)))) {
      throw Error('联调仅处理本次生成的两个样本文档');
    }
    const reply = await service.handle(request);
    process.stdout.write('REPLY ' + JSON.stringify(reply) + '\n');
  }
  service.close();
}
