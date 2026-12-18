import { maxToolBytes, pythonName, type ToolFiles } from '@shared/role-tools';

export const exampleTool: ToolFiles = {
  yaml: 'name: word_count\napplicable_conditions: 统计一段文字的字符数',
  json: JSON.stringify({
    script: 'count.py',
    parameters: { text: { type: 'string', required: true, description: '待统计的文字' } },
  }, null, 2),
  scripts: { 'count.py': `import argparse

parser = argparse.ArgumentParser()
parser.add_argument("--text", required=True)
args = parser.parse_args()
print(len(args.text))
` },
};

export const exampleMultiTool: ToolFiles = {
  yaml: `- name: word_count
  applicable_conditions: 统计一段文字的字符数
- name: line_count
  applicable_conditions: 统计一段文字的行数`,
  json: JSON.stringify({
    word_count: JSON.parse(exampleTool.json),
    line_count: { script: 'lines.py', parameters: { text: { type: 'string', required: true } } },
  }, null, 2),
  scripts: {
    ...exampleTool.scripts,
    'lines.py': exampleTool.scripts['count.py'].replace('len(args.text)', 'len(args.text.splitlines())'),
  },
};

export async function importToolFiles(files: File[], current: ToolFiles) {
  const next = { ...current, scripts: { ...current.scripts } };
  const seen = new Set<string>();
  let bytes = 0;
  function reserve(name: string, size: number) {
    if (name.endsWith('/')) return false;
    if (!/\.(yaml|yml|json|py)$/i.test(name)) throw Error('不支持的文件 ' + name);
    if ((bytes += size) > maxToolBytes) throw Error('工具包解压后的文本不能超过 1 MB');
    return true;
  }
  function add(path: string, data: Uint8Array) {
    const name = path.split('/').at(-1)!;
    const key = /\.ya?ml$/i.test(name) ? 'yaml' : /\.json$/i.test(name) ? 'json' : name;
    if (seen.has(key.toLowerCase())) throw Error('重复的文件 ' + name);
    seen.add(key.toLowerCase());
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw Error('请使用 UTF-8 编码保存 ' + name); }
    if (!text.trim()) throw Error('文件内容为空，' + name);
    if (key === 'yaml' || key === 'json') next[key] = text;
    else if (pythonName.test(key)) next.scripts[key] = text;
    else throw Error('请检查脚本名 ' + name);
  }
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      if (files.length !== 1 || file.size > maxToolBytes * 2) throw Error('请单独选择一个不超过 2 MB 的 ZIP');
      const { unzipSync } = await import('fflate');
      const entries = unzipSync(new Uint8Array(await file.arrayBuffer()), {
        filter: entry => reserve(entry.name, entry.originalSize),
      });
      const folders = new Set(Object.keys(entries).map(name => name.slice(0, name.lastIndexOf('/') + 1)));
      if (folders.size > 1 || [...folders].some(dir => dir && !/^[^./\\:][^/\\:]*\/$/.test(dir))) {
        throw Error('请将 YAML、JSON 和 Python 脚本放在 ZIP 的同一层');
      }
      for (const [name, data] of Object.entries(entries)) add(name, data);
    } else if (reserve(file.name, file.size)) {
      add(file.name, new Uint8Array(await file.arrayBuffer()));
    }
  }
  if (!seen.size) throw Error('没有找到工具文件');
  return next;
}
