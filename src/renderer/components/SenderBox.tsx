import type {
  ReactElement,
  DragEvent as ReactDragEvent,
  ClipboardEvent as ReactClipboardEvent,
} from 'react';
import { memo, useState, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { Button, Dropdown, Input, Modal, Upload, type UploadProps } from 'antd';
import { PaperClipOutlined, CloseOutlined, FileOutlined, ArrowUpOutlined, FolderOpenOutlined,
  DownOutlined, CodeOutlined, CoffeeOutlined, FileWordOutlined, BarChartOutlined } from '@ant-design/icons';
import { targetKey, targetLabel } from '@shared/project-ssh';
import type { useExecutionTarget } from '../hooks/useExecutionTarget';
import { useFileViewer } from './FileViewer';
import { LocalPathInput } from './LocalPathInput';
import { PreviewImage } from './PreviewImage';

export interface PendingFile {
  localKey: string;
  file: File;
  previewUrl: string;
  isImage: boolean;
}

/**
 * 附件条可见的上传状态（附件条渲染 uploadStatus/uploadError）
 * UploadPendingFile（useFileUpload）扩展字段的子集；旧调用方不传时按无状态渲染，向后兼容。
 */
export interface PendingFileUploadState {
  uploadedFile?: { storageKey: string } | undefined;
  /** 上传状态：saving=落盘物理窗口/ready=已落盘就绪/error=失败即报（缺省=调用方未接入，按既有无状态渲染） */
  uploadStatus?: 'saving' | 'ready' | 'error';
  /** 上传失败的错误信息（uploadStatus='error' 时经 title 提示） */
  uploadError?: string;
}

export interface DraftActions {
  focus: () => void;
  append: (text: string) => void;
}

interface SenderBoxProps {
  ref?: React.Ref<DraftActions>;
  value?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
  onSend?: ((text: string) => void) | undefined;
  onCancel?: (() => void) | undefined;
  welcome: boolean;
  projectPath: string;
  directoryOpen: boolean;
  onToggleDirectory: () => void;
  execution: ReturnType<typeof useExecutionTarget>;
  showCancel?: boolean | undefined;
  runningTask: boolean;
  waiting?: boolean;
  /** ：提交被拦截时的反馈回调（组件内 300ms 节流，避免高频提示） */
  onBlocked?: ((reason: 'locked' | 'empty') => void) | undefined;
  canSend?: boolean | undefined;
  directoryProblem?: string;
  pendingFiles?: (PendingFile & PendingFileUploadState)[] | undefined;
  onAddFiles?: ((files: File[]) => void) | undefined;
  onRemoveFile?: ((localKey: string) => void) | undefined;
}

// ─── Drag / paste helpers ─────────────────────────────────────────
function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files.length > 0 || dataTransfer.types.includes('Files')) return true;
  return Array.from(dataTransfer.items ?? []).some((item) => item.kind === 'file');
}

function collectFilesFromDataTransfer(
  dataTransfer: DataTransfer | null,
): File[] {
  if (!dataTransfer) return [];
  const files = Array.from(dataTransfer.files ?? []);
  if (files.length > 0) return files;
  return Array.from(dataTransfer.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

export const SenderBox = memo(function SenderBox({
  value = '',
  onChange,
  onSend,
  onCancel,
  ref, welcome, projectPath, execution, directoryOpen, onToggleDirectory,
  showCancel = false,
  runningTask,
  waiting,
  onBlocked,
  canSend = false,
  directoryProblem,
  pendingFiles = [],
  onAddFiles,
  onRemoveFile,
}: SenderBoxProps): ReactElement {

  const view = useFileViewer();
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  // ：被拦截提示 300ms 节流——连按回车/连点按钮只反馈一次
  const lastBlockedNotifyAtRef = useRef(0);
  const notifyBlocked = useCallback(
    (reason: 'locked' | 'empty') => {
      const now = Date.now();
      if (now - lastBlockedNotifyAtRef.current < 300) return;
      lastBlockedNotifyAtRef.current = now;
      onBlocked?.(reason);
    },
    [onBlocked],
  );

  // ── Drag handlers ──────────────────────────────────────────────
  const handleDragEnter = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      if (showCancel) return;
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [showCancel],
  );

  const handleDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = showCancel ? 'none' : 'copy';
      if (showCancel) return;
      if (!dragActive) setDragActive(true);
    },
    [showCancel, dragActive],
  );

  const handleDragLeave = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDragActive(false);
      }
    },
    [],
  );

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      const files = collectFilesFromDataTransfer(event.dataTransfer);
      dragDepthRef.current = 0;
      setDragActive(false);
      if (!files.length) return;
      if (showCancel) return notifyBlocked('locked');
      onAddFiles?.(files);
    },
    [onAddFiles, showCancel, notifyBlocked],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLElement>) => {
      const files = collectFilesFromDataTransfer(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      if (showCancel) notifyBlocked('locked');
      else onAddFiles?.(files);
    },
    [onAddFiles, showCancel, notifyBlocked],
  );

  // ── Upload handler (+ button) ──────────────────────────────────
  const uploadProps: UploadProps = {
    multiple: true,
    showUploadList: false,
    accept: '*/*',
    beforeUpload: (file, fileList) => {
      const currentIndex = fileList.findIndex((item) => item.uid === file.uid);
      if (currentIndex > 0) {
        return Upload.LIST_IGNORE;
      }
      onAddFiles?.(fileList.map((item) => item as File));
      return Upload.LIST_IGNORE;
    },
  };

  // ── Submit ─────────────────────────────────────────────────────
  const handleSubmit = useCallback(() => {
    // 守卫（仅两条规则）：
    //   规则 1：运行中/发送中禁发（showCancel = 活跃会话 sending ∪ running，含主进程权威 isRunning）
    //   规则 2：空消息禁发（无文本且无附件）
    if (showCancel) {
      notifyBlocked('locked');
      return;
    }
    const text = value.trim();
    if (!text && pendingFiles.length === 0) {
      notifyBlocked('empty');
      return;
    }
    onSend?.(value);
  }, [onSend, showCancel, value, pendingFiles.length, notifyBlocked]);

  // ── Enter key ──────────────────────────────────────────────────
  const textRef = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
  const [path, setPath] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  useEffect(() => { setPath(null); setDragActive(false); dragDepthRef.current = 0; }, [execution.draftKey]);
  const insert = (text: string) => {
    onChange?.(value + (value && !value.endsWith('\n') ? '\n' : '') + text);
    setPath(null);
    requestAnimationFrame(() => textRef.current?.focus({ cursor: 'end' }));
  };
  useImperativeHandle(ref, () => ({
    append: insert,
    focus: () => textRef.current?.focus({ cursor: 'end', preventScroll: true }),
  }));
  const { target, local, remote, stale, select } = execution;
  const remoteLabel = remote && targetLabel(targetKey(remote));
  const ssh = target?.kind === 'ssh' ? target.ssh : undefined;
  const runningTarget = showCancel && execution.saved ? targetLabel(execution.saved) : undefined;
  const suggestions = suggestedDrafts(pendingFiles.map(f => f.file.name));
  const saving = pendingFiles.some(f => f.uploadStatus === 'saving');
  const sendable = !directoryProblem && canSend && (!!value.trim() || pendingFiles.some(f => f.uploadStatus === 'ready'));
  const cancelLabel = waiting ? '取消本轮' : runningTask ? '停止当前对话' : '停止回复';
  const hint = showCancel ? cancelLabel : saving ? '正在保存附件' :
    directoryProblem || (!target ? '请选择执行环境' : sendable ? '发送 (Enter)' : '输入内容或添加可用附件后发送');

  return (
    <div className={welcome ? 'start-workspace' : 'reply-workspace'}>
      <div className="compose-wrap">
        {welcome && <div className="start-heading"><BrandWave /><h1>今天想完成什么？</h1></div>}
        <div className="compose-box" data-dragging={dragActive}
          onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
          {!!pendingFiles.length && <div className="pending-files">
            {pendingFiles.map(f => <div key={f.localKey} className="file-chip" title={f.uploadError || f.file.name}>
              {f.isImage && f.previewUrl ? <PreviewImage src={f.previewUrl} alt={f.file.name} size={40} /> : <FileOutlined />}
              <div>{f.uploadedFile && f.uploadStatus === 'ready' && !f.isImage
                ? <button className="pending-preview" title={'预览 ' + f.file.name}
                    onClick={() => view({ target: f.uploadedFile!.storageKey, name: f.file.name, size: f.file.size, uploaded: true })}>
                    {f.file.name}
                  </button>
                : <span>{f.file.name}</span>}
                {f.uploadStatus === 'saving' && <small>正在保存</small>}
                {f.uploadStatus === 'error' && <small role="alert">保存失败</small>}
              </div>
              <Button type="text" size="small" aria-label={'移除 ' + f.file.name} icon={<CloseOutlined />}
                onClick={() => onRemoveFile?.(f.localKey)} />
            </div>)}
          </div>}
          <Input.TextArea ref={textRef} aria-label="任务内容" value={value} variant="borderless"
            onChange={event => onChange?.(event.target.value)} onPaste={handlePaste}
            placeholder={waiting ? '请先回答上方的问题' : showCancel ? '可先写下下一条消息…' : welcome ? '描述任务，或粘贴、拖入文件…' : '继续对话…'}
            autoSize={{ minRows: welcome ? 3 : 2, maxRows: 7 }}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat && (showCancel || sendable || saving)) handleSubmit();
            }} />
          <div className="compose-bar">
            <Upload {...uploadProps} disabled={showCancel}>
              <Button type="text" aria-label="添加文件" icon={<PaperClipOutlined />} disabled={showCancel}
                title={showCancel ? '执行结束后可添加附件' : target?.kind === 'ssh' ? '附件保存在本机，不自动上传到远端' : '添加文件，也可拖放或粘贴'}>添加文件</Button>
            </Upload>
            <Button type="text" aria-label="插入路径" icon={<FolderOpenOutlined />} onClick={() => setPath(projectPath)}>{ssh ? '本机路径' : '插入路径'}</Button>
            {!local && !remote && <span className="execution-target">请先设置项目目录</span>}
            {(remote || (local && stale)) && <Dropdown disabled={showCancel} trigger={['click']} menu={{
              selectable: true, selectedKeys: target ? [target.kind] : [],
              items: [...(local ? [{ key: 'local', label: '本地模式' }] : []), ...(remote ? [{ key: 'ssh',
                label: <span className="ssh-menu-label">{remoteLabel}</span> }] : [])],
              onClick: ({ key }) => { if (!showCancel && key === 'local' && local) select(local);
                else if (!showCancel && key === 'ssh' && remote) select(remote);
                requestAnimationFrame(() => textRef.current?.focus());
              },
            }}>
              <Button type="text" className="execution-target" aria-label="执行环境" disabled={showCancel}
                title={runningTarget ?? (stale ? '原目标已更改，请重新选择' : ssh ? remoteLabel : target ? '本地模式' : '选择执行环境')}>
                <span>{runningTarget ?? (ssh ? `远端模式 · ${ssh.username}@${ssh.host}` : target ? '本地模式' : stale ? '重选环境' : '选择环境')}</span><DownOutlined />
              </Button>
            </Dropdown>}
            {ssh ? <Button type="text" aria-pressed={directoryOpen} onClick={onToggleDirectory}>远端目录</Button>
              : !directoryProblem && target && projectPath && !value.split('\n').includes(projectPath) &&
                <Button className="insert-project" type="text" title={`插入本机目录 ${projectPath}`}
                  onClick={() => insert(projectPath)}>引用项目目录</Button>}
            <span className="compose-tip">{saving ? '正在保存附件' : 'Shift + Enter 换行'}</span>
            <Button className="send-action" shape="circle" type="primary" danger={runningTask}
              aria-label={showCancel ? cancelLabel : '发送'} title={hint}
              disabled={!showCancel && !sendable} onClick={showCancel ? onCancel : handleSubmit}
              icon={showCancel ? <span className="stop-square" /> : <ArrowUpOutlined />} />
          </div>
          {dragActive && <div className="drop-overlay">松开以添加文件</div>}
        </div>
        {welcome && (!suggestions || !value.trim()) && <section className="examples" aria-label="任务示例">
          {!suggestions && <div className="example-tabs">
            {examples.map(({ label, icon }, i) => <button key={label} aria-pressed={tab === i}
              onClick={() => setTab(i)}>{icon}{label}</button>)}
          </div>}
          <div className="example-list">{(suggestions ?? examples[tab]!.items).map(([label, prompt]) =>
            <button key={label} title={prompt} onClick={() => insert(prompt)}>{label}<ArrowUpOutlined /></button>)}</div>
        </section>}
      </div>
      <Modal title="插入本地路径" open={path !== null} okText="插入草稿" cancelText="取消" destroyOnHidden
        onCancel={() => setPath(null)} onOk={() => { if (path?.trim()) insert(path.trim()); }}
        okButtonProps={{ disabled: !path?.trim() }}>
        <LocalPathInput value={path ?? ''} onChange={setPath}
          onSubmit={() => { if (path?.trim()) insert(path.trim()); }} />
      </Modal>
    </div>
  );
});

const reviewContract = ['核对合同条款', '请按条款整理合同中的义务、金额、期限与例外，标明原文位置和待确认项，区分原文与推断。'] as const;
const examples = [
  { label: '日常办公', icon: <CoffeeOutlined />, items: [
    ['提炼要点', '请提炼材料中的主要结论、依据和待确认的问题。'],
    ['整理会议纪要', '请根据材料整理会议纪要，列出决定、待办、负责人和截止时间，缺失的信息标为待确认。'],
    ['拟定工作计划', '请按目标、优先级、负责人和时间安排拟定工作计划，标出需要补充的信息。'],
  ] },
  { label: '文档处理', icon: <FileWordOutlined />, items: [
    ['统一文档格式', '请统一 Word 文档的标题层级、段落间距和编号，保留原文并另存为新文件。'],
    ['比对文档版本', '请比对两份 Word 文档，按章节列出增删、含义变化及对应原文位置，标明需要人工确认的差异。'],
    ['校对并修订', '请校对 Word 文档中的错别字、术语和引用，保留原件并生成修订版与修改清单。'],
  ] },
  { label: '数据分析', icon: <BarChartOutlined />, items: [
    ['生成报表', '请根据附件整理报表，标明期间、单位和数据来源，汇总数可追溯到明细。'],
    ['核对表格数据', '请逐项核对表格中的金额、合计、重复项和缺失值，列出差异对应的工作表、单元格和计算口径。'],
    ['分析变化', '请对比各期数据，列出变化幅度最大的项目、计算依据和需要核实的原因。'],
  ] },
  { label: '编程开发', icon: <CodeOutlined />, items: [
    ['梳理项目结构', '请梳理项目结构、启动流程和主要模块的依赖关系，标明关键文件路径。'],
    ['定位构建报错', '请根据构建日志定位第一个导致失败的错误，给出最小修复方案和验证命令。'],
    ['审查代码变更', '请检查本次代码变更，按影响程度列出潜在回归和缺失的测试。'],
  ] },
] as const;

// 仅根据可见文件名排列可编辑的草稿，不读取文件或自动发出消息。
function suggestedDrafts(names: string[]): readonly (readonly [string, string])[] | undefined {
  if (!names.length) return;
  if (names.every(name => /\.(xlsx?|csv|tsv)$/i.test(name))) {
    return [
      examples[2].items[0],
      examples[2].items[1],
    ];
  }
  if (names.every(name => /\.(docx?|pdf)$/i.test(name))) {
    return [
      ['起草文书', '请依据附件起草文书，列出引用材料和待确认的信息，缺失的事实留空。'],
      names.length === 2 ? examples[1].items[1] : examples[1].items[2],
      reviewContract,
    ];
  }
  if (names.every(name => /\.(patch|diff)$/i.test(name))) return [examples[3].items[2]];
  if (names.every(name => /\.log$/i.test(name))) return [examples[3].items[1]];
}

const BrandWave = memo(function BrandWave() {
  return <svg className="brand-wave" viewBox="0 0 640 104" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="wave"><stop stopColor="#6191fc" stopOpacity="0" />
        <stop offset=".3" stopColor="#4e83f5" /><stop offset=".55" stopColor="#3478ff" />
        <stop offset=".72" stopColor="#0cbcae" /><stop offset="1" stopColor="#0cbcae" stopOpacity="0" /></linearGradient>
      <linearGradient id="pi" x1="0" y1="0" x2="1" y2="1"><stop stopColor="#306cdc" />
        <stop offset=".48" stopColor="#2371f8" /><stop offset="1" stopColor="#13cada" /></linearGradient>
    </defs>
    {Array.from({length: 22}, (_, i) => <path key={i} opacity=".25" stroke="url(#wave)" strokeWidth=".85"
      d={`M0 ${48+i} C114 ${108-i*3} 153 ${-58+i*7} 249 ${48+i} S415 ${92-i*4} 467 ${47-i} S556 ${110-i*3} 640 54`} />)}
    <path d="M292 39 Q296 29 309 29 H349 L345 40 H335 L331 63 Q330 72 342 66 L340 76 Q316 84 319 63 L323 40 H313 Q309 67 301 78 H287 Q298 62 301 40 Z"
      fill="url(#pi)" stroke="white" strokeWidth="6" paintOrder="stroke" strokeLinejoin="round" />
  </svg>;
});
