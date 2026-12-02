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
 * 协议键清单（mainModelProtocol / executorModelProtocol）：协议字段无空态口径——
 * 缺键 / 空串 / null / 非法值一律经 resolveModelProtocolValue 归一为 'cc'（Chat Completion），
 * 不构成方案数据不完整，也不阻断切换、发送与导出。
 * 单一事实来源：主进程（方案槽位取值、运行期合成、列表态切换投影、导出）与渲染层
 * （显示值、切换回填）共用本清单；任一进程另立字面量都会让协议取值口径分叉。
 */
export const PROTOCOL_CONFIG_KEYS = ['mainModelProtocol', 'executorModelProtocol'] as const;

/**
 * 协议合法枚举值（cc / responses，两值不变）：主进程解析与渲染层呈现共用同一白名单。
 * 协议取值统一经 resolveModelProtocolValue 归一：值不在本清单内（缺键 / 空串 / null / 非法字符串）
 * 一律归为默认 'cc'；无方案空态不归位（保持未选择）。
 */
export const MODEL_PROTOCOL_VALUES = ['cc', 'responses'] as const;

export type ModelProtocolValue = (typeof MODEL_PROTOCOL_VALUES)[number];

/** 协议默认值（界面显示 Chat Completion）：缺键 / 空串 / 非法值的唯一归一口径 */
export const DEFAULT_MODEL_PROTOCOL_VALUE: ModelProtocolValue = 'cc';

/**
 * 取方案协议值（归一化唯一实现）：合法枚举原样返回，其余一律归为默认 'cc'。
 * 主进程（方案槽位取值、运行期配置合成、列表态切换投影）与渲染层（表单显示值、切换回填）
 * 全部经本函数取值，界面显示值与实际使用值同源。
 */
export function resolveModelProtocolValue(value: unknown): ModelProtocolValue {
  return (MODEL_PROTOCOL_VALUES as readonly unknown[]).includes(value)
    ? (value as ModelProtocolValue)
    : DEFAULT_MODEL_PROTOCOL_VALUE;
}

/**
 * 模型槽位键的空态取值（无方案时三块模型配置的唯一合法空值）。
 * 仅包含「存在空态取值」的 13 键；协议两键（mainModelProtocol/executorModelProtocol）不在本常量内：
 * 方案侧取值一律经 resolveModelProtocolValue 归一（缺键/空串/非法值 → 'cc'），无方案空态保持未选择。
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
