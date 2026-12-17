/**
 * 配置管理器
 * 管理三类配置：写死配置、应用可配配置（SQLite持久化）、只读配置（运行时推断）
 */

import { HARDCODED_CONFIG, DEFAULT_MAX_TOKENS } from './env';
import type { HardcodedConfig, AppSettings, ComputedConfig, AppConfig } from '../../types/config';
import { DEFAULT_APP_SETTINGS, MODEL_SLOT_CONFIG_KEYS } from '@shared/constants';
import type { ModelProfile } from '@shared/types/config';
import { listSettings, saveSetting } from '../../db';
import { v4 as uuidv4 } from 'uuid';

export class ConfigManager {
  private hardcoded: HardcodedConfig;
  private settings: AppSettings;
  private computed: ComputedConfig;

  constructor() {
    this.hardcoded = { ...HARDCODED_CONFIG };
    this.settings = { ...DEFAULT_APP_SETTINGS };
    this.computed = this.buildComputedConfig();
  }

  /** 获取写死配置 */
  getHardcoded(): Readonly<HardcodedConfig> {
    return this.hardcoded;
  }

  /** 获取应用可配配置 */
  getSettings(): Readonly<AppSettings> {
    return this.settings;
  }

  /** 获取只读配置 */
  getComputed(): Readonly<ComputedConfig> {
    return this.computed;
  }

  /** 获取全量配置 */
  getAll(): AppConfig {
    return {
      hardcoded: { ...this.hardcoded },
      settings: { ...this.settings },
      computed: { ...this.computed },
    };
  }

  /** 更新应用配置（单个键） */
  setSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    this.settings[key] = value;
  }

  /** 批量更新应用配置 */
  patchSettings(patch: Partial<AppSettings>): void {
    Object.assign(this.settings, patch);
  }

  /**
   * 重新加载配置（从 SQLite settings 表读取并合并默认值）
   * 零兜底口径：方案列表与激活方案键一律保持库内原值——列表为空即「无方案」，
   * 激活键为空/悬空即「无选中方案」，加载期不补建默认方案、不补选第一个方案。
   */
  reload(): void {
    const rows = listSettings();
    const saved: Partial<AppSettings> = {};
    for (const [key, value] of Object.entries(rows)) {
      // 环境选择已下线，旧配置保留在库中，运行时沿用内置默认值。
      if (key === 'useBuiltinPython' || key === 'customPythonPath') continue;
      if (key in DEFAULT_APP_SETTINGS) {
        (saved as Record<string, unknown>)[key] = value;
      }
    }

    // 空串过滤的唯一例外：模型槽位键的 '' 是合法取值（如思考档位 ''=不设置）。
    // 若对槽位键按「空串→默认值」过滤，会把已保存的空态改写成默认档位（兜底回填）。
    const slotKeys = new Set<string>(MODEL_SLOT_CONFIG_KEYS);
    const filtered: Partial<AppSettings> = {};
    for (const [key, value] of Object.entries(saved)) {
      if (slotKeys.has(key) || (value !== '' && value !== null && value !== undefined)) {
        (filtered as Record<string, unknown>)[key] = value;
      }
    }

    this.settings = { ...DEFAULT_APP_SETTINGS, ...filtered };
    this.computed = this.buildComputedConfig();
  }

  /**
   * 检查是否已配置（configured 字段语义）
   * 至少一个模型的 API Key 已设置即视为已配置
   */
  isConfigured(): boolean {
    return this.settings.mainModelApiKey.length > 0
        || this.settings.executorModelApiKey.length > 0;
  }

  /** 构建运行时推断的只读配置 */
  private buildComputedConfig(): ComputedConfig {
    // 使用静态默认值
    return {
      APP_VERSION: '0.1.0',
      APP_NAME: 'Delepi',
      APP_PLATFORM: 'win32',
      APP_DATA_DIR: '',
    };
  }
}

/** 全局单例 */
export const configManager = new ConfigManager();
