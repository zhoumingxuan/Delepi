/**
 * conversation-model-profile — 会话级模型方案解析与绑定（模型配置方案 × 对话隔离）
 *
 * 一、数据源唯一：conversations.model_profile_id（''=无方案），界面与运行期只认该字段。
 * 二、读取口径（零兜底）：
 *   - 绑定方案存在且数据完整 → 该方案三块槽位值为唯一取值来源；
 *   - 绑定方案已被删除 → 当场清空该会话绑定并返回「无方案」（不回落激活方案、不回落全局键）；
 *   - 未绑定 → 「无方案」（不懒绑定、不自动选第一个方案）。
 * 三、写入口径：
 *   - 新建对话：默认方案由 resolveNewConversationProfile() 三级判定（最近选择变量 → 仅一个方案 → 全局激活方案），
 *     三级均未命中才显式写入空串（model_profile_id=''，创建即落库并校验行数）；不做懒绑定、不在首次发送时补写；
 *   - 切换对话：打开对话即对悬空绑定做自愈清空（reconcileConversationModelBinding）；
 *   - 切换方案：PROFILES_SWITCH 带 conversationId → 只改该会话绑定且校验写入结果；
 *   - 方案删除：PROFILES_DELETE 清空全部指向它的会话绑定。
 * 四、运行期：chat:send 与值守注入经 resolveConversationModelConfig() 取本次 run 快照；
 *   settings=null 表示无方案，调用方必须显式失败（禁止自造配置、禁止回退其他方案）。
 * 五、本模块不 import electron，可被 harness 直接驱动。
 */

import type {
  AppSettings,
  ConversationModelReadiness,
  MainModelMissingKey,
  ModelProfile,
} from '@shared/types/config';
import { EMPTY_MODEL_SLOT_VALUES, MODEL_SLOT_CONFIG_KEYS } from '@shared/constants';
import { configManager } from './config-manager';
import { getRecentSelectedProfileId, setRecentSelectedProfileId } from './recent-selected-profile';
import {
  createConversation,
  getConversationModelProfileId,
  setConversationModelProfileId,
} from '../../db/repositories/conversation.repo';
import type { ConversationRecord } from '../../db/types';

/** 方案槽位键全集（15 键，与 config:save 目标判定、PROFILES_SWITCH 写回逐键一致） */
export const PROFILE_CONFIG_KEYS = MODEL_SLOT_CONFIG_KEYS;

/** 协议键（必填枚举，无空态取值：方案缺该键即数据不完整） */
export const PROTOCOL_CONFIG_KEYS = ['mainModelProtocol', 'executorModelProtocol'] as const;

/** 生效配置来源（'conversation'=会话绑定方案；'none'=无方案，不可运行） */
export type ConversationModelConfigSource = 'conversation' | 'none';

/** 解析结果：本次 run 使用的模型配置快照 + 判定来源 */
export interface ResolvedConversationModelConfig {
  /** 生效方案 id（'' = 无方案） */
  profileId: string;
  profileName: string;
  source: ConversationModelConfigSource;
  /** 生效设置（source='conversation' 时为「全局非槽位键 + 方案槽位键」的新对象）；null = 无方案 */
  settings: AppSettings | null;
  /** 非阻断告警（悬空绑定自愈、方案数据不完整等），调用方写 WARN 日志 */
  warnings: string[];
}

/** 会话方案绑定只读视图（配置抽屉展示用，不产生写入） */
export interface ConversationModelProfileView {
  conversationId: string;
  /** 会话绑定的方案 id（'' = 无方案） */
  boundProfileId: string;
  /** 绑定方案名（无绑定/绑定失效时为空串） */
  boundProfileName: string;
  /** 绑定是否有效（true=绑定方案存在且数据完整） */
  boundProfileValid: boolean;
  /** 当前全局选中方案 id（'' = 无选中方案） */
  activeProfileId: string;
  activeProfileName: string;
}

/** 方案槽位已定义值（只取 15 键，不携带 id/name；未定义键不出现 → 调用方保持空态） */
export function pickProfileSlotValues(profile: ModelProfile): Partial<AppSettings> {
  const next: Record<string, unknown> = {};
  const source = profile as unknown as Record<string, unknown>;
  for (const key of PROFILE_CONFIG_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      next[key] = value;
    }
  }
  return next as Partial<AppSettings>;
}

/** 方案是否具备完整必需枚举键（缺协议键 = 数据不完整，不得以任何默认值补齐） */
export function isCompleteProfile(profile: ModelProfile): boolean {
  return PROTOCOL_CONFIG_KEYS.every((key) => {
    const value = profile[key];
    return value === 'cc' || value === 'responses';
  });
}

/**
 * 由方案合成当次可用配置：先清空 13 个可空槽位键，再逐键填入方案存储值。
 * 全局设置只提供非槽位键（visionEnabled 等）；协议两键由方案提供（调用前须经 isCompleteProfile 校验）。
 */
export function composeSettingsFromProfile(profile: ModelProfile): AppSettings {
  const next: Record<string, unknown> = {
    ...(configManager.getSettings() as unknown as Record<string, unknown>),
  };
  for (const key of PROFILE_CONFIG_KEYS) {
    if (key in EMPTY_MODEL_SLOT_VALUES) {
      next[key] = EMPTY_MODEL_SLOT_VALUES[key];
    }
  }
  const source = profile as unknown as Record<string, unknown>;
  for (const key of PROFILE_CONFIG_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      next[key] = value;
    }
  }
  return next as unknown as AppSettings;
}

/**
 * 解析某个会话本次 run 使用的模型配置（运行期唯一读取点）。
 *
 * 边界行为（全部为显式空态或显式失败，无任何回退分支）：
 * 1) 未绑定方案 → settings=null（无方案），调用方显式失败；
 * 2) 绑定方案已被删除 → 清空该会话绑定 + settings=null，不回落任何其他方案；
 * 3) 绑定方案缺必需协议键 → settings=null（方案数据不完整），不清空绑定、不补默认值；
 * 4) 无会话上下文 → settings=null（无方案）；
 * 5) 运行中切换方案不影响已经在跑的 run（快照语义），只影响下一次 run。
 */
export function resolveConversationModelConfig(conversationId: string | null): ResolvedConversationModelConfig {
  const warnings: string[] = [];
  if (!conversationId) {
    return { profileId: '', profileName: '', source: 'none', settings: null, warnings };
  }

  const boundId = getConversationModelProfileId(conversationId);
  if (!boundId) {
    return { profileId: '', profileName: '', source: 'none', settings: null, warnings };
  }

  const boundProfile = configManager.getSettings().modelProfiles.find((item) => item.id === boundId);
  if (!boundProfile) {
    // 绑定方案已被删除：当场清空绑定（切换对话/运行时双入口都会落到这里），不回落任何方案
    warnings.push(`会话绑定的方案 ${boundId} 已不存在：已清空该会话的方案绑定，本次按「无方案」处理`);
    try {
      setConversationModelProfileId(conversationId, '');
    } catch (err) {
      warnings.push(`悬空绑定清理失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return { profileId: '', profileName: '', source: 'none', settings: null, warnings };
  }

  if (!isCompleteProfile(boundProfile)) {
    warnings.push(
      `方案「${boundProfile.name}」缺少协议字段（mainModelProtocol/executorModelProtocol）：按「无方案」处理，不补任何默认值`,
    );
    return { profileId: boundId, profileName: boundProfile.name, source: 'none', settings: null, warnings };
  }

  return {
    profileId: boundProfile.id,
    profileName: boundProfile.name,
    source: 'conversation',
    settings: composeSettingsFromProfile(boundProfile),
    warnings,
  };
}

/** 读取会话绑定视图（只读，不写库；供配置抽屉展示「当前对话使用方案」） */
export function inspectConversationModelProfile(conversationId: string): ConversationModelProfileView {
  const settings = configManager.getSettings();
  const boundProfileId = getConversationModelProfileId(conversationId);
  const boundProfile = settings.modelProfiles.find((item) => item.id === boundProfileId);
  const activeProfile = settings.modelProfiles.find((item) => item.id === settings.activeProfileId);
  return {
    conversationId,
    boundProfileId: boundProfile ? boundProfileId : '',
    boundProfileName: boundProfile ? boundProfile.name : '',
    boundProfileValid: Boolean(boundProfile),
    activeProfileId: activeProfile ? activeProfile.id : '',
    activeProfileName: activeProfile ? activeProfile.name : '',
  };
}

/** 会话绑定状态（切换对话/打开对话时的自愈结果） */
export type ConversationBindingState = 'bound' | 'cleared' | 'none';

/**
 * 切换对话时刻的绑定自愈：绑定的方案已不存在 → 立即把该会话方案字段置空并落库。
 * @returns 'bound'=绑定有效；'cleared'=本次清空了悬空绑定；'none'=本来就没有绑定
 */
export function reconcileConversationModelBinding(conversationId: string): ConversationBindingState {
  const boundId = getConversationModelProfileId(conversationId);
  if (!boundId) {
    return 'none';
  }
  const exists = configManager.getSettings().modelProfiles.some((item) => item.id === boundId);
  if (exists) {
    return 'bound';
  }
  setConversationModelProfileId(conversationId, '');
  return 'cleared';
}

/**
 * 把会话绑定到指定方案（PROFILES_SWITCH 带 conversationId 时调用）。
 * profileId='' 表示解绑。返回是否命中会话行（调用方必须校验，禁止忽略写入结果）。
 */
export function bindConversationToProfile(conversationId: string, profileId: string): boolean {
  return setConversationModelProfileId(conversationId, profileId);
}

/**
 * 新建对话：model_profile_id 取 resolveNewConversationProfile() 的三级判定结果
 * （① 最近选择方案变量 ② 仅一个方案 ③ 全局激活方案 settings.activeProfileId），
 * 三级均未命中时显式写入空串（'' = 无方案）。
 * - 用户显式授权：仅一个方案时直选；右侧面板已选中方案时直接用（详见 resolveNewConversationProfile）；
 * - 判定与本模块 inspectNewConversationDefault、inspectConversationModelReadiness(null 分支)
 *   共用同一函数，不另写一份优先级；
 * - 不引入懒绑定、首次发送补写绑定、多方案时任取首项、默认方案合成等任何兜底路径；
 * - 由 createConversation 显式写入该值并校验落库行数（changes>0），不依赖列默认值；
 * - 值守「新建对话指令」复用本函数，因此同样按该三级判定得到默认方案（或空串）。
 */
export function createUnboundConversation(title?: string): ConversationRecord {
  const pendingProfile = resolveNewConversationProfile();
  const modelProfileId = pendingProfile ? pendingProfile.id : '';
  return createConversation(modelProfileId, title);
}

/**
 * 新建对话默认方案解析（新建对话链路唯一判定源，被 inspectNewConversationDefault、
 * createUnboundConversation、inspectConversationModelReadiness(null 分支) 三处复用）。
 *
 * 用户显式授权：仅一个方案时直选；右侧面板已选中方案时直接用。
 * 固定三级优先级（顺序不可调整）：
 * 1) 「最近选择的配置方案 ID」内存变量有值，且该方案仍在 modelProfiles 中 → 返回该方案；
 * 2) 否则 modelProfiles 长度恰为 1 → 返回该唯一方案（授权依据「仅一个方案时直选」，判定条件为
 *    modelProfiles.length === 1，多方案时不取任何首项）；
 * 3) 否则 settings.activeProfileId 非空，且该方案仍在 modelProfiles 中 → 返回该激活方案
 *    （授权依据「右侧面板已选中方案时直接用」：无会话态右侧配置面板「配置方案」下拉即以
 *    activeProfileId 为权威取值）；
 * 4) 三级均不满足 → null（无可用默认方案：不取首个方案、不在多方案时任取其一、不回落其他设置项）。
 *
 * 只读：不写内存变量、不写库、不写设置。
 */
export function resolveNewConversationProfile(): ModelProfile | null {
  const settings = configManager.getSettings();
  const recentProfileId = getRecentSelectedProfileId();
  if (recentProfileId !== '') {
    const recentProfile = settings.modelProfiles.find((item) => item.id === recentProfileId);
    if (recentProfile) {
      return recentProfile;
    }
  }
  if (settings.modelProfiles.length === 1) {
    // 用户显式授权：仅一个方案时直选（判定条件为长度恰为 1，多方案不取任何首项）
    return settings.modelProfiles[0];
  }
  const activeProfileId = settings.activeProfileId;
  if (activeProfileId !== '') {
    const activeProfile = settings.modelProfiles.find((item) => item.id === activeProfileId);
    if (activeProfile) {
      return activeProfile;
    }
  }
  return null;
}

/**
 * 新建对话前置检查结果（conv:create-precheck 返回）：无可用默认方案时需用户选择方案。
 */
export interface NewConversationCreatePrecheck {
  /** true=无可用默认方案（三级判定均未命中：变量无值或所指方案已删除、方案数不为 1、激活方案无值或已删除），需用户选择方案；false=已解析到默认方案，直接创建 */
  needsProfileSelection: boolean;
  /** 当前全部模型配置方案（供弹框选择） */
  profiles: ModelProfile[];
}

/**
 * 新建对话前置检查（新建对话两个入口共用：新建会话按钮 / 无会话直接发送）：
 * - 无可用默认方案（resolveNewConversationProfile() 返回 null，即三级判定全部未命中）
 *   → 需用户从现有方案中选择（返回当前方案列表）；
 * - 已解析到默认方案（三级判定命中任一级）→ 无需选择（按 createUnboundConversation 创建）。
 * 判定与 resolveNewConversationProfile 同源：不在此处另写一份优先级。
 * 只读：不写全局变量、不写库。
 */
export function inspectNewConversationDefault(): NewConversationCreatePrecheck {
  return {
    needsProfileSelection: resolveNewConversationProfile() === null,
    profiles: configManager.getSettings().modelProfiles,
  };
}

/**
 * 新建对话（用户已显式选择方案）：
 * 1) 校验所选方案仍在 modelProfiles 中（不存在即显式失败，不回落其他方案）；
 * 2) 以该方案 ID 作为 conversations.model_profile_id 创建对话（createConversation 校验落库行数）；
 * 3) 创建成功后写入「最近选择的配置方案 ID」全局变量（写入点仅此新建对话路径）。
 */
export function createConversationWithSelectedProfile(profileId: string): ConversationRecord {
  const profileExists = configManager
    .getSettings()
    .modelProfiles.some((item) => item.id === profileId);
  if (!profileExists) {
    throw new Error(`所选方案不存在或已被删除，无法创建对话：profileId=${profileId}`);
  }
  const record = createConversation(profileId);
  setRecentSelectedProfileId(profileId);
  return record;
}

/** 主模型三要素缺失项（settings=null 即无方案 → 三要素全缺，作为调用方显式失败的依据） */
function collectMainModelMissing(settings: AppSettings | null): MainModelMissingKey[] {
  const missing: MainModelMissingKey[] = [];
  if (!settings) {
    missing.push('baseUrl', 'apiKey', 'modelName');
    return missing;
  }
  if (settings.mainModelBaseUrl.trim() === '') {
    missing.push('baseUrl');
  }
  if (settings.mainModelApiKey.trim() === '') {
    missing.push('apiKey');
  }
  if (settings.mainModelName.trim() === '') {
    missing.push('modelName');
  }
  return missing;
}

/**
 * 「本次发送将会使用的模型配置」就绪视图（渲染层发送前置守卫的唯一来源）。
 *
 * - 有会话：与 chat:send / 值守注入完全同一函数 resolveConversationModelConfig（含悬空绑定自愈告警）；
 * - 无会话：与 createUnboundConversation 同一判定（新建对话即将绑定的方案）；
 * - 无方案 / 方案缺必需协议键：profileResolved=false + 三要素缺失全列，调用方显式失败；
 *   不回落全局激活方案、不选首个方案、不补任何默认值。
 */
export function inspectConversationModelReadiness(conversationId: string | null): ConversationModelReadiness {
  if (!conversationId) {
    const pendingProfile = resolveNewConversationProfile();
    if (!pendingProfile) {
      return {
        profileId: '',
        profileName: '',
        profileResolved: false,
        missing: collectMainModelMissing(null),
        warnings: [],
      };
    }
    const pendingSettings = isCompleteProfile(pendingProfile)
      ? composeSettingsFromProfile(pendingProfile)
      : null;
    return {
      profileId: pendingProfile.id,
      profileName: pendingProfile.name,
      profileResolved: pendingSettings !== null,
      missing: collectMainModelMissing(pendingSettings),
      warnings: [],
    };
  }
  const resolution = resolveConversationModelConfig(conversationId);
  return {
    profileId: resolution.profileId,
    profileName: resolution.profileName,
    profileResolved: resolution.settings !== null,
    missing: collectMainModelMissing(resolution.settings),
    warnings: resolution.warnings,
  };
}
