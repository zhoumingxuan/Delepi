import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { App, type FormInstance } from 'antd';
import type { AppSettings, ModelProfile } from '@shared/types/config';
import { modelFieldPatch, type ModelMode } from '@shared/model-mode';

interface Options {
  form: FormInstance<AppSettings>;
  profileId: string;
  mode: ModelMode;
  conversationId?: string | null;
  onSave: (key: keyof AppSettings, value: unknown, conversationId?: string | null, profileId?: string | null, mode?: ModelMode) => Promise<void> | void;
  setProfiles: Dispatch<SetStateAction<ModelProfile[]>>;
  displayConfig: Partial<AppSettings>;
}

// 失焦与切换可发生在同一事件循环。入队时固定目标，失败仅恢复未被再次编辑的字段。
export function useModelFieldSave(options: Options) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  const pending = useRef(Promise.resolve());
  const dirty = useRef(new Map<string, number>());
  const saved = useRef(new Map<string, unknown>());
  const current = useRef(options);
  current.current = options;
  const save = useCallback((key: keyof AppSettings, explicit?: unknown) => {
    const { form, profileId, mode, conversationId, onSave, setProfiles, displayConfig } = current.current;
    if (!profileId) return;
    const value = explicit === undefined ? form.getFieldValue(key) : explicit;
    const global = key === 'visionEnabled';
    const field = (global ? '' : profileId) + '/' + key;
    if (!dirty.current.has(field)) {
      const differentProtocols = mode !== 'separate' && key === 'mainModelProtocol'
        && displayConfig.mainModelProtocol !== displayConfig.executorModelProtocol;
      if (value === displayConfig[key] && !differentProtocols) return;
      saved.current.set(field, displayConfig[key]);
    }
    const ticket = (dirty.current.get(field) ?? 0) + 1;
    dirty.current.set(field, ticket);
    setSaving(true);
    pending.current = pending.current.then(async () => {
      try {
        await onSave(key, value, conversationId, global ? null : profileId, global ? undefined : mode);
        saved.current.set(field, value);
        if (!global) setProfiles(prev => prev.map(p => p.id === profileId
          ? { ...p, ...modelFieldPatch(mode, key, value) } : p));
      } catch {
        if (dirty.current.get(field) === ticket && current.current.profileId === profileId &&
          form.getFieldValue(key) === value) form.setFieldValue(key, saved.current.get(field));
        message.error('保存失败，已保留原配置');
      } finally {
        if (dirty.current.get(field) === ticket) {
          dirty.current.delete(field);
          saved.current.delete(field);
        }
        if (!dirty.current.size) setSaving(false);
      }
    });
  }, [message]);
  return { save, saving, pending };
}
