/**
 * useConfigReadiness — 配置就绪检查 Hook
 *
 * 功能：
 * - 接收全局 config（只消费非模型槽位键：Python 环境等全局项）
 * - 返回 check(conversationReadiness)：入参为「本次发送将使用的会话模型配置就绪视图」，
 *   该视图由主进程按会话已落库的绑定方案解析（与 chat:send 运行期取值同一函数）
 * - check() 依次检查：
 *   1. 主智能体模型配置 3 项：baseUrl / apiKey / modelName 均非空
 *      （来源=会话绑定方案；无方案 = 三项全缺，调用方显式失败）
 *      文案与处置入口由主进程 reason 派生：本对话尚未选择方案 ≠ 没有任何方案 ≠ 三要素未填写
 *   2. Python 环境：customPythonPath 非空（自定义模式，全局语义）
 * - 返回 ConfigReadinessResult { isReady, missingItems }
 */

import { useCallback, useMemo } from 'react';
import type {
  AppSettings,
  ConfigMissingItem,
  ConfigReadinessResult,
  ConversationModelReadiness,
  MainModelMissingKey,
} from '@shared/types/config';

// ---------------------------------------------------------------------------
// Hook 参数
// ---------------------------------------------------------------------------

export interface UseConfigReadinessParams {
  /** 全局配置：仅消费非模型槽位键（Python 环境） */
  config: AppSettings | null;
}

// ---------------------------------------------------------------------------
// Hook 实现
// ---------------------------------------------------------------------------

export function useConfigReadiness({ config }: UseConfigReadinessParams) {
  /**
   * 就绪检查：大模型三要素只认「会话绑定方案的解析结果」，
   * 不读全局运行时 15 键（全局键仅是全局激活方案的投影，会话绑定方案非激活时必然误判）。
   * 传 null = 未取回解析结果 → 按三项全缺处理（显式失败，不静默放行）。
   */
  const check = useCallback((conversationReadiness: ConversationModelReadiness | null): ConfigReadinessResult => {
    const missingItems: ConfigMissingItem[] = [];

    // --- 1. 主智能体模型配置检查（来源=会话绑定方案，与运行期调用同源） ---
    const missingKeys: MainModelMissingKey[] = conversationReadiness === null
      ? ['baseUrl', 'apiKey', 'modelName']
      : conversationReadiness.missing;
    if (missingKeys.length > 0) {
      // 文案只按主进程给出的 reason 派生（与 chat:send 失败原因同一判定）：
      // 会话尚未选择方案 ≠ 没有任何方案 ≠ 三要素未填写，禁止把三者混成「没有模型配置」。
      const reason = conversationReadiness === null ? null : conversationReadiness.reason;
      const profilesAvailable = conversationReadiness === null ? 0 : conversationReadiness.profilesAvailable;
      const unbound = (reason === 'unbound' || reason === 'no-conversation') && profilesAvailable > 0;
      const detail: string[] = [];
      let label = '大模型配置';
      if (unbound) {
        label = '模型配置方案';
        detail.push('请为当前对话选择模型配置方案');
      } else if (reason === 'profile-missing') {
        label = '模型配置方案';
        detail.push('原方案已删除，请为当前对话重新选择方案');
      } else {
        if (conversationReadiness === null) {
          detail.push('暂时无法读取模型配置，请重试');
        } else if (!conversationReadiness.profileResolved) {
          detail.push(profilesAvailable ? '当前方案不可用，请重新选择方案' : '请先新建模型配置方案');
        } else {
          const fields = { baseUrl: '接口地址', apiKey: 'API 密钥', modelName: '模型名称' };
          detail.push('请填写' + missingKeys.map(key => fields[key]).join('、'));
        }
      }

      missingItems.push({
        type: 'llm_config',
        label,
        targetTab: 'model',
        detail,
      });
    }

    // --- 2. Python 环境检查（全局语义，保持原口径） ---
    const useBuiltin = config?.useBuiltinPython ?? true;

    if (!useBuiltin) {
      // 自定义模式：检查 customPythonPath 是否非空
      if (!config?.customPythonPath?.trim()) {
        missingItems.push({
          type: 'python_config',
          label: 'Python 环境',
          targetTab: 'python',
          detail: ['自定义 Python 路径未设置，请选择或输入 Python 解释器路径'],
        });
      }
    }

    return {
      isReady: missingItems.length === 0,
      missingItems,
    };
  }, [config]);

  return { check };
}
