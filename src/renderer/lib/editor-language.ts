import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

export const editorColors = syntaxHighlighting(HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: '#7741ac' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#205dae' },
  { tag: [t.typeName, t.className, t.tagName], color: '#056e73' },
  { tag: [t.propertyName, t.attributeName], color: '#285e94' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#9c441f' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#126d54' },
  { tag: t.comment, color: '#697990', fontStyle: 'italic' },
  { tag: [t.heading, t.strong], color: '#244c82', fontWeight: 'bold' },
  { tag: t.link, color: '#235ebe', textDecoration: 'underline' },
  { tag: t.emphasis, fontStyle: 'italic' },
]));

type Mode = { label: string; extension: Extension; wrap?: boolean };
export const plain: Mode = { label: '纯文本', extension: [], wrap: true };

export async function editorLanguage(name: string): Promise<Mode> {
  const ext = name.split('.').pop()!.toLowerCase();
  if (/^(?:[mc]?[jt]s|[jt]sx)$/.test(ext)) {
    const typescript = ext.includes('t');
    const jsx = ext.endsWith('x');
    const { javascript } = await import('@codemirror/lang-javascript');
    return { label: jsx ? (typescript ? 'React · TSX' : 'React · JSX') : typescript ? 'TypeScript' : 'JavaScript',
      extension: javascript({ typescript, jsx }) };
  }
  switch (ext) {
    case 'sql': return { label: 'SQL', extension: (await import('@codemirror/lang-sql')).sql() };
    case 'md': case 'markdown': return { label: 'Markdown', extension: (await import('@codemirror/lang-markdown')).markdown(), wrap: true };
    case 'c': case 'cc': case 'cpp': case 'cxx': case 'h': case 'hpp':
      return { label: ext === 'c' ? 'C' : 'C++', extension: (await import('@codemirror/lang-cpp')).cpp() };
    case 'cs': return { label: 'C#', extension: StreamLanguage.define((await import('@codemirror/legacy-modes/mode/clike')).csharp) };
    case 'java': return { label: 'Java', extension: (await import('@codemirror/lang-java')).java() };
    case 'py': case 'pyw': return { label: 'Python', extension: (await import('@codemirror/lang-python')).python() };
    case 'go': return { label: 'Go', extension: (await import('@codemirror/lang-go')).go() };
    case 'vue': return { label: 'Vue', extension: (await import('@codemirror/lang-vue')).vue() };
    case 'html': case 'htm': return { label: 'HTML', extension: (await import('@codemirror/lang-html')).html() };
    case 'xml': case 'xsd': case 'svg': return { label: 'XML', extension: (await import('@codemirror/lang-xml')).xml() };
    case 'json': case 'jsonc': return { label: 'JSON', extension: (await import('@codemirror/lang-json')).json() };
    case 'css': return { label: 'CSS', extension: (await import('@codemirror/lang-css')).css() };
    case 'sh': case 'bash': case 'zsh':
      return { label: 'Shell', extension: StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell) };
    case 'yaml': case 'yml':
      return { label: 'YAML', extension: StreamLanguage.define((await import('@codemirror/legacy-modes/mode/yaml')).yaml) };
    default: return plain;
  }
}
