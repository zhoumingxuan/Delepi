import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';
import {
  goHints, keywordHints, markdownHints, pythonHints, scriptHints, streamHints,
  valueHints, vueDirectives, withHints, xmlHints,
} from './editor-completion';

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
      extension: withHints(javascript({ typescript, jsx }), scriptHints(typescript, jsx ? 'react' : undefined)) };
  }
  switch (ext) {
    case 'sql': return { label: 'SQL', extension: (await import('@codemirror/lang-sql')).sql({
      upperCaseKeywords: true,
      keywordCompletion: (label, type) => ({ label, type, boost: /^(SELECT|FROM|WHERE|JOIN|GROUP|ORDER|INSERT|UPDATE|DELETE)$/.test(label) ? 5 : 0 }),
    }) };
    case 'md': case 'markdown':
      return { label: 'Markdown', extension: withHints((await import('@codemirror/lang-markdown')).markdown(), markdownHints), wrap: true };
    case 'c': case 'cc': case 'cpp': case 'cxx': case 'h': case 'hpp': case 'java': case 'cs': {
      const clike = await import('@codemirror/legacy-modes/mode/clike');
      if (ext === 'cs') return { label: 'C#', extension: streamHints(clike.csharp, 'cs') };
      if (ext === 'java') return { label: 'Java', extension: withHints((await import('@codemirror/lang-java')).java(), keywordHints(clike.java, 'java')) };
      const kind = ext === 'c' ? 'c' : 'cpp';
      return { label: kind === 'c' ? 'C' : 'C++', extension: withHints((await import('@codemirror/lang-cpp')).cpp(), keywordHints(clike[kind], kind)) };
    }
    case 'py': case 'pyw': return { label: 'Python', extension: withHints((await import('@codemirror/lang-python')).python(), pythonHints) };
    case 'go': return { label: 'Go', extension: withHints((await import('@codemirror/lang-go')).go(), goHints) };
    case 'vue': case 'html': case 'htm': {
      const { javascriptLanguage } = await import('@codemirror/lang-javascript');
      const vue = ext === 'vue';
      const mode = vue ? (await import('@codemirror/lang-vue')).vue() : (await import('@codemirror/lang-html')).html();
      return { label: vue ? 'Vue' : 'HTML', extension: [
        mode, javascriptLanguage.data.of({ autocomplete: scriptHints('embedded', vue ? 'vue' : undefined) }),
        vue ? vueDirectives : [],
      ] };
    }
    case 'xml': case 'xsd': case 'svg': return { label: 'XML', extension: withHints((await import('@codemirror/lang-xml')).xml(), xmlHints) };
    case 'json': case 'jsonc': return { label: 'JSON', extension: withHints((await import('@codemirror/lang-json')).json(), valueHints('json')) };
    case 'css': return { label: 'CSS', extension: (await import('@codemirror/lang-css')).css() };
    case 'sh': case 'bash': case 'zsh':
      return { label: 'Shell', extension: streamHints((await import('@codemirror/legacy-modes/mode/shell')).shell, 'sh') };
    case 'yaml': case 'yml': {
      const yaml = StreamLanguage.define((await import('@codemirror/legacy-modes/mode/yaml')).yaml);
      return { label: 'YAML', extension: [yaml, yaml.data.of({ autocomplete: valueHints('yaml') })] };
    }
    default: return plain;
  }
}
