import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { TASK_LOG_FILENAME, TASK_LOG_TYPE_VALUES } from '../modules/executor-agent/executor-task-log';
import { deliverBriefDiff } from '../modules/executor-agent/brief-diff';
import { isRecord, normalizeString } from '../utils/index';
import { formatCurrentDateTime } from '../utils/helper';
import { resolveConversationOutputDir } from '../utils/storage-paths';
import { buildToolResult, type ToolResult } from './result';
import type { ToolRuntimeContext } from './runtime-context';

/**
 * 参数校验报错信息用：把单个参数当前值原样序列化为展示文本（完整原样输出，不截断、不截取、不做预览包装）。
 * 仅用于错误消息文案组装，不参与任何校验判定。
 */
function formatParamCurrentValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/* ============================================================
 * 任务日志工具（write_task_log）
 * ============================================================ */

/**
 * write_task_log：写入任务日志。
 * - 每次调用向最终输出目录下的 task_log.jsonl 追加恰好一行 JSON 记录（纯追加，永不覆盖）；
 * - 入参恰好四个：progress（任务进度 0~100）、log_type（日志类型：错误/警告/信息）、
 *   content（日志内容）、severity（关键程度：最小 3 最大 10）；
 * - 每行记录字段（键序固定）：time / progress / log_type / content / severity；
 * - 文件编码 UTF-8，每行以 \n 结尾。
 */
export async function writeTaskLog(
  input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const record = isRecord(input) ? input : {};
  const rawProgress = record['progress'];
  const logType = normalizeString(record['log_type']);
  const content = typeof record['content'] === 'string' ? record['content'] : '';
  const rawSeverity = record['severity'];
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (typeof rawProgress !== 'number' || !Number.isFinite(rawProgress) || rawProgress < 0 || rawProgress > 100) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_PROGRESS',
      message: `progress 必须为 0~100 的数值，当前值 ${formatParamCurrentValue(record['progress'])}`,
    });
  }

  if (!TASK_LOG_TYPE_VALUES.includes(logType)) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_LOG_TYPE',
      message: `log_type 必须为 错误 / 警告 / 信息 之一，当前值 ${formatParamCurrentValue(record['log_type'])}`,
    });
  }

  if (!content.trim()) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_EMPTY_CONTENT',
      message: `content 必须为非空字符串，当前值 ${formatParamCurrentValue(record['content'])}`,
    });
  }

  if (typeof rawSeverity !== 'number' || !Number.isInteger(rawSeverity) || rawSeverity < 3 || rawSeverity > 10) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_SEVERITY',
      message: `severity 必须为 3~10 的整数，当前值 ${formatParamCurrentValue(record['severity'])}`,
    });
  }

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const logPath = path.resolve(finalOutputDir, TASK_LOG_FILENAME);
  const row = {
    time: formatCurrentDateTime(),
    progress: rawProgress,
    log_type: logType,
    content,
    severity: rawSeverity,
  };
  await mkdir(finalOutputDir, { recursive: true });
  await appendFile(logPath, `${JSON.stringify(row)}\n`, 'utf8');

  return buildToolResult({
    success: true,
    code: 'WRITE_TASK_LOG_APPENDED',
    message: `已向任务日志追加 1 行：${logPath}`,
    data: {
      task_log_path: logPath,
      progress: rawProgress,
      log_type: logType,
      content,
      severity: rawSeverity,
    },
  });
}

/* ============================================================
 * 权威简报工具（authoritative_brief_write / authoritative_brief_read）
 * ============================================================ */

/** 章节 JSON 文件结构（落盘结构逐字一致：{"title":…,"content_list":[…]}） */
type AuthoritativeBriefChapter = {
  title: string;
  content_list: string[];
};

/** task_temp 目录名前缀：task_temp_{时间戳到秒} */
const AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX = 'task_temp_';

/** 最终输出目录下的核验产物文件名 */
const AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME = 'report.md';
const AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME = 'report.id';

/** 读取工具统一附加的 message 文案 */
const AUTHORITATIVE_BRIEF_READ_MESSAGE = 'report.md若核验存在问题可直接在文件上修改';

/** 同一任务会话（同一最终输出目录）内 task_temp 目录复用登记：finalOutputDir → task_temp 目录绝对路径 */
const authoritativeBriefTaskTempDirByFinalOutputDir = new Map<string, string>();

/** 生成 task_temp 目录路径：task_temp_{时间戳到秒}（秒级 Unix 时间戳） */
function buildAuthoritativeBriefTaskTempDirPath(finalOutputDir: string): string {
  return path.join(
    finalOutputDir,
    `${AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX}${Math.floor(Date.now() / 1000)}`,
  );
}

/** 判断目标路径是否存在 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** 取得（必要时创建）当前任务会话的 task_temp 目录：同一 finalOutputDir 内首次调用创建、后续调用复用 */
async function ensureAuthoritativeBriefTaskTempDir(finalOutputDir: string): Promise<string> {
  const recorded = authoritativeBriefTaskTempDirByFinalOutputDir.get(finalOutputDir);
  if (recorded) {
    return recorded;
  }
  const taskTempDir = buildAuthoritativeBriefTaskTempDirPath(finalOutputDir);
  await mkdir(taskTempDir, { recursive: true });
  authoritativeBriefTaskTempDirByFinalOutputDir.set(finalOutputDir, taskTempDir);
  return taskTempDir;
}

/** 解析当前任务会话的 task_temp 目录：优先取复用登记值；无登记时回扫最终输出目录内 task_temp_* 目录（取字典序最大者） */
async function resolveAuthoritativeBriefTaskTempDir(finalOutputDir: string): Promise<string | null> {
  const recorded = authoritativeBriefTaskTempDirByFinalOutputDir.get(finalOutputDir);
  if (recorded && (await pathExists(recorded))) {
    return recorded;
  }
  const entries = await readdir(finalOutputDir, { withFileTypes: true }).catch(() => []);
  const taskTempDirNames = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX))
    .map((entry) => entry.name)
    .sort();
  if (taskTempDirNames.length === 0) {
    return null;
  }
  return path.join(finalOutputDir, taskTempDirNames[taskTempDirNames.length - 1]);
}

/** 列出 task_temp 目录下的章节 JSON 文件名（按文件名升序＝毫秒时间戳升序） */
async function listAuthoritativeBriefChapterFileNames(taskTempDir: string): Promise<string[]> {
  const entries = await readdir(taskTempDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
}

/** 读取单个章节 JSON 文件；文件不可解析或结构不符时返回 null */
async function readAuthoritativeBriefChapterFile(
  filePath: string,
): Promise<AuthoritativeBriefChapter | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const title = typeof parsed['title'] === 'string' ? parsed['title'] : '';
    const rawContentList = parsed['content_list'];
    const contentList = Array.isArray(rawContentList)
      ? rawContentList.filter((item): item is string => typeof item === 'string')
      : [];
    return { title, content_list: contentList };
  } catch {
    return null;
  }
}

/** 单个章节 JSON → Markdown 章节（## 标题 + content_list 逐条段落） */
function buildAuthoritativeBriefChapterMarkdown(chapter: AuthoritativeBriefChapter): string {
  const contentText = chapter.content_list.join('\n\n');
  return contentText ? `## ${chapter.title}\n\n${contentText}` : `## ${chapter.title}`;
}

/** 生成下一个毫秒时间戳文件名（{毫秒时间戳}.json；同毫秒撞名时顺延 1 毫秒直到可用） */
async function nextAuthoritativeBriefChapterFileName(taskTempDir: string): Promise<string> {
  let timestampMs = Date.now();
  while (await pathExists(path.join(taskTempDir, `${timestampMs}.json`))) {
    timestampMs += 1;
  }
  return `${timestampMs}.json`;
}

/**
 * authoritative_brief_write：按章节写入权威简报数据。
 * - 调用时在最终输出目录下建立 task_temp_{时间戳到秒} 目录（同一任务会话内复用同一目录）；
 * - 每个章节一个 JSON 文件，文件名使用毫秒级时间戳（不得以章节名作文件名）；
 * - 章节名不同则新建 JSON 文件；章节名相同则向既有 JSON 文件的 content_list 追加该章节内容。
 */
export async function authoritativeBriefWrite(
  input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const record = isRecord(input) ? input : {};
  const chapterTitle = normalizeString(record['chapter_title']);
  const chapterContent = typeof record['chapter_content'] === 'string' ? record['chapter_content'] : '';
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (!chapterTitle) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_EMPTY_CHAPTER_TITLE',
      message: `chapter_title 必须为非空字符串，当前值 ${formatParamCurrentValue(record['chapter_title'])}`,
    });
  }

  if (!chapterContent.trim()) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_EMPTY_CHAPTER_CONTENT',
      message: `chapter_content 必须为非空字符串，当前值 ${formatParamCurrentValue(record['chapter_content'])}`,
    });
  }

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const taskTempDir = await ensureAuthoritativeBriefTaskTempDir(finalOutputDir);
  const chapterFileNames = await listAuthoritativeBriefChapterFileNames(taskTempDir);

  for (const fileName of chapterFileNames) {
    const filePath = path.join(taskTempDir, fileName);
    const existing = await readAuthoritativeBriefChapterFile(filePath);
    if (!existing || existing.title !== chapterTitle) {
      continue;
    }
    const nextContentList = [...existing.content_list, chapterContent];
    await writeFile(
      filePath,
      JSON.stringify({ title: chapterTitle, content_list: nextContentList }),
      'utf8',
    );

    return buildToolResult({
      success: true,
      code: 'AUTHORITATIVE_BRIEF_CHAPTER_APPENDED',
      message: `章节「${chapterTitle}」已存在，章节内容已追加到既有 JSON 文件的 content_list（累计 ${nextContentList.length} 项）`,
      data: {
        chapter_title: chapterTitle,
        chapter_file: filePath,
        content_list_length: nextContentList.length,
        created: false,
      },
    });
  }

  const fileName = await nextAuthoritativeBriefChapterFileName(taskTempDir);
  const filePath = path.join(taskTempDir, fileName);
  await writeFile(
    filePath,
    JSON.stringify({ title: chapterTitle, content_list: [chapterContent] }),
    'utf8',
  );

  return buildToolResult({
    success: true,
    code: 'AUTHORITATIVE_BRIEF_CHAPTER_CREATED',
    message: `已新建章节「${chapterTitle}」的 JSON 文件（content_list 1 项）`,
    data: {
      chapter_title: chapterTitle,
      chapter_file: filePath,
      content_list_length: 1,
      created: true,
    },
  });
}

/**
 * authoritative_brief_read：读取 task_temp_{时间戳到秒} 目录下全部 JSON（按文件名升序）组装 Markdown 章节，
 * 追加写入最终输出目录的 report.md（不存在则新建），生成 GUID 写入 report.id（不存在则新建）；
 * 以两个字段输出（组装后的 Markdown 内容、GUID），并附加 report.md 绝对路径与 message，不做截断等任何其他处理；
 * 完成后删除 task_temp 目录。重复调用（report.md 与 report.id 已存在）时直接读取这两个文件返回，不做其他事。
 */
export async function authoritativeBriefRead(
  _input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_READ_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const reportMdPath = path.resolve(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME);
  const reportIdPath = path.resolve(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME);

  // 重复调用：report.md 与 report.id 均已存在 → 直接读取这两个文件输出，不做其他事
  if ((await pathExists(reportMdPath)) && (await pathExists(reportIdPath))) {
    const markdownContent = await readFile(reportMdPath, 'utf8');
    const guid = await readFile(reportIdPath, 'utf8');
    return buildToolResult({
      success: true,
      code: 'AUTHORITATIVE_BRIEF_READ_SUCCESS',
      message: AUTHORITATIVE_BRIEF_READ_MESSAGE,
      data: {
        markdown_content: markdownContent,
        guid,
        report_md_path: reportMdPath,
      },
    });
  }

  const taskTempDir = await resolveAuthoritativeBriefTaskTempDir(finalOutputDir);
  if (!taskTempDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_READ_TASK_TEMP_DIR_NOT_FOUND',
      message: `未在最终输出目录找到 task_temp 目录，无法核验：${finalOutputDir}`,
    });
  }

  const chapterFileNames = await listAuthoritativeBriefChapterFileNames(taskTempDir);
  const chapterBlocks: string[] = [];
  for (const fileName of chapterFileNames) {
    const chapter = await readAuthoritativeBriefChapterFile(path.join(taskTempDir, fileName));
    if (!chapter) {
      continue;
    }
    chapterBlocks.push(buildAuthoritativeBriefChapterMarkdown(chapter));
  }
  const brief = chapterBlocks.length > 0 ? `${chapterBlocks.join('\n\n')}\n` : '';
  const markdownContent = context.executionTarget?.kind === 'ssh' && context.conversationId
    ? await deliverBriefDiff(brief, resolveConversationOutputDir(context.conversationId)) : brief;

  await appendFile(reportMdPath, markdownContent, 'utf8');

  const guid = randomUUID();
  await writeFile(reportIdPath, guid, 'utf8');

  await rm(taskTempDir, { recursive: true, force: true });
  authoritativeBriefTaskTempDirByFinalOutputDir.delete(finalOutputDir);

  return buildToolResult({
    success: true,
    code: 'AUTHORITATIVE_BRIEF_READ_SUCCESS',
    message: AUTHORITATIVE_BRIEF_READ_MESSAGE,
    data: {
      markdown_content: markdownContent,
      guid,
      report_md_path: reportMdPath,
    },
  });
}

export { formatParamCurrentValue, AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME };
