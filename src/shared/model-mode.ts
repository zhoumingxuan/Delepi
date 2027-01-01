import { PROTOCOL_CONFIG_KEYS, resolveModelProtocolValue } from './constants';
import type { ModelProfile } from './types/config';

export const modelFields = {
  main: ['mainModelBaseUrl', 'mainModelApiKey', 'mainModelName'],
  executor: ['executorModelBaseUrl', 'executorModelApiKey', 'executorModelName'],
  vision: ['visionLlmBaseUrl', 'visionLlmApiKey', 'visionLlmModel'],
} as const;
export type ModelSection = keyof typeof modelFields;
export interface ModelModeRequest {
  profile: ModelProfile;
  source: ModelSection;
  visionEnabled: boolean;
}

// 三组共用连接信息。协议和思考程度仅用于两个智能体。
const sharedFields = [
  ...modelFields.main.map((_, i) => [modelFields.main[i], modelFields.executor[i], modelFields.vision[i]]),
  PROTOCOL_CONFIG_KEYS,
  ['mainThinkingLevel', 'executorThinkingLevel'] as const,
];

// agents 表示两个智能体共用配置，停用的独立视觉配置保持原值。
export type ModelMode = 'separate' | 'agents' | 'all';

export function connectionDifferences(profile: ModelProfile, visionEnabled: boolean) {
  return modelFields.main.flatMap((key, i) => {
    const value = profile[key] ?? '';
    const different = value !== (profile[modelFields.executor[i]] ?? '')
      || (visionEnabled && value !== (profile[modelFields.vision[i]] ?? ''));
    return different ? [i] : [];
  });
}

export function detectModelMode(profile: ModelProfile, visionEnabled: boolean): ModelMode {
  if ((profile.mainThinkingLevel ?? '') !== (profile.executorThinkingLevel ?? '')
      || connectionDifferences(profile, visionEnabled).length) return 'separate';
  return !visionEnabled && connectionDifferences(profile, true).length ? 'agents' : 'all';
}

export function modelFieldPatch(mode: ModelMode, key: string, value: unknown) {
  const group = mode !== 'separate' && sharedFields.find(keys => keys.some(k => k === key));
  if (!group) return { [key]: value };
  const keys = mode === 'agents' ? group.slice(0, 2) : group;
  return Object.fromEntries(keys.map(k => [k, value]));
}

export function modelModePatch(profile: ModelProfile, source: ModelSection, visionEnabled: boolean) {
  const patch: Partial<ModelProfile> = {};
  const mode = visionEnabled ? 'all' : 'agents';
  // 视觉识别没有协议和思考程度，从视觉配置统一时沿用主智能体设置。
  const effort = source === 'executor' ? profile.executorThinkingLevel : profile.mainThinkingLevel;
  patch.mainThinkingLevel = patch.executorThinkingLevel = effort ?? '';
  if (!connectionDifferences(profile, visionEnabled).length) return patch;
  for (const key of modelFields[source]) Object.assign(patch, modelFieldPatch(mode, key, profile[key] ?? ''));
  const protocol = resolveModelProtocolValue(source === 'executor' ? profile.executorModelProtocol : profile.mainModelProtocol);
  for (const key of PROTOCOL_CONFIG_KEYS) {
    if (resolveModelProtocolValue(profile[key]) !== protocol) patch[key] = protocol;
  }
  return patch;
}
