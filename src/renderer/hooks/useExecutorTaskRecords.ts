/**
 * useExecutorTaskRecords —— executor 任务记录渲染侧唯一数据 hook
 *
 * 信号只携带索引。用会话和委派 ID 共同标识任务，只有当前对话拉取明细。
 * 切换、聚焦和打开面板时复用本地游标。会话关闭后不发起补偿请求。
 *
 * 思考数据来源唯一性：本 hook 只消费 executor:record-signal / executor:get-task-record，
 * 不订阅 chat:thinking，不读取 message.thinking / message.segments（主智能体链路零交集）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from './useChat';
import {
  buildExecutorTaskMessages,
  type ExecutorTaskChatMessage,
  type ExecutorTaskView,
} from '../lib/executor-record-messages';
import type {
  ExecutorRecordEntry,
  ExecutorTaskMessageSendResult,
  ExecutorTaskRecordQueryResult,
  ExecutorTaskRecordSignal,
  ExecutorTaskRecordStatus,
} from '@shared/types/executor-record';

/**
 * 显示侧单点回滚开关：置 false 即整体停用新显示侧
 * （右栏不挂载、任务卡徽标分支短路回既有渲染）；主进程记录与信号不受影响。
 * 该开关为纯显示开关，非交互功能开关。
 */
export const EXECUTOR_RECORD_PANEL_ENABLED = true;

/** 信号去抖窗口（对齐旧管道 补偿机件的 200ms 模式） */
const SIGNAL_DEBOUNCE_MS = 200;
/** 心跳对账间隔（仅存在 running 任务时启用） */
const HEARTBEAT_INTERVAL_MS = 5_000;

export type { ExecutorTaskView, ExecutorTaskBadge, ExecutorTaskChatMessage } from '../lib/executor-record-messages';

const taskKey = (conversationId: string, callId: string) => JSON.stringify([conversationId, callId]);

interface TaskQueryState {
  conversationId: string;
  dirty: boolean;
  timer: number | null;
  inFlight: boolean;
}

export interface UseExecutorTaskRecordsResult {
  forgetTasks: (conversationIds: string[]) => void;
  /** 当前对话的任务视图（按 delegateCallId 索引；含归档态 hasRecords=false 条目供右栏空态消费） */
  taskViews: Record<string, ExecutorTaskView>;
  /** 打开右栏并更新目标任务（目标不同即切换） */
  openTask: (delegateCallId: string) => void;
  /** 关闭右栏 */
  closePanel: () => void;
  /** 任务级隔离停止（仅停止目标任务；静默容错，无乐观更新与全局提示；任务终态由主进程信号链路收敛，
   *  整体执行收尾由主进程在“本会话已无其他 running 任务”时经 chat:aborted 链路联动） */
  stopTask: (delegateCallId: string) => void;

  /** 任务级交互消息发送：返回后端受理结果（accepted 后视觉态由 record-signal 链路驱动；
   *  渲染层自产 reason: unavailable/ipc-error；不在本 hook 内做乐观更新） */
  sendTaskMessage: (
    delegateCallId: string,
    message: string,
  ) => Promise<ExecutorTaskMessageSendResult>;
  /** 右栏当前目标任务 id（唯一目标状态） */
  activeDelegateCallId: string | null;
  /** 右栏当前目标任务视图（无目标或已归档时可能为 null / hasRecords=false） */
  activeTaskView: ExecutorTaskView | null;
  /** 时间线合并用虚拟消息（仅当前会话且记录存续的任务） */
  executorTaskMessages: ChatMessage[];
}

export function useExecutorTaskRecords(options: {
  conversationId: string | null;
}): UseExecutorTaskRecordsResult {
  const { conversationId } = options;

  const [allViews, setTaskViews] = useState<Record<string, ExecutorTaskView>>({});
  const [activeDelegateCallId, setActiveDelegateCallId] = useState<string | null>(null);

  /** 视图镜像（订阅闭包内读最新，避免闭包过期） */
  const taskViewsRef = useRef<Record<string, ExecutorTaskView>>({});
  taskViewsRef.current = allViews;
  /** 当前活跃会话镜像 */
  const conversationIdRef = useRef<string | null>(conversationId);
  conversationIdRef.current = conversationId;
  /** per-task 拉取状态（in-flight 去重 + dirty 补偿轮） */
  const queryStatesRef = useRef<Map<string, TaskQueryState>>(new Map());
  /** 活跃会话已知任务集合（按会话隔离，切回时增量对账） */
  const knownTasksByConversationRef = useRef<Map<string, Set<string>>>(new Map());

  const getQueryState = useCallback((key: string, conversationId: string): TaskQueryState => {
    let state = queryStatesRef.current.get(key);
    if (!state) {
      state = { conversationId, dirty: false, timer: null, inFlight: false };
      queryStatesRef.current.set(key, state);
    }
    return state;
  }, []);

  const forgetTasks = useCallback((conversationIds: string[]) => {
    if (!conversationIds.length) return;
    const deleted = new Set(conversationIds);
    for (const id of deleted) knownTasksByConversationRef.current.delete(id);
    for (const [key, state] of queryStatesRef.current) {
      if (!deleted.has(state.conversationId)) continue;
      if (state.timer !== null) window.clearTimeout(state.timer);
      state.dirty = false;
      queryStatesRef.current.delete(key);
    }
    setTaskViews(prev => {
      const remaining = Object.entries(prev).filter(([, view]) => !deleted.has(view.conversationId));
      return remaining.length === Object.keys(prev).length ? prev : Object.fromEntries(remaining);
    });
  }, []);

  /** 增量合并（拉取为准）：reset 整体替换；seq 已存在覆盖、不存在按 seq 插入；
   *  服务端保证唯一 running 思考草稿恒在每个响应中——本地 running 思考条目未出现在响应中
   *  即已被 seal/移除，本地收敛为 completed（防游标永久滞留）。 */
  const applyQueryResult = useCallback(
    (conversationIdOfTask: string, delegateCallId: string, result: ExecutorTaskRecordQueryResult) => {
      const key = taskKey(conversationIdOfTask, delegateCallId);
      setTaskViews((prev) => {
        const existing = prev[key];
        if (!result.found) {
          if (!existing) {
            return prev; // 未知任务且已清理：不建视图
          }
          // 记录已随轮末/会话删除清理：保留元数据（右栏归档空态），清空条目，卸载入口
          return {
            ...prev,
            [key]: { ...existing, entries: [], result: undefined, hasRecords: false },
          };
        }

        // 心跳没有增量时保持引用，避免重建整条任务时间线。
        if (existing?.hasRecords && !result.reset && result.latestSeq === existing.latestSeq &&
            existing.status === result.status && existing.finishedAt === result.finishedAt && existing.result === result.result &&
            !result.entries.length && !existing.entries.some(item => item.kind === 'thinking' && item.status === 'running')) {
          return prev;
        }
        // 服务端按序追加，原位变更保留序号。Map 覆盖同序号时维持插入顺序。
        const entries = new Map<number, ExecutorRecordEntry>();
        if (existing && !result.reset) for (const item of existing.entries) entries.set(item.seq, item);
        const servedSeqs = new Set<number>();
        for (const item of result.entries) {
          servedSeqs.add(item.seq);
          entries.set(item.seq, item);
        }
        const merged = Array.from(entries.values());
        // running 思考草稿权威收敛：响应必含当前 running 草稿；未随响应返回的本地
        // running 思考条目（seq ≤ 响应 latestSeq）已被 seal —— 本地收敛为 completed
        for (let i = 0; i < merged.length; i += 1) {
          const item = merged[i];
          if (item.kind === 'thinking' && item.status === 'running' && !servedSeqs.has(item.seq)) {
            merged[i] = {
              ...item,
              status: 'completed',
              finishedAt: item.finishedAt ?? new Date().toISOString(),
            };
          }
        }

        const nextView: ExecutorTaskView = {
          conversationId: conversationIdOfTask,
          delegateCallId,
          taskId: existing?.taskId ?? '',
          taskName: result.taskName || existing?.taskName || '',
          status: result.status,
          latestSeq: result.latestSeq,
          entries: merged,
          // 后台任务可能在切回对话时才首次拉取，计时以主进程的任务记录为准。
          createdAt: result.createdAt,
          finishedAt: result.finishedAt,
          result: result.result,
          hasRecords: true,
        };
        return { ...prev, [key]: nextView };
      });
    },
    [],
  );

  /** 单任务拉取（in-flight 去重 + dirty 补偿轮；invoke 异常吞掉交由下一信号/心跳重试） */
  const runFetch = useCallback(
    (targetConversationId: string, delegateCallId: string, sinceSeq: number) => {
      if (targetConversationId !== conversationIdRef.current) return;
      const key = taskKey(targetConversationId, delegateCallId);
      const state = getQueryState(key, targetConversationId);
      if (state.inFlight) {
        state.dirty = true;
        return;
      }
      state.inFlight = true;
      window.electronAPI.executor
        .getTaskRecord({ conversationId: targetConversationId, delegateCallId, sinceSeq })
        .catch(() => undefined)
        .then((result) => {
          // 会话删除后，忽略已发出的查询，避免旧结果重新进入缓存。
          if (result && queryStatesRef.current.get(key) === state) {
            applyQueryResult(targetConversationId, delegateCallId, result);
          }
        })
        .finally(() => {
          state.inFlight = false;
          if (state.dirty) {
            state.dirty = false;
            const view = taskViewsRef.current[key];
            runFetch(targetConversationId, delegateCallId, view?.latestSeq ?? 0);
          }
        });
    },
    [applyQueryResult, getQueryState],
  );

  /** 信号驱动拉取（200ms 去抖；乱序守卫：严格小于本地 latestSeq 的迟到信号忽略） */
  const scheduleFetchBySignal = useCallback(
    (signal: ExecutorTaskRecordSignal) => {
      const { conversationId: signalConversationId, delegateCallId } = signal;
      const key = taskKey(signalConversationId, delegateCallId);
      let known = knownTasksByConversationRef.current.get(signalConversationId);
      if (!known) {
        known = new Set();
        knownTasksByConversationRef.current.set(signalConversationId, known);
      }
      known.add(delegateCallId);

      const local = taskViewsRef.current[key];
      if (local) {
        // 乱序守卫：迟到信号（latestSeq 严格更小且状态无新信息）忽略，不触发拉取
        const staleSignal =
          signal.latestSeq < local.latestSeq ||
          (signal.latestSeq === local.latestSeq &&
            signal.status === local.status &&
            local.status !== 'running');
        if (staleSignal) {
          return;
        }
        if (!local.hasRecords) {
          return; // 已归档任务不再拉取
        }
      }

      // 非当前活跃会话：登记但不拉取（切回会话时补齐进度）
      if (signalConversationId !== conversationIdRef.current) {
        return;
      }

      const state = getQueryState(key, signalConversationId);
      state.dirty = true;
      if (state.timer !== null) {
        return;
      }
      state.timer = window.setTimeout(() => {
        state.timer = null;
        if (!state.dirty) return;
        state.dirty = false;
        const view = taskViewsRef.current[key];
        runFetch(signalConversationId, delegateCallId, view?.latestSeq ?? 0);
      }, SIGNAL_DEBOUNCE_MS);
    },
    [getQueryState, runFetch],
  );

  const refreshTask = useCallback(
    (id: string, callId: string) => {
      const view = taskViewsRef.current[taskKey(id, callId)];
      if (view && (!view.hasRecords || view.status !== 'running')) return;
      runFetch(id, callId, view?.latestSeq ?? 0);
    },
    [runFetch],
  );

  /** 订阅：渲染信号 + chat:done / chat:aborted 双保险 + 心跳 + focus 对账 */
  useEffect(() => {
    const unsubSignal = window.electronAPI.executor.onRecordSignal((payload: unknown) => {
      const signal = payload as ExecutorTaskRecordSignal;
      if (!signal?.conversationId || !signal.delegateCallId) return;
      scheduleFetchBySignal(signal);
    });

    // chat:done → 该会话全部任务最后一次增量对账（仍 running → 兜底映射见 applyQueryResult 后处理）
    const unsubDone = window.electronAPI.on('chat:done', (payload: unknown) => {
      const data = payload as { conversationId?: string };
      if (!data?.conversationId) return;
      const views = taskViewsRef.current;
      for (const view of Object.values(views)) {
        if (view.conversationId !== data.conversationId || view.status !== 'running') continue;
        runFetch(data.conversationId, view.delegateCallId, view.latestSeq);
      }
    });

    // chat:aborted → 该会话 running 视图本地收敛 aborted（终态信号丢失兜底）
    const unsubAborted = window.electronAPI.on('chat:aborted', (payload: unknown) => {
      const data = payload as { conversationId?: string };
      if (!data?.conversationId) return;
      setTaskViews((prev) => {
        let changed = false;
        const next: Record<string, ExecutorTaskView> = {};
        for (const [delegateCallId, view] of Object.entries(prev)) {
          if (view.conversationId === data.conversationId && view.status === 'running') {
            changed = true;
            const abortedAt = view.finishedAt ?? new Date().toISOString();
            next[delegateCallId] = {
              ...view,
              status: 'aborted' as ExecutorTaskRecordStatus,
              finishedAt: abortedAt,
// 本地兜底收敛：loading 态助手回复条目同步终态化（终态信号万一丢失时前端
              //   双保险；下一次拉取对账时服务端 markTerminal 清扫结果为权威覆盖）
              entries: view.entries.map((entry) =>
                entry.kind === 'assistant-reply' && entry.state === 'loading'
                  ? { ...entry, state: 'aborted' as const, finishedAt: abortedAt }
                  : entry,
              ),
            };
          } else {
            next[delegateCallId] = view;
          }
        }
        return changed ? next : prev;
      });
    });

    // 5s 心跳：活跃会话存在 running 任务时逐任务增量对账（长时无信号/hung 兜底）
    // 递归 setTimeout（全工程禁用周期定时器 API）；卸载时置 stopped 并清定时器
    let heartbeatStopped = false;
    let heartbeatTimer: number | null = null;
    const runHeartbeat = () => {
      if (heartbeatStopped) return;
      const activeId = conversationIdRef.current;
      if (activeId) {
        const views = taskViewsRef.current;
        const hasRunning = Object.values(views).some(
          (view) => view.conversationId === activeId && view.status === 'running' && view.hasRecords,
        );
        if (hasRunning) {
          for (const view of Object.values(views)) {
            if (view.conversationId === activeId && view.status === 'running' && view.hasRecords) {
              runFetch(activeId, view.delegateCallId, view.latestSeq);
            }
          }
        }
      }
      if (!heartbeatStopped) {
        heartbeatTimer = window.setTimeout(runHeartbeat, HEARTBEAT_INTERVAL_MS);
      }
    };
    heartbeatTimer = window.setTimeout(runHeartbeat, HEARTBEAT_INTERVAL_MS);

    // 窗口 blur→focus 重对账：存在 running 任务时逐任务增量拉一次
    const handleFocus = () => {
      const activeId = conversationIdRef.current;
      if (!activeId) return;
      const views = taskViewsRef.current;
      for (const view of Object.values(views)) {
        if (
          view.conversationId === activeId &&
          view.status === 'running' &&
          view.hasRecords
        ) {
          runFetch(activeId, view.delegateCallId, view.latestSeq);
        }
      }
    };
    window.addEventListener('focus', handleFocus);

    return () => {
      unsubSignal();
      unsubDone();
      unsubAborted();
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        window.clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      window.removeEventListener('focus', handleFocus);
      for (const state of queryStatesRef.current.values()) {
        if (state.timer !== null) {
          window.clearTimeout(state.timer);
          state.timer = null;
        }
        state.dirty = false;
      }
    };
  }, [scheduleFetchBySignal, runFetch]);

  // 面板跟随对话，两个会话即使使用相同的调用 ID 也不能共用面板。
  useEffect(() => {
    setActiveDelegateCallId(null);
    if (!conversationId) return;
    knownTasksByConversationRef.current.get(conversationId)?.forEach(id => refreshTask(conversationId, id));
  }, [conversationId, refreshTask]);

  const openTask = useCallback((delegateCallId: string) => {
    const id = conversationIdRef.current;
    if (!id) return;
    setActiveDelegateCallId(delegateCallId);
    if (!taskViewsRef.current[taskKey(id, delegateCallId)]) refreshTask(id, delegateCallId);
  }, [refreshTask]);

  const closePanel = useCallback(() => {
    setActiveDelegateCallId(null);
  }, []);

  /** 任务级隔离停止：使用当前对话 ID → IPC 停止目标任务；
   *  静默容错（无乐观更新、无全局提示——渲染层状态收敛由 executor:record-signal 终态信号链路自动完成）。
 *  window.electronAPI 的全局类型声明（electron.d.ts）未声明任务级通道——
 *  局部类型收窄（同 ConfigDrawer/Sidebar 既有做法）。 */
  const stopTask = useCallback((delegateCallId: string) => {
    const targetConversationId = conversationIdRef.current;
    if (!targetConversationId) {
      return;
    }
    const executorStopApi = window.electronAPI.executor as unknown as Partial<{
      stopTask: (params: { conversationId: string; delegateCallId: string }) => Promise<{
        stopped: boolean;
        taskName: string;
      }>;
    }>;
    void Promise.resolve(
      executorStopApi.stopTask?.({ conversationId: targetConversationId, delegateCallId }),
    ).catch(() => {
      // 静默容错：停止失败不提示；任务终态以主进程记录为准
    });
  }, []);

/** 任务级交互消息：使用当前对话 ID → IPC 入队（同
   *  stopTask：electron.d.ts 未声明——局部类型收窄做法沿用） */
  const sendTaskMessage = useCallback(
    (delegateCallId: string, message: string): Promise<ExecutorTaskMessageSendResult> => {
      const targetConversationId = conversationIdRef.current;
      if (!targetConversationId) {
        return Promise.resolve({ accepted: false, reason: 'not-found' });
      }
      const executorSendApi = window.electronAPI.executor as unknown as Partial<{
        sendTaskMessage: (params: {
          conversationId: string;
          delegateCallId: string;
          message: string;
        }) => Promise<ExecutorTaskMessageSendResult>;
      }>;
      if (!executorSendApi.sendTaskMessage) {
        return Promise.resolve({ accepted: false, reason: 'unavailable' });
      }
      return Promise.resolve(
        executorSendApi.sendTaskMessage({
          conversationId: targetConversationId,
          delegateCallId,
          message,
        }),
      ).catch(() => ({ accepted: false, reason: 'ipc-error' }));
    },
    [],
  );

  const taskViews = useMemo(() => Object.fromEntries(
    Object.values(allViews).filter(view => view.conversationId === conversationId)
      .map(view => [view.delegateCallId, view]),
  ), [allViews, conversationId]);

  const activeTaskView = activeDelegateCallId
    ? taskViews[activeDelegateCallId] ?? null
    : null;

  const executorTaskMessages = useMemo<ChatMessage[]>(
    () => buildExecutorTaskMessages(taskViews, conversationId),
    [taskViews, conversationId],
  );

  return {
    forgetTasks,
    taskViews,
    openTask,
    closePanel,
    stopTask,
    sendTaskMessage,
    activeDelegateCallId,
    activeTaskView,
    executorTaskMessages,
  };
}
