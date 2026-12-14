/**
 * 执行子智能体最终输出协议解析器
 * 
 * 适配：import 路径
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '../../utils/index';
import {
  JSON_CODE_BLOCK_START,
  JSON_CODE_BLOCK_END,
  DELIVERY_TYPE_AUTHORITATIVE_REPORT,
  AUTHORITATIVE_REPORT_CONTENT_FIELD_NAME,
  type ExecutorDeliveryType,
} from '../../constants';

/** 最终输出目录内权威简报成品文件名（固定；authoritative_brief_read 追加写入） */
const AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME = 'report.md';

// ============================================================
// 类型定义
// ============================================================

export interface ExecutorStructuredPayload {
  success: boolean;
  summary: string;
  reportId: string;
  result: Record<string, unknown> | null;
  warnings: string[];
  errors: string[];
  temporaryPaths: string[];
}

// ============================================================
// 内部类型
// ============================================================

type FinalOutputPayload = {
  success: boolean;
  warnings: string[];
  errors: string[];
  reportId: string;
};

export type ExecutorStructuredPayloadParseResult = {
  payload: ExecutorStructuredPayload | null;
  error: string | null;
};

// ============================================================
// 工具函数
// ============================================================

function buildParseFailure(error: string): ExecutorStructuredPayloadParseResult {
  return { payload: null, error };
}

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
}

function readStringArrayLoose(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string =>
    typeof item === 'string' && Boolean(item.trim()));
}

function normalizeErrorArray(value: unknown): {
  value: string[] | null;
  error: string | null;
} {
  if (!Array.isArray(value)) {
    return {
      value: null,
      error: `success=false 时 errors 必须是非空 string[]，当前类型为 ${describeValueType(value)}。`,
    };
  }

  const invalidIndex = value.findIndex((item) =>
    typeof item !== 'string' || !item.trim());

  if (invalidIndex !== -1) {
    return {
      value: null,
      error: `success=false 时 errors[${invalidIndex}] 必须是非空字符串。`,
    };
  }

  if (value.length === 0) {
    return {
      value: null,
      error: 'success=false 时 errors 必须是非空 string[]。',
    };
  }

  return { value, error: null };
}

function normalizeReportId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseFinalOutputJson(raw: string): {
  value: unknown;
  error: string | null;
} {
  const normalized = raw.trim();
  const startFence = JSON_CODE_BLOCK_START;
  const endFence = JSON_CODE_BLOCK_END;

  if (!normalized) {
    return { value: null, error: '最终输出为空。' };
  }

  let scoped = normalized;
  const startFenceIndex = scoped.indexOf(startFence);

  if (startFenceIndex !== -1) {
    const afterStartFence = scoped.slice(startFenceIndex + startFence.length);
    const endFenceIndex = afterStartFence.lastIndexOf(endFence);
    scoped = endFenceIndex === -1
      ? afterStartFence
      : afterStartFence.slice(0, endFenceIndex);
  }

  const objectStart = scoped.indexOf('{');
  const objectEnd = scoped.lastIndexOf('}');

  if (objectStart === -1 || objectEnd === -1 || objectEnd <= objectStart) {
    return { value: null, error: '最终输出中未找到完整 JSON 对象。' };
  }

  const jsonText = scoped.slice(objectStart, objectEnd + 1);

  try {
    return { value: JSON.parse(jsonText) as unknown, error: null };
  } catch (error) {
    return {
      value: null,
      error: `最终 JSON 解析失败：${formatUnknownError(error)}。`,
    };
  }
}

function readFinalOutputFile(
  finalOutputDir: string,
  filename: string,
): Promise<string> {
  return readFile(path.join(finalOutputDir, filename), 'utf8');
}

async function readFinalOutputFileIfPresent(
  finalOutputDir: string | undefined,
  filename: string,
): Promise<string | null> {
  if (!finalOutputDir || !filename) return null;
  try {
    return await readFinalOutputFile(finalOutputDir, filename);
  } catch {
    return null;
  }
}

function normalizeFinalOutputPayload(
  value: unknown,
): {
  payload: FinalOutputPayload | null;
  error: string | null;
} {
  const source = isRecord(value) ? value : {};

  if (typeof source.success !== 'boolean') {
    return {
      payload: null,
      error: `success 必须是 boolean，当前类型为 ${describeValueType(source.success)}。`,
    };
  }

  let errors: string[] = [];

  if (!source.success) {
    const normalizedErrors = normalizeErrorArray(source.errors);
    if (normalizedErrors.error) {
      return { payload: null, error: normalizedErrors.error };
    }
    errors = normalizedErrors.value ?? [];
  }

  const payload: FinalOutputPayload = {
    success: source.success,
    warnings: readStringArrayLoose(source.warnings),
    errors,
    reportId: normalizeReportId(source.report_id),
  };

  return { payload, error: null };
}

/**
 * 读取最终输出目录内的权威简报成品内容（固定文件名 report.md，由 authoritative_brief_read 写入）。
 * 交付物文件名不再由最终输出协议 JSON 指定：权威简报成品固定为 report.md（authoritative_brief_read 写入）。
 */
async function readAuthoritativeReportContent(
  finalOutputDir: string | undefined,
  deliveryType: string,
): Promise<string> {
  if (deliveryType !== DELIVERY_TYPE_AUTHORITATIVE_REPORT) {
    return '';
  }
  return (await readFinalOutputFileIfPresent(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME)) ?? '';
}

/**
 * 解析执行子智能体最终输出为结构化协议
 */
export async function parseExecutorStructuredPayload(options: {
  raw: string;
  deliveryType: ExecutorDeliveryType;
  finalOutputDir?: string;
}): Promise<ExecutorStructuredPayloadParseResult> {
  try {
    const parsedJson = parseFinalOutputJson(options.raw);
    if (parsedJson.error) {
      return buildParseFailure(parsedJson.error);
    }

    const finalOutput = normalizeFinalOutputPayload(parsedJson.value);

    if (finalOutput.error || !finalOutput.payload) {
      return buildParseFailure(finalOutput.error ?? '最终 JSON 字段无法解析。');
    }

    // 最终输出协议中的文件名类字段已删除：不再按字段读取摘要文件或交付物文件；
    // 权威简报成品固定为最终输出目录内的 report.md（由 authoritative_brief_read 写入）。
    const reportContent = await readAuthoritativeReportContent(
      options.finalOutputDir,
      options.deliveryType,
    );

    const result: Record<string, unknown> = reportContent
      ? { [AUTHORITATIVE_REPORT_CONTENT_FIELD_NAME]: reportContent }
      : {};

    return {
      payload: {
        success: finalOutput.payload.success,
        summary: reportContent,
        reportId: finalOutput.payload.reportId,
        result,
        warnings: finalOutput.payload.warnings,
        errors: finalOutput.payload.errors,
        temporaryPaths: [],
      },
      error: null,
    };
  } catch (error) {
    return buildParseFailure(`解析最终输出时发生异常：${formatUnknownError(error)}。`);
  }
}
