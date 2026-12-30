import { message } from 'antd';
import type { RemotePath, VersionSource } from '@shared/project-files';

export interface WorkspaceFile {
  target: string;
  name: string;
  size?: number;
  uploaded?: boolean;
  remote?: RemotePath;
  projectName?: string;
  project?: import('@shared/smart-edit').EditorProject;
  versionSource?: VersionSource;
  edit?: boolean;
}

export function localUrl(path: string): string | undefined {
  const raw = path.trim();
  if (/^file:\/\//i.test(raw)) {
    try { return new URL(raw).href; } catch { return undefined; }
  }
  const windows = /^[A-Za-z]:[\\/]/.test(raw);
  const unc = /^\\\\[^\\/]+[\\/]/.test(raw);
  if (!windows && !unc && !/^\/(?!\/)/.test(raw)) return;
  const parts = (windows || unc ? raw.replace(/\\/g, '/') : raw).split('/');
  const root = unc ? 'file://' + parts[2] + '/' : windows ? 'file:///' + parts[0] + '/' : 'file:///';
  const tail = parts.slice(unc ? 3 : 1).map(segment => {
    try {
      return encodeURIComponent(decodeURIComponent(segment));
    } catch {
      return encodeURIComponent(segment);
    }
  });
  return root + tail.join('/');
}

export function displayPath(target: string) {
  try {
    const url = new URL(target);
    if (url.protocol !== 'file:') return target;
    const path = decodeURIComponent(url.pathname);
    if (url.host) return '//' + url.host + path;
    return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
  } catch { return target; }
}

export type PreviewFormat = 'html' | 'markdown' | 'diff';

export function previewFormat(name: string): PreviewFormat | undefined {
  if (/\.html?$/i.test(name)) return 'html';
  if (/\.(md|markdown)$/i.test(name)) return 'markdown';
  if (/\.(patch|diff)$/i.test(name)) return 'diff';
}

export function fileKind(name: string) {
  if (/\.(?:png|jpe?g|gif|bmp|webp|avif)$/i.test(name)) return 'image';
  if (/\.(?:mp4|webm|m4v|mov|ogv)$/i.test(name)) return 'video';
  if (/\.docx$/i.test(name)) return 'word';
  if (/\.xlsx$/i.test(name)) return 'sheet';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/^(?:Dockerfile|Makefile|README|LICENSE|CHANGELOG)$/i.test(name)
      || /\.(?:log(?:\.\d+)?|jsonl|ndjson|ini|cfg|conf|properties|env(?:\.\w+)?|gitignore|gitattributes|editorconfig)$/i.test(name)) return 'code';
  if (/\.(?:[cm]?[jt]sx?|py|rs|c|cc|cpp|cxx|cs|h|hpp|go|rb|java|kt|php|swift|sh|bash|zsh|ps1|sql|css|scss|html?|xml|xsd|svg|jsonc?|toml|vue|ya?ml|diff|patch|txt|csv|tsv|md|markdown)$/i.test(name)) return 'code';
  return 'other';
}

export async function openLocal(target: string) {
  try {
    await window.electronAPI.file.open(target);
  } catch {
    message.error(target === 'output' ? '交付目录尚未生成或暂时无法访问' : '无法打开，请确认文件仍在原位置且已安装关联程序');
  }
}

export async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    message.success('已复制');
  } catch {
    message.error('无法写入系统剪贴板');
  }
}
