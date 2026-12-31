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
  jump?: { from: number; to: number; version: string; page?: number; encoding?: import('@shared/project-files').TextEncoding };
}

export function localUrl(path: string, literal = false): string | undefined {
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
    if (literal) return encodeURIComponent(segment);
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

export type PreviewFormat = 'html' | 'markdown' | 'diff' | 'svg';

export function previewFormat(name: string): PreviewFormat | undefined {
  if (/\.svg$/i.test(name)) return 'svg';
  if (/\.html?$/i.test(name)) return 'html';
  if (/\.(md|markdown)$/i.test(name)) return 'markdown';
  if (/\.(patch|diff)$/i.test(name)) return 'diff';
}

const mediaTypes = new Map(Object.entries({
  png: 'image/png', apng: 'image/apng', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg',
  gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', weba: 'audio/webm',
}));

export function mediaType(name: string) {
  return mediaTypes.get(/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '');
}

export function fileKind(name: string) {
  const media = mediaType(name)?.split('/')[0];
  if (media === 'image' || media === 'video' || media === 'audio') return media;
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
