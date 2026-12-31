import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';
import {
  goHints, keywordHints, markdownHints, pythonHints, scriptHints, streamHints,
  valueHints, vueDirectives, withHints, xmlHints,
} from './editor-completion';

export const editorColors = syntaxHighlighting(HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: 'light-dark(#7741ac, #c9a4ff)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: 'light-dark(#205dae, #82b6ff)' },
  { tag: [t.typeName, t.className, t.tagName], color: 'light-dark(#056e73, #65d8dc)' },
  { tag: [t.propertyName, t.attributeName], color: 'light-dark(#285e94, #9acbff)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'light-dark(#9c441f, #f2bc92)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'light-dark(#126d54, #7edbb8)' },
  { tag: t.comment, color: 'light-dark(#697990, #95a5bd)', fontStyle: 'italic' },
  { tag: [t.heading, t.strong], color: 'light-dark(#244c82, #a5ccff)', fontWeight: 'bold' },
  { tag: t.link, color: 'light-dark(#235ebe, #85b8ff)', textDecoration: 'underline' },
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
