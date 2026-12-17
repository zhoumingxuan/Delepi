import { ifNotIn, type Completion, type CompletionContext, type CompletionSource } from '@codemirror/autocomplete';
import { StreamLanguage, syntaxTree, type LanguageSupport, type StreamParser } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';

export function withHints(mode: LanguageSupport, autocomplete: CompletionSource): Extension {
  return [mode, mode.language.data.of({ autocomplete })];
}

function words(list: string, type?: string): Completion[] {
  return list.split(' ').map(label => ({ label, type }));
}

// 只取光标附近已解析的名字，不检索项目或读取其他文件。
function nearbyNames({ state, pos }: CompletionContext, kinds: string[], type: string) {
  const names = new Set<string>();
  syntaxTree(state).iterate({
    from: Math.max(0, pos - 12000), to: Math.min(state.doc.length, pos + 12000),
    enter({ name, from, to }) {
      if (kinds.includes(name) && (to < pos || from > pos) && to - from <= 80) {
        names.add(state.sliceDoc(from, to));
      }
    },
  });
  return Array.from(names, label => ({ label, type }));
}

const nonCode = [
  'LineComment', 'BlockComment', 'Comment', 'comment', 'String', 'string', 'string.special',
  'StringLiteral', 'RawStringLiteral', 'CharacterLiteral', 'CharLiteral', 'FormatString', 'TemplateString',
  'RegExp', 'JSXText', 'JSXAttributeValue', 'VariableDefinition', 'TypeDefinition', 'PropertyDefinition',
];

function codeHints(options: Completion[], members: Record<string, string>, names = false): CompletionSource {
  const known = new Set(options.map(option => option.label));
  const identifiers = ['Identifier', 'TypeIdentifier', 'TypeName', 'Definition', 'variableName', 'typeName'];
  return ifNotIn(nonCode, context => {
    const token = context.matchBefore(/[\w$]+/);
    const from = token?.from ?? context.pos;
    const before = context.state.sliceDoc(Math.max(0, from - 64), from);
    const owner = /([\w.]+)(?:\?\.|\.|::|->)$/.exec(before);
    if (owner) {
      if (!Object.hasOwn(members, owner[1])) return null;
      const choices = words(members[owner[1]], 'property').map((item, i) => ({ ...item, boost: -i }));
      return { from, options: choices, validFor: /^[\w$]*$/ };
    }
    if ((!context.explicit && !token) || /[.\w$]$/.test(before)) return null;
    if (context.tokenBefore(['JSXOpenTag', 'JSXSelfClosingTag', 'JSXCloseTag'])) return null;
    const local = names ? nearbyNames(context, identifiers, 'variable').filter(item => !known.has(item.label)) : [];
    if (!options.length && !local.length) return null;
    return { from, options: options.concat(local), validFor: /^[\w$]*$/ };
  });
}

function inTypedScript({ state, pos }: CompletionContext) {
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node.parent && node.name !== 'Script') node = node.parent;
  const tag = node.prevSibling;
  return tag?.name === 'OpenTag' && /\s(?:lang\s*=\s*["']?tsx?\b|type\s*=\s*["']text\/typescript)/i.test(state.sliceDoc(tag.from, tag.to));
}

export function scriptHints(typescript: boolean | 'embedded', framework?: 'react' | 'vue'): CompletionSource {
  const globals = words('console Math JSON Object Array String Number Date Promise Map Set Error RegExp URL Buffer process', 'class');
  globals.push(...words('async await of null undefined', 'keyword'), ...words('fetch require setTimeout setInterval clearTimeout parseInt parseFloat', 'function'));
  // 不强制给框架 API 指定类型，CodeMirror 能与当前文件中同名的导入去重。
  if (framework === 'react') globals.push(...words('useState useEffect useRef useMemo useCallback useContext useReducer useLayoutEffect'));
  if (framework === 'vue') globals.push(...words('ref reactive computed watch watchEffect onMounted onUnmounted defineProps defineEmits nextTick'));
  const members = {
    console: 'log info warn error debug table time timeEnd assert dir',
    Math: 'abs ceil floor max min round random pow sqrt trunc PI',
    JSON: 'parse stringify', Object: 'keys values entries assign create freeze fromEntries hasOwn',
    Array: 'from isArray of', Promise: 'all allSettled race resolve reject any',
    process: 'env argv cwd exit platform version', Buffer: 'from alloc concat isBuffer',
  };
  const types = words('string number boolean unknown any never void bigint symbol readonly keyof infer satisfies Record Partial Pick Omit Readonly', 'type');
  const source = codeHints(typescript === true ? globals.concat(types) : globals, members);
  if (typescript === 'embedded') {
    const typed = codeHints(globals.concat(types), members);
    return context => inTypedScript(context) ? typed(context) : source(context);
  }
  if (framework !== 'react') return source;
  return context => {
    const token = context.tokenBefore(['JSXIdentifier']);
    if (!token) return source(context);
    const attrs = context.tokenBefore(['JSXAttribute']);
    return { from: token.from, options: attrs
      ? words('className htmlFor style key ref id value type disabled checked onClick onChange onSubmit placeholder', 'property')
      : words('div span p a button input label form section main header footer article h1 h2 img ul li table tr td', 'type') };
  };
}

// Vue 指令由嵌套的属性解析器处理，不属于 HTML 或脚本的补全源。
const directives = words('v-if v-else v-else-if v-for v-model v-show v-bind v-on v-slot v-text v-html v-once v-pre', 'keyword');
const directiveHints: CompletionSource = context => {
  const name = context.tokenBefore(['VueAttributeName', 'AttributeName']);
  return name?.text.startsWith('v-') ? { from: name.from, options: directives } : null;
};
export const vueDirectives = EditorState.languageData.of(() => [{ autocomplete: directiveHints }]);

export const pythonHints = codeHints([], {
  os: 'path environ getcwd listdir makedirs walk getenv', 'os.path': 'join exists dirname basename abspath isfile isdir splitext',
  json: 'load loads dump dumps', math: 'ceil floor sqrt pi log pow', sys: 'argv exit path version stdin stdout stderr',
});
export const goHints = codeHints([
  ...words('append cap close copy delete len make new panic recover print println', 'function'),
  ...words('bool byte error float32 float64 int int32 int64 rune string uint uint32 uint64', 'type'),
], { fmt: 'Print Printf Println Sprint Sprintf Sprintln Errorf Scan Scanf', strings: 'Contains HasPrefix HasSuffix Join ReplaceAll Split TrimSpace' });

// 沿用语言包的关键字表，C、C++ 和 Java 保留各自的语法树。
export function keywordHints(parser: StreamParser<unknown>, kind: 'c' | 'cpp' | 'java' | 'cs' | 'sh'): CompletionSource {
  const keywords: string[] = parser.languageData?.autocomplete ?? [];
  const options: Completion[] = keywords.map(label => ({ label, type: 'keyword' }));
  if (kind === 'sh') return codeHints(options, {});
  if (kind === 'java') {
    options.push(...words('record sealed permits yield', 'keyword'), ...words('System List Map Set ArrayList HashMap Optional', 'type'));
    const source = codeHints(options, { System: 'out err in currentTimeMillis getenv', 'System.out': 'print println printf', 'System.err': 'print println printf' }, true);
    return context => {
      // Java 在引号或块注释尚未闭合时可能将其中的词识别成变量。
      const prefix = context.state.sliceDoc(Math.max(0, context.pos - 2048), context.pos);
      const code = prefix.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'|\/\/[^\n]*/g, '');
      if (code.lastIndexOf('/*') > code.lastIndexOf('*/') || code.slice(code.lastIndexOf('\n') + 1).includes('"')) return null;
      return source(context);
    };
  }
  if (kind === 'cs') return codeHints([...options, { label: 'Console', type: 'class' }], { Console: 'Write WriteLine Read ReadLine ReadKey' }, true);
  options.push(...words('int long short char float double void signed unsigned bool size_t', 'type'));
  options.push(...words('printf scanf puts malloc free memcpy strlen', 'function'));
  if (kind === 'c') return codeHints(options, {}, true);
  options.push(...words('std co_await co_return co_yield consteval constinit', 'keyword'));
  return codeHints(options, { std: 'vector string map set array pair cout cin endl unique_ptr shared_ptr make_unique make_shared move sort find unordered_map optional' }, true);
}

export function streamHints(parser: StreamParser<unknown>, kind: 'cs' | 'sh') {
  const autocomplete = keywordHints(parser, kind);
  return StreamLanguage.define({ ...parser, languageData: { ...parser.languageData, autocomplete } });
}

const literals = words('true false null', 'constant');
export function valueHints(format: 'json' | 'yaml'): CompletionSource {
  return ifNotIn(['String', 'PropertyName', 'string', 'comment'], context => {
    const token = context.matchBefore(/[a-z]+/i);
    if (!token && !context.explicit) return null;
    const from = token?.from ?? context.pos;
    const before = context.state.sliceDoc(Math.max(0, from - 180), from).trimEnd();
    if (format === 'yaml') {
      if (before && !/(?:^|\s)-$|:$/.test(before)) return null;
    } else if (before) {
      const node = syntaxTree(context.state).resolveInner(context.pos, -1);
      if (node.type.isError && node.prevSibling?.type.isError) return null;
      const inArray = node.name === 'Array' || node.parent?.name === 'Array';
      if (!before.endsWith('[') && !before.endsWith(':') && !(inArray && before.endsWith(','))) return null;
    }
    return { from, options: literals, validFor: /^[a-z]*$/i };
  });
}

export const xmlHints: CompletionSource = context => {
  const token = context.tokenBefore(['TagName', 'AttributeName', 'StartTag']);
  if (!token || context.tokenBefore(['CloseTag', 'MismatchedCloseTag'])) return null;
  const attribute = token.type.name === 'AttributeName';
  return {
    from: token.type.name === 'StartTag' ? context.pos : token.from,
    options: nearbyNames(context, [attribute ? 'AttributeName' : 'TagName'], attribute ? 'property' : 'type'),
    validFor: /^[\w.-]*$/,
  };
};

const fences = words('javascript typescript jsx tsx python sql java cpp csharp go vue html xml json css yaml bash markdown', 'type');
export const markdownHints: CompletionSource = context => {
  const node = syntaxTree(context.state).resolveInner(context.pos, -1);
  if (node.name === 'CodeInfo') return { from: node.from, options: fences, validFor: /^\w*$/ };
  if (node.name !== 'CodeMark' || node.parent?.name !== 'FencedCode' || node.prevSibling) return null;
  return { from: context.pos, options: fences, validFor: /^\w*$/ };
};
