import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isRecord } from '../../utils/index';

export const TASK_LOG_FILENAME = 'task_log.jsonl';
export const TASK_LOG_TYPE_VALUES: readonly string[] = ['错误', '警告', '信息'];

// 仅限制带回模型的摘录，磁盘原文始终保留。最近几条优先，以免旧错误挤掉后续的解决记录。
const MAX_LOG_CHARS = 4096;
const MAX_ENTRY_CHARS = 512;
const RECENT_COUNT = 4;
const MAX_EARLIER_CANDIDATES = 64;

interface LogExcerpt {
  line: number;
  severity: number;
  text: string;
}

function parseExcerpt(raw: string, line: number): LogExcerpt | null {
  let row: unknown;
  try {
    row = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(row)) return null;
  const { time, progress, log_type, content, severity } = row;
  if (typeof time !== 'string' || !time.trim() || time.length > 40 ||
      typeof progress !== 'number' || !(progress >= 0 && progress <= 100) ||
      typeof log_type !== 'string' || !TASK_LOG_TYPE_VALUES.includes(log_type) ||
      typeof content !== 'string' || !content.trim() ||
      typeof severity !== 'number' || !Number.isInteger(severity) || severity < 3 || severity > 10) {
    return null;
  }
  // 每条只占一行，日志内的换行和 Markdown 标题不能产生新的消息章节。
  const prefix = `- L${line} | ${time} | ${progress}% | ${log_type} | 重要度 ${severity} | `;
  const text = (prefix + content.trim()).replace(/[\r\n\u2028\u2029]+/g, ' ');
  // 长记录同时保留开头的操作对象和末尾的处理结果。
  const gap = '…（已截短）…';
  const tail = 128;
  const excerpt = text.length <= MAX_ENTRY_CHARS ? text
    : text.slice(0, MAX_ENTRY_CHARS - gap.length - tail) + gap + text.slice(-tail);
  return { line, severity, text: excerpt };
}

/** 按落盘顺序恢复本任务的日志。逐行读取，只保留有限候选，不将整份 JSONL 送入模型。 */
export async function readTaskLogBlock(finalOutputDir?: string): Promise<string> {
  const heading = '# 当前任务日志（** 记录当前任务关键过程日志，其内容【绝对准确】无需核对 **）';
  if (!finalOutputDir) return `${heading}\n未配置日志目录。`;
  const logPath = path.resolve(finalOutputDir, TASK_LOG_FILENAME);
  const recent: LogExcerpt[] = [];
  const earlier: LogExcerpt[] = [];
  let valid = 0;
  let invalid = 0;
  let line = 0;
  const stream = createReadStream(logPath, { encoding: 'utf8' });
  try {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const raw of lines) {
      line++;
      if (!raw.trim()) continue;
      const entry = parseExcerpt(raw, line);
      if (!entry) {
        invalid++;
        continue;
      }
      valid++;
      recent.push(entry);
      if (recent.length > RECENT_COUNT) {
        earlier.push(recent.shift()!);
        earlier.sort((a, b) => b.severity - a.severity || b.line - a.line);
        if (earlier.length > MAX_EARLIER_CANDIDATES) earlier.pop();
      }
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? `${heading}\n暂无日志。`
      : `${heading}\n日志暂时无法读取，请依据已有证据继续。`;
  } finally {
    stream.destroy();
  }

  const selected: LogExcerpt[] = [];
  let remaining = MAX_LOG_CHARS;
  for (const entry of [...recent, ...earlier]) {
    if (entry.text.length + 1 > remaining) continue;
    selected.push(entry);
    remaining -= entry.text.length + 1;
  }
  selected.sort((a, b) => a.line - b.line);
  return [
    heading,
    `已展示 ${selected.length}/${valid} 条有效记录。${invalid ? `已跳过 ${invalid} 条无效记录。` : ''}【完整日志】${logPath}`,
    ...selected.map(entry => entry.text),
  ].join('\n');
}
