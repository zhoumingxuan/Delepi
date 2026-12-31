import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Button, Select } from 'antd';
import { PartitionOutlined } from '@ant-design/icons';
import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

type SymbolItem = { label: string; value: number; line: number; kind: string };

const declarations: Record<string, string> = {
  ClassDeclaration: '类', ClassDefinition: '类', ClassSpecifier: '类', StructSpecifier: '结构体',
  FunctionDeclaration: '函数', FunctionDefinition: '函数', MethodDeclaration: '方法',
  InterfaceDeclaration: '接口', EnumDeclaration: '枚举', EnumSpecifier: '枚举',
  TypeAliasDeclaration: '类型', NamespaceDeclaration: '命名空间', NamespaceDefinition: '命名空间',
};

// 仅在请求导航时读取当前缓冲区的语法树。注释、字符串和调用不产生声明。
function readSymbols(state: EditorState) {
  const tree = ensureSyntaxTree(state, state.doc.length, 15);
  if (!tree) return;
  const items: SymbolItem[] = [];
  tree.iterate({
    enter(ref) {
      const kind = declarations[ref.name];
      if (!kind && ref.name !== 'VariableDeclaration') return;
      const node = ref.node;
      if (ref.name === 'VariableDeclaration') {
        for (const variable of node.getChildren('VariableDefinition')) {
          let next = variable.nextSibling;
          if (next?.name === 'TypeAnnotation') next = next.nextSibling;
          if (next?.name === 'Equals' && ['ArrowFunction', 'FunctionExpression'].includes(next.nextSibling?.name ?? '')) {
            add(variable.from, variable.to, '函数');
          }
        }
        return;
      }
      let id = node.getChild('VariableDefinition') ?? node.getChild('VariableName') ?? node.getChild('PropertyDefinition')
        ?? node.getChild('TypeDefinition') ?? node.getChild('TypeIdentifier') ?? node.getChild('Identifier');
      // C/C++ 函数名可能带作用域或指针声明。
      if (ref.name === 'FunctionDefinition' && !id) {
        let decl = node.getChild('FunctionDeclarator') ?? node.getChild('PointerDeclarator') ?? node.getChild('ReferenceDeclarator');
        while (decl && decl.name !== 'FunctionDeclarator') decl = decl.lastChild;
        id = decl?.firstChild ?? null;
        if (id?.name === 'ScopedIdentifier') id = id.lastChild;
      }
      if (id && !id.type.isError) add(id.from, id.to, kind);
    },
  });
  function add(from: number, to: number, kind: string) {
    if (from < to) items.push({ label: state.sliceDoc(from, to), value: from, line: state.doc.lineAt(from).number, kind });
  }
  return items;
}

export function EditorSymbols({ view }: { view: EditorView }) {
  const { message } = App.useApp();
  const [items, setItems] = useState<SymbolItem[]>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const go = useCallback((item: SymbolItem) => {
    const anchor = item.value;
    view.dispatch({ selection: { anchor, head: anchor + item.label.length },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
    view.focus();
    setItems(undefined);
  }, [view]);
  const open = useCallback((definition: boolean) => {
    clearTimeout(timer.current);
    const { doc, selection } = view.state;
    const range = definition && view.state.wordAt(selection.main.head);
    const name = range ? doc.sliceString(range.from, range.to) : '';
    const started = performance.now();
    const collect = () => {
      if (doc !== view.state.doc) return;
      const symbols = readSymbols(view.state);
      if (!symbols) {
        if (performance.now() - started > 2000) void message.info('代码仍在解析，请稍后重试');
        else timer.current = setTimeout(collect, 16);
        return;
      }
      const results = name ? symbols.filter(item => item.label === name) : symbols;
      if (!results.length) {
        void message.info(name ? '当前文件中未找到同名定义' : '当前文件中未找到可跳转的符号');
      } else if (name && results.length === 1) go(results[0]!);
      else setItems(results);
    };
    collect();
  }, [go, message, view]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.repeat) return;
      const mod = event.ctrlKey || event.metaKey;
      const definition = !mod && !event.shiftKey && event.key === 'F12';
      if (definition || (mod && event.shiftKey && event.key.toLowerCase() === 'o')) {
        event.preventDefault();
        event.stopPropagation();
        open(definition);
      }
    };
    view.dom.addEventListener('keydown', key, true);
    return () => { clearTimeout(timer.current); view.dom.removeEventListener('keydown', key, true); };
  }, [open, view]);

  return <>
    <Button size="small" type="text" aria-label="转到文件中的符号" aria-expanded={!!items}
      title={`转到文件中的符号 (${/Mac/.test(navigator.platform) ? '⌘⇧O' : 'Ctrl+Shift+O'}) · 定位同名定义 (F12)`}
      icon={<PartitionOutlined />} onClick={() => open(false)} />
    {items && <Select<number, SymbolItem> className="editor-symbols" autoFocus defaultOpen
      placeholder="转到当前文件中的符号" aria-label="筛选文件符号" options={items}
      getPopupContainer={() => view.dom.ownerDocument.body}
      showSearch={{ optionFilterProp: 'label' }} notFoundContent="未找到匹配的符号"
      onChange={(_, item) => { if (item && !Array.isArray(item)) go(item); }}
      onInputKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setItems(undefined); view.focus(); } }}
      onOpenChange={show => { if (!show) setItems(undefined); }}
      optionRender={({ data }) => <div className="editor-symbol">
        <small>{data.kind}</small><span>{data.label}</span><small>第 {data.line} 行</small>
      </div>} />}
  </>;
}
