/**
 * 跨进程共享的常量定义
 * 主进程和渲染进程均从此文件导入
 */

import type { AppSettings } from './types/config';

/** 默认对话标题（fallback） */
export const DEFAULT_CONVERSATION_TITLE = '新对话';

/** 应用可配配置默认值（主进程和渲染进程共用同一份） */
export const DEFAULT_APP_SETTINGS: AppSettings = {
  mainModelBaseUrl: '',
  mainModelApiKey: '',
  mainModelName: '',
  mainModelMultimodal: true,
  mainThinkingLevel: 'high',
  mainModelProtocol: 'cc',

  executorModelBaseUrl: '',
  executorModelApiKey: '',
  executorModelName: '',
  // 子智能体推理档位默认 max（主智能体默认 high；默认值仅作缺省读取合并——不写库不迁移，存量非空档位不受影响）
  executorThinkingLevel: 'max',
  // 子智能体触发上下文压缩阈值（字符数）默认 ''=不设置；可选 64K/128K/256K（默认值仅作缺省读取合并——不写库不迁移）
  executorContextCompressionThreshold: '',
  executorModelProtocol: 'cc',

  // 视觉模型
  visionLlmApiKey: '',
  visionLlmBaseUrl: '',
  visionLlmModel: '',
  visionEnabled: true,

  // 模型档案（多槽位）
  modelProfiles: [],
  activeProfileId: '',

// 自定义技能标签（键白名单硬要求：必须与 AppSettings 同步，否则 reload 静默丢弃）
  customSkillTags: [],
  useBuiltinPython: true,
  customPythonPath: '',

  // 值守模式：键白名单硬要求同上（必须与 AppSettings 同步，否则 reload 静默丢弃）
  watchEnabled: false,
  watchMailboxAddress: '',
  watchMailboxAuthCode: '',
  watchPollIntervalMinutes: 2,
  watchReceiptRecipient: '',

  // 邮箱服务商：键白名单硬要求同上，必须与 AppSettings 逐键同步
  mailProviderType: 'qq',
  mailCustomImapHost: '',
  mailCustomImapPort: 993,
  mailCustomImapEncryption: 'ssl',
  mailCustomSmtpHost: '',
  mailCustomSmtpPort: 465,
  mailCustomSmtpEncryption: 'ssl',

  // 客户端自动更新：键白名单硬要求同上（必须与 AppSettings 逐键同步，否则 reload 静默丢弃）
  updateAutoCheckEnabled: true,
  // 更新地址默认空串=未自定义，运行时回落构建期默认值（默认值唯一来源见 update-constants.ts）
  updateBaseUrl: '',

};

/**
 * 模型配置方案槽位键全集（15 键 = 主智能体 6 + 执行子智能体 6 + 视觉识别 3）。
 * 单一事实来源：config-manager 的读取过滤、conversation-model-profile 的方案合成、
 * ipc-handlers 的方案切换/删除/导出与 config:save 目标定位统一引用本常量。
 * visionEnabled 为视觉识别总开关，不属槽位键、不入方案。
 */
export const MODEL_SLOT_CONFIG_KEYS = [
  'mainModelBaseUrl',
  'mainModelApiKey',
  'mainModelName',
  'mainModelMultimodal',
  'mainThinkingLevel',
  'mainModelProtocol',
  'executorModelBaseUrl',
  'executorModelApiKey',
  'executorModelName',
  'executorThinkingLevel',
  'executorContextCompressionThreshold',
  'executorModelProtocol',
  'visionLlmBaseUrl',
  'visionLlmApiKey',
  'visionLlmModel',
] as const;

/**
 * 协议键（必填枚举 'cc' | 'responses'，无空态取值：方案缺该键即方案数据不完整）。
 * 单一事实来源：主进程的方案完整性判定与渲染层的协议字段空态呈现共用本清单；
 * 任一进程另立字面量都会让「方案缺协议键」只剩「静默空白」一种表现形式。
 */
export const PROTOCOL_CONFIG_KEYS = ['mainModelProtocol', 'executorModelProtocol'] as const;

/**
 * 协议合法枚举值（必填枚举，无空态取值）：主进程完整性判定与渲染层缺键判定共用同一口径。
 * 值不在本清单内（缺键 / 空串 / null / 非法字符串）一律视为方案数据不完整，只呈现显式空态，
 * 不得合成任何默认协议值。
 */
export const MODEL_PROTOCOL_VALUES = ['cc', 'responses'] as const;

/**
 * 模型槽位键的空态取值（无方案时三块模型配置的唯一合法空值）。
 * 仅包含「存在空态取值」的 13 键；协议两键（mainModelProtocol/executorModelProtocol）
 * 为 'cc' | 'responses' 必填枚举、无空态取值，方案缺该键视为方案数据不完整，不得以默认值补齐。
 */
export const EMPTY_MODEL_SLOT_VALUES: Readonly<Record<string, string | boolean>> = {
  mainModelBaseUrl: '',
  mainModelApiKey: '',
  mainModelName: '',
  mainModelMultimodal: false,
  mainThinkingLevel: '',
  executorModelBaseUrl: '',
  executorModelApiKey: '',
  executorModelName: '',
  executorThinkingLevel: '',
  executorContextCompressionThreshold: '',
  visionLlmBaseUrl: '',
  visionLlmApiKey: '',
  visionLlmModel: '',
};

/** 单次最多上传文件数 */
export const MAX_UPLOAD_COUNT = 10;

/** 图片最大宽度（超过则缩放） */

/** 图片最大高度（超过则缩放） */
