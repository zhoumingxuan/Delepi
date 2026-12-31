import { memo } from 'react';
import type { Text } from '@codemirror/state';
import { marked } from 'marked';
import { PreviewImage } from './PreviewImage';
import { DiffView } from './DiffView';
import { diffSizeError, exceedsDiffLimit } from '@shared/project-files';
import type { PreviewFormat } from '../lib/workspace-files';

const markdownStyles = `
  body {
    box-sizing: border-box; max-width: 850px; margin: auto; padding: clamp(18px, 5vw, 42px);
    font: 15px/1.8 system-ui, "Microsoft YaHei", sans-serif; color: #263952; overflow-wrap: anywhere;
  }
  body > :first-child { margin-top: 0; }
  h1,h2,h3,h4,h5,h6 { color: #192d48; line-height: 1.4; margin: 1.4em 0 .55em; }
  h1 { font-size: 1.75em; } h2 { font-size: 1.4em; } h3 { font-size: 1.15em; }
  p,ul,ol,pre,blockquote,table { margin: 0 0 1em; }
  ul,ol { padding-left: 1.6em; }
  li > :last-child, blockquote > :last-child { margin-bottom: 0; }
  blockquote { padding: .5em 1em; border-left: 3px solid #97b7e3; color: #465f80; background: #f5f8fd; }
  pre,code { font-family: Consolas, Menlo, monospace; background: #f3f6fa; border-radius: 5px; }
  code { padding: .12em .3em; font-size: .93em; }
  pre { padding: .85em 1em; overflow: auto; }
  pre code { padding: 0; }
  table { display: block; overflow: auto; border-collapse: collapse; font-size: .95em; }
  th,td { padding: .4em .8em; border: 1px solid #dfe6ef; }
  th { background: #f5f8fd; }
  hr { border: 0; border-top: 1px solid #dfe6ef; }
  img { max-width: 100%; height: auto; }
`;

function previewDocument(source: string, format: PreviewFormat) {
  // 在离线文档中解析，脚本只在独立来源的预览框内执行。
  const page = document.implementation.createHTMLDocument('');
  page.documentElement.innerHTML = format === 'markdown' ? marked.parse(source, { async: false }) : source;
  page.querySelectorAll('base,meta,link,iframe,object,embed').forEach(node => node.remove());
  page.querySelectorAll('a,area').forEach(node => {
    node.removeAttribute('href');
    node.removeAttribute('xlink:href');
  });
  const policy = page.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  page.head.prepend(policy);
  if (format === 'markdown') {
    const style = page.createElement('style');
    style.textContent = markdownStyles;
    page.head.append(style);
  }
  return '<!doctype html>' + page.documentElement.outerHTML;
}

export const DocumentPreview = memo(function DocumentPreview({ format, doc }: { format: PreviewFormat; doc: Text }) {
  try {
    if (format === 'svg') {
      // 通过图片解码器展示，避免将 SVG 中的脚本或样式插入应用页面。
      const src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(doc.toString());
      return <div className="svg-preview"><PreviewImage src={src} alt="SVG" /></div>;
    }
    if (format === 'diff') {
      const patch = doc.toString();
      return exceedsDiffLimit(patch) ? <div role="alert" className="editor-error">{diffSizeError}</div>
        : <DiffView patch={patch} full />;
    }
    return <iframe title="文件预览" sandbox="allow-scripts"
      referrerPolicy="no-referrer" srcDoc={previewDocument(doc.toString(), format)} />;
  } catch {
    return <div role="alert" className="editor-error">无法预览此文件，可返回编辑查看原文。</div>;
  }
});
