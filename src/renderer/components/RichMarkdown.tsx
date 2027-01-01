/**
 * RichMarkdown 组件
 * Markdown渲染 + 代码高亮(Prism.js One Dark) + Mermaid流程图
 * + ECharts图表 + LaTeX公式 + 思考链
 */

import { PreviewImage } from './PreviewImage';
import { useFileViewer } from './FileViewer';
import { localUrl } from '../lib/workspace-files';
import { DiffView } from './DiffView';
import {
  Actions,
  CodeHighlighter,
  Mermaid,
} from '@ant-design/x';
import { XMarkdown } from '@ant-design/x-markdown';
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark';
import {
  CheckOutlined,
  CopyOutlined,
  DiffOutlined,
} from '@ant-design/icons';
import Latex from '@ant-design/x-markdown/plugins/Latex';
import type { ComponentProps } from '@ant-design/x-markdown';
import type { XMarkdownProps } from '@ant-design/x-markdown';
import type {
  CSSProperties,
  MouseEvent,
  ReactNode,
} from 'react';
import { lazy, memo, Suspense } from 'react';

/** 动态导入 ECharts 块，避免阻塞首屏 */
const EChartsBlock = lazy(
  () => import('./EChartsBlock').then((mod) => ({ default: mod.EChartsBlock })),
);

const markdownConfig = {
  gfm: true,
  breaks: true,
  extensions: Latex(),
};

/**
 * DOMPurify 允许的 URI 协议正则
 *
 * 在 DOMPurify 默认正则基础上扩展 `file` 协议，以允许 Electron 客户端
 * 渲染本地文件（file:///E:/...）的图片与链接。
 *
 * 默认正则（dompurify 3.4.10）仅放行 http/https/ftp/ftps/mailto/tel/callto/sms/cid/xmpp/matrix，
 * file: 不在其中，会导致 XMarkdown 渲染的图片 src 被剥离。
 *
 * 注意：放宽该正则会引入 file:// XSS 风险，仅在受信桌面应用中使用。
 *
 * 新增分支 [a-z]:(?=[\\/])：放行 Windows 盘符绝对路径形态（E:\... / E:/...），
 * 由 LinkRenderer 的 localUrl 规范化为 file:/// URL 后再走本地文件打开链路。
 */
const ALLOWED_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[a-z]:(?=[\\/])|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

const blockquoteStyle: CSSProperties = {
  margin: '0.25rem 0',
  paddingLeft: '1rem',
  borderLeft: '2px solid light-dark(#e5e7eb, #546e91)',
  color: 'light-dark(#4b5563, #bccce1)',
};

const codeBlockSurface = 'hsl(220, 13%, 18%)';
const codeBlockHeaderSurface = 'hsl(220, 13%, 22%)';
const codeBlockForeground = 'hsl(220, 14%, 71%)';
const codeBlockBorder = 'rgba(255, 255, 255, 0.08)';

const inlineCodeStyle: CSSProperties = {
  padding: '0.1rem 0.35rem',
  border: '1px solid light-dark(#dce5f0, var(--line))',
  borderRadius: 4,
  background: 'light-dark(#f1f5f9, var(--row-hover))',
  color: 'light-dark(#1b426b, #c6d9f7)',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  boxDecorationBreak: 'clone',
  fontSize: '0.92em',
};

function nodeToText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(nodeToText).join('');
  }

  return '';
}

function extractFenceLanguage(lang?: string, className?: string): string {
  const direct = (lang ?? '').trim();

  if (direct) {
    return direct.split(/\s+/)[0] ?? '';
  }

  const match = className?.match(/language-([^\s]+)/i);
  return match?.[1] ?? '';
}

function parseJsonObject(code: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(code) as unknown;

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }

    return null;
  } catch {
    return null;
  }
}

function resolveChartPayload(
  language: string,
  code: string,
): {
  optionJson: string;
  height?: number;
} | null {
  if (language === 'echarts') {
    const option = parseJsonObject(code);

    if (!option) {
      return null;
    }

    return {
      optionJson: JSON.stringify(option),
    };
  }

  if (language !== 'chart') {
    return null;
  }

  const payload = parseJsonObject(code);

  if (!payload) {
    return null;
  }

  const library =
    typeof payload.library === 'string'
      ? payload.library.toLowerCase()
      : typeof payload.renderer === 'string'
        ? payload.renderer.toLowerCase()
        : '';
  const option = payload.option;
  const height = typeof payload.height === 'number' ? payload.height : undefined;

  if (
    (library === '' || library === 'echarts') &&
    option &&
    typeof option === 'object' &&
    !Array.isArray(option)
  ) {
    return {
      optionJson: JSON.stringify(option),
      height,
    };
  }

  return null;
}

function PreWrapper({ children }: ComponentProps) {
  return <>{children}</>;
}

function MarkdownTable({ children }: ComponentProps) {
  return <div className="markdown-table-scroll"><table>{children}</table></div>;
}

function CodeRenderer({
  children,
  block,
  lang,
  className,
}: ComponentProps) {
  const code = nodeToText(children).replace(/\n$/, '');
  const rawLang = extractFenceLanguage(lang, className);
  const specialLang = rawLang.toLowerCase();
  const forceHorizontalScrollbar = specialLang === 'json';

  const isPatch = specialLang === 'diff' || specialLang === 'patch';
  if (!block || isPatch) {
    const file = patchFile(code.trim());
    if (file) return <PatchLink file={file} />;
  }
  if (!block) {
    return <code style={inlineCodeStyle}>{children}</code>;
  }

  if (isPatch) return <DiffView patch={code} />;

  if (specialLang === 'mermaid') {
    return (
      <Mermaid
        style={{ margin: '0.5rem 0' }}
        actions={{
          enableCopy: true,
          enableDownload: true,
          enableZoom: true,
        }}
      >
        {code}
      </Mermaid>
    );
  }

  const chartPayload = resolveChartPayload(specialLang, code);

  if (chartPayload) {
    return (
      <Suspense fallback={<div style={{ height: chartPayload.height ?? 320, background: 'light-dark(#f5f5f5, var(--layer))', borderRadius: 8 }} />}>
        <EChartsBlock
          optionJson={chartPayload.optionJson}
          height={chartPayload.height}
        />
      </Suspense>
    );
  }

  return (
    <CodeHighlighter
      className="chat-code-highlighter"
      lang={rawLang || undefined}
      prismLightMode={false}
      header={() => (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 16px',
            background: codeBlockHeaderSurface,
            color: codeBlockForeground,
          }}
        >
          <span style={{ color: codeBlockForeground, fontWeight: 500 }}>
            {rawLang || 'code'}
          </span>
          <Actions.Copy
            text={code}
            styles={{
              root: {
                color: '#ffffff',
              },
            }}
            icon={[
              <CopyOutlined key="copy" style={{ color: '#ffffff' }} />,
              <CheckOutlined key="copied" style={{ color: '#ffffff' }} />,
            ]}
          />
        </div>
      )}
      styles={{
        code: {
          background: codeBlockSurface,
          borderColor: codeBlockBorder,
          maxWidth: '100%',
          overflowX: forceHorizontalScrollbar ? 'scroll' : 'auto',
          overflowY: 'hidden',
          scrollbarColor: 'rgba(148, 163, 184, 0.65) transparent',
          scrollbarGutter: 'stable',
          scrollbarWidth: 'thin',
        },
      }}
      classNames={{
        code: 'chat-code-scroll',
      }}
      highlightProps={{
        style: oneDark,
        customStyle: {
          display: 'block',
          width: 'max-content',
          minWidth: '100%',
          maxWidth: 'none',
          minHeight: 0,
          margin: 0,
          padding: 0,
          background: 'transparent',
          borderRadius: 0,
          overflow: 'visible',
        },
        codeTagProps: {
          style: {
            display: 'block',
            width: 'max-content',
            minWidth: '100%',
            minHeight: 0,
            overflow: 'visible',
            boxSizing: 'border-box',
            padding: '1rem',
            background: 'transparent',
            verticalAlign: 'top',
          },
        },
        lineProps: {
          style: {
            display: 'block',
            width: 'max-content',
            minWidth: '100%',
          },
        },
      }}
    >
      {code}
    </CodeHighlighter>
  );
}

function ImageRenderer({ src, alt }: ComponentProps) {
  const source = typeof src === 'string' ? src : '';
  const file = patchFile(source);
  if (file) return <PatchLink file={file} />;
  return <PreviewImage src={localUrl(source) ?? source} alt={typeof alt === 'string' ? alt : '图片'} />;
}

function isImageLinkUrl(urlText: string): boolean {
  try {
    const url = new URL(urlText);
    return /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isLocalFileUrl(urlText: string): boolean {
  try {
    return new URL(urlText).protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * Windows 绝对路径规范化：盘符形态（E:\... / E:/...）或 UNC（\\server\share\...）
 * 转换为 file:/// URL，使 isLocalFileUrl 能识别并经 IPC 打开。
 * 非 Windows 绝对路径形态返回 undefined，保持原 href 不变。
 */
function getUrlFileName(urlText: string): string | undefined {
  try {
    const url = new URL(urlText);
    const name = url.pathname.split('/').filter(Boolean).pop();
    return name ? decodeURIComponent(name) : undefined;
  } catch {
    return undefined;
  }
}

function patchFile(value: string) {
  if (!/^file:\/\/[^\r\n]+$/i.test(value)) return;
  const name = getUrlFileName(value);
  if (name && /\.(patch|diff)$/i.test(name)) return { target: value, name };
}

function PatchLink({ file, children }: { file: { name: string; target: string }; children?: ReactNode }) {
  const view = useFileViewer();
  const label = nodeToText(children).trim();
  return <a className="patch-link" href={file.target} title={'查看差异 · ' + file.name}
    onClick={event => { event.preventDefault(); view(file); }}>
    <DiffOutlined />{label && !/^file:\/\//i.test(label) ? children : file.name}
  </a>;
}

function LinkRenderer({
  children,
  domNode: _domNode,
  streamStatus,
  ...rest
}: ComponentProps) {
  const props = rest as ComponentProps & {
    href?: string;
  };
  const view = useFileViewer();
  const rawHref = props.href;
  const href = typeof rawHref === 'string'
    ? localUrl(rawHref) ?? rawHref
    : rawHref;
  const isLocalFile = typeof href === 'string' && isLocalFileUrl(href);
  const patch = href && patchFile(href);
  if (patch) return <PatchLink file={patch}>{children}</PatchLink>;
  const title = isLocalFile && typeof href === 'string'
    ? `打开 ${getUrlFileName(href) ?? '本地文件'}`
    : undefined;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isLocalFile || typeof href !== 'string') {
      return;
    }

    event.preventDefault();
    view({ target: href, name: getUrlFileName(href) ?? '本地文件' });
  };

  if (streamStatus === 'done' && typeof href === 'string' && isImageLinkUrl(href)) {
    return <PreviewImage src={href} alt={nodeToText(children).trim() || '图片'} />;
  }

  return (
    <a
      {...rest}
      href={href}
      target={isLocalFile ? undefined : '_blank'}
      rel={isLocalFile ? undefined : 'noopener noreferrer'}
      title={title}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}

function BlockquoteRenderer({
  children,
  domNode: _domNode,
  streamStatus: _streamStatus,
  style,
  ...rest
}: ComponentProps) {
  return (
    <blockquote
      {...rest}
      style={{
        ...blockquoteStyle,
        ...style,
      }}
    >
      {children}
    </blockquote>
  );
}

/**
 * XMarkdown streaming 配置类型：StreamingOption 未从 @ant-design/x-markdown 包根导出
 *   （实读 es/index.d.ts 导出清单：ComponentProps/StreamCacheTokenType/StreamStatus/Token/Tokens/XMarkdownProps），
 *   直接具名导入 StreamingOption 会 tsc 失败——改由根导出的 XMarkdownProps 推导。
 */
export type MarkdownStreamingOption = NonNullable<XMarkdownProps['streaming']>;

/**
 * 模块级冻结常量：hasNextChunk 是唯一功能开关（XMarkdown 内部 useStreaming 的
 *   增量缓存开关 enableCache）；enableAnimation/tail/animationConfig 保持默认(false)——
 *   不开动画以免反向增加渲染开销（fadeDuration 默认 200ms 每段都跑）。
 *   常量模块级冻结 = 引用天然稳定（XMarkdown 内部 Renderer 依赖 streaming 引用，见 index.js L75-79）。
 */
export const STREAMING_ACTIVE: MarkdownStreamingOption = { hasNextChunk: true };
/** loading→false 切换时传入：hasNextChunk=false 触发 XMarkdown 刷新全部缓存并完成渲染(flush)，终态输出完整全文 */
export const STREAMING_FLUSHED: MarkdownStreamingOption = { hasNextChunk: false };

// XMarkdown 按配置引用缓存解析器和渲染器，增量内容变化时保持配置稳定。
const dompurifyConfig = { ALLOWED_URI_REGEXP };
const markdownComponents = {
  pre: PreWrapper,
  table: MarkdownTable,
  code: CodeRenderer,
  a: LinkRenderer,
  img: ImageRenderer,
  blockquote: BlockquoteRenderer,
};

export const RichMarkdown = memo(function RichMarkdown({
  content,
  streaming,
}: {
  content: string;
  /** XMarkdown 流式渲染配置；不传（undefined）时不启用流式渲染（XMarkdown 常规渲染） */
  streaming?: MarkdownStreamingOption;
}) {
  return (
    <XMarkdown
      className="chat-rich-markdown"
      content={content}
      config={markdownConfig}
      openLinksInNewTab
      dompurifyConfig={dompurifyConfig}
      streaming={streaming}
      components={markdownComponents}
    />
  );
});
