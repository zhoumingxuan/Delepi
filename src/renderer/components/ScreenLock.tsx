import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { App, Button, Input, Modal, type InputRef } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import type { LockState } from '@shared/screen-lock';
import '../styles/screen-lock.css';

const LockContext = createContext<{ state: LockState; update: (state: LockState) => void } | null>(null);

export function ScreenLock({ children }: { children: ReactNode }) {
  const { message } = App.useApp();
  const [state, update] = useState<LockState>();
  const [failed, setFailed] = useState(false);
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    let active = true;
    let changed = false;
    const api = window.electronAPI?.screenLock;
    if (!api) { setFailed(true); return; }
    const dispose = api.onChange(result => {
      if ('error' in result) return void message.error(result.error);
      changed = true;
      update(result);
    });
    api.request({ action: 'status' }).then(result => {
      if (!active || changed) return;
      if ('error' in result) setFailed(true);
      else update(result);
    }, () => { if (active && !changed) setFailed(true); });
    return () => { active = false; dispose(); };
  }, [message]);
  useLayoutEffect(() => {
    if (state && !state.locked) setMounted(true);
  }, [state]);
  if (!state) return failed ? <div className="lock-failure" role="alert">
    无法读取锁屏状态，请检查程序目录权限
    <Button onClick={() => window.location.reload()}>重试</Button>
  </div> : null;
  return <LockContext.Provider value={{ state, update }}>
    {(mounted || !state.locked) && children}
    {state.locked && <UnlockScreen onUnlock={update} />}
  </LockContext.Provider>;
}

function UnlockScreen({ onUnlock }: { onUnlock: (state: LockState) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<InputRef>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    field.current?.focus();
    const shield = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
      if (event.key !== 'Enter' && event.key !== 'Tab') event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', shield, true);
    return () => { window.removeEventListener('keydown', shield, true); node.close(); };
  }, []);
  async function unlock() {
    if (!password || busy) return;
    setBusy(true);
    try {
      const result = await window.electronAPI.screenLock.request({ action: 'unlock', password });
      if ('error' in result) setError(result.error);
      else return onUnlock(result);
    } catch { setError('解锁失败，请检查 .lock 文件和目录权限'); }
    finally { setBusy(false); }
    field.current?.focus({ cursor: 'all' });
  }
  return <dialog className="screen-lock" aria-labelledby="lock-heading" ref={dialog}
    onCancel={e => e.preventDefault()} onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
    <form onSubmit={e => { e.preventDefault(); void unlock(); }}>
      <LockOutlined className="lock-symbol" />
      <h1 id="lock-heading">Delepi 已锁定</h1>
      <Input.Password ref={field} size="large" autoComplete="off" placeholder="输入锁屏口令" aria-label="锁屏口令"
        status={error ? 'error' : undefined} value={password} readOnly={busy}
        onChange={e => { setPassword(e.target.value); setError(''); }} />
      {error && <div className="lock-error" role="alert">{error}</div>}
      <Button type="primary" block size="large" htmlType="submit" loading={busy} disabled={!password}>解锁</Button>
    </form>
  </dialog>;
}

export function ScreenLockSettings() {
  const lock = useContext(LockContext);
  const { message } = App.useApp();
  const [mode, setMode] = useState<'set' | 'remove'>();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  function close() {
    setMode(undefined);
    setCurrent('');
    setNext('');
    setConfirm('');
    setError('');
  }
  useEffect(() => { if (lock?.state.locked) close(); }, [lock?.state.locked]);
  if (!lock) return null;
  const { state: { enabled }, update } = lock;
  const remove = mode === 'remove';
  const title = remove ? '移除锁屏口令' : enabled ? '修改锁屏口令' : '设置锁屏口令';
  async function save() {
    if (busy) return;
    if (enabled && !current) return setError('请输入原口令');
    if (!remove && !next.trim()) return setError('请输入新口令');
    if (!remove && next !== confirm) return setError('两次输入的口令不一致');
    setBusy(true);
    try {
      const result = await window.electronAPI.screenLock.request({ action: 'configure', current, next: remove ? null : next });
      if ('error' in result) return setError(result.error);
      update(result);
      close();
      message.success(remove ? '已移除锁屏口令' : '已保存锁屏口令');
    } catch { setError('口令保存失败，请重试'); }
    finally { setBusy(false); }
  }
  return <>
    <div className="screen-lock-settings">
      <div><strong>锁屏</strong><p>{enabled ? '按 Ctrl+L 锁屏，锁定后重启仍需解锁' : '设置口令后可按 Ctrl+L 锁屏'}</p></div>
      <Button size="small" onClick={() => setMode('set')}>{enabled ? '修改口令' : '设置口令'}</Button>
      {enabled && <Button size="small" type="text" onClick={() => setMode('remove')}>移除口令</Button>}
    </div>
    <Modal open={!!mode} centered width={380} title={title} onCancel={close} closable={!busy} maskClosable={!busy}
      cancelButtonProps={{ disabled: busy }} confirmLoading={busy} okButtonProps={{ danger: remove }}
      okText={remove ? '移除口令' : '保存'} cancelText="取消" onOk={() => void save()} destroyOnHidden>
      <div className="lock-fields" onChange={() => setError('')} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
      }}>
        {enabled && <Input.Password autoFocus aria-label="原口令" placeholder="原口令" autoComplete="off"
          value={current} onChange={e => setCurrent(e.target.value)} />}
        {!remove && <>
          <Input.Password autoFocus={!enabled} aria-label="新口令" placeholder="新口令" autoComplete="new-password"
            value={next} onChange={e => setNext(e.target.value)} />
          <Input.Password aria-label="确认新口令" placeholder="再次输入新口令" autoComplete="new-password"
            value={confirm} onChange={e => setConfirm(e.target.value)} />
        </>}
        {error && <div className="lock-error" role="alert">{error}</div>}
      </div>
    </Modal>
  </>;
}
