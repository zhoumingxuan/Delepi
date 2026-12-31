import { useContext, useEffect, useRef, useState } from 'react';
import { App, Button, Input, Segmented, type InputRef } from 'antd';
import { CloseOutlined, FilterOutlined, RightOutlined, SearchOutlined, StopOutlined, SwapOutlined } from '@ant-design/icons';
import Engine from '../lib/project-search.worker?worker&inline';
import { location, replaceFile, replacement, type ReadRequest, type ResultFile,
  type Root, type SearchOptions, type SearchUpdate } from '../lib/project-search';
import { EditingFiles } from '../lib/editing-files';
import { fileKind } from '../lib/workspace-files';
import { useFileViewer } from './FileViewer';
import '../styles/project-search.css';

export type SearchRequest = { projectId: string; folder?: string; mode: 'find' | 'replace' | 'names' };
const initial: SearchOptions = {
  query: '', names: false, exactCase: false, word: false, regex: false, include: '', exclude: '',
};
const empty: SearchUpdate = { files: [], scanned: 0, skipped: 0, failed: 0, limited: false, done: true };

export function ProjectSearch({ projectId, projectName, target, request, close, offline }: {
  projectId: string; projectName: string; target: Root; request: SearchRequest; close: () => void; offline: boolean;
}) {
  const [options, setOptions] = useState(initial);
  const [text, setText] = useState('');
  const [expanded, expand] = useState(false);
  const [filters, showFilters] = useState(false);
  const [result, update] = useState<SearchUpdate>(empty);
  const [writing, setWriting] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [visible, show] = useState(40);
  const [selected, select] = useState('');
  const worker = useRef<Worker | null>(null);
  const remoteId = useRef<string | undefined>(undefined);
  const field = useRef<InputRef>(null);
  const alive = useRef(false);
  const editing = useContext(EditingFiles);
  const open = useFileViewer();
  const { modal, message } = App.useApp();
  const local = typeof target === 'string';
  const root = local ? target : target.directory || '~';
  const scope = request.folder ? root.replace(/[\\/]$/, '') + '/' + request.folder : root;
  const busy = !result.done;
  const replace = expanded && !options.names;
  const total = options.names ? result.files.length : result.files.reduce((n, f) => n + f.hits.length, 0);
  const limited = result.limited || !!result.error;

  function stop() {
    worker.current?.terminate();
    worker.current = null;
    if (remoteId.current) {
      void window.electronAPI.projectFiles.searchRead(remoteId.current).catch(() => {});
      remoteId.current = undefined;
    }
  }
  function change(patch: Partial<SearchOptions>) {
    stop();
    setOptions(prev => ({ ...prev, ...patch }));
    update(empty);
    select('');
    setFeedback('');
  }
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; stop(); };
  }, []);
  useEffect(() => {
    if ((request.mode === 'names') !== options.names) change({ names: request.mode === 'names' });
    expand(request.mode === 'replace');
    field.current?.focus({ cursor: 'all' });
  }, [request]);
  useEffect(() => { if (offline) change({}); }, [offline]);

  function search() {
    if (!options.query || writing || offline) return;
    stop();
    select('');
    setFeedback('');
    show(40);
    update({ ...empty, done: false });
    const engine = new Engine();
    worker.current = engine;
    if (!local) remoteId.current = crypto.randomUUID();
    engine.onerror = () => {
      if (engine !== worker.current) return;
      stop();
      update({ ...empty, error: '查找失败，请重试' });
    };
    engine.onmessage = async ({ data }: MessageEvent<ReadRequest | SearchUpdate>) => {
      if (engine !== worker.current) return;
      if ('id' in data) {
        const path = location(target, data.relative);
        const api = window.electronAPI.projectFiles;
        const { directory, page, encoding } = data;
        const reply = await (path.kind === 'ssh'
          ? api.searchRead(remoteId.current!, { file: path, directory, page, encoding })
          : directory ? api.list(path) : api.readText(path, page, encoding)).catch(() => ({ error: '读取失败' }));
        if (engine !== worker.current) return;
        if (!reply || 'stopped' in reply) {
          stop();
          update(prev => ({ ...prev, done: true, error: '连接已断开，结果不完整，请重新查找' }));
          return;
        }
        engine.postMessage({ id: data.id, data: reply });
      } else {
        if (data.done) stop();
        update(prev => data.error ? { ...empty, error: data.error } : { ...data, files: [...prev.files, ...data.files] });
      }
    };
    engine.postMessage({ ...options, folder: request.folder, parallel: local ? 4 : 2 });
  }

  function visit(file: ResultFile, index?: number) {
    const { relative } = file;
    const path = location(target, relative);
    const name = relative.split('/').at(-1)!;
    const kind = fileKind(name);
    const hit = index === undefined ? undefined : file.hits[index];
    select(index === undefined ? relative : relative + ':' + index);
    open({
      name, target: path.kind === 'local' ? path.path : root.replace(/\/$/, '') + '/' + relative,
      remote: path.kind === 'ssh' ? path : undefined, versionSource: { target, relative }, projectName,
      project: local ? { kind: 'local', projectId, projectDirectory: target } : { kind: 'ssh', projectId, ssh: target },
      edit: !!hit || kind === 'code' || kind === 'other',
      jump: hit && { from: hit.from, to: hit.end ?? hit.from + hit.value.length, version: file.version,
        page: hit.page, encoding: hit.encoding },
    });
  }

  function confirm(files: ResultFile[]) {
    if (writing || busy || offline || !files.length) return;
    const count = files.reduce((n, f) => n + f.hits.length, 0);
    modal.confirm({
      title: (text ? '替换' : '删除') + ' ' + files.length + ' 个文件中的 ' + count + ' 处匹配？',
      content: <div className="project-replace-confirm">
        <p>{local ? '本机' : target.username + '@' + target.host} · {scope}</p>
        <p>将直接写入文件。跳过未保存、只读和版本已变化的文件。</p>
        <div>{files.map(f => <div key={f.relative}>{f.relative} · {f.hits.length} 处</div>)}</div>
        <p><del>{options.query}</del> → <ins>{text || '删除匹配文本'}</ins></p>
      </div>,
      okText: text ? '确认替换' : '确认删除', okButtonProps: { danger: true }, cancelText: '取消', autoFocusButton: 'cancel',
      onOk: async () => {
        if (!alive.current) return;
        setWriting(true);
        stop();
        let saved = 0;
        const failures: string[] = [];
        for (const f of files) {
          if (!alive.current) { failures.push('已离开项目，余下文件未处理'); break; }
          const error = f.readOnly || await replaceFile(target, f, text,
            () => !alive.current || editing.dirty(target, f.relative)).catch(() => '保存失败');
          if (error) failures.push(f.relative + ' · ' + error);
          else saved++;
        }
        const summary = '已写入 ' + saved + ' 个文件' + (failures.length ? '，未写入 ' + (files.length - saved) + ' 个' : '');
        if (failures.length) modal.warning({ title: summary,
          content: <div style={{ maxHeight: '40vh', overflow: 'auto' }}>{failures.map(v => <div key={v}>{v}</div>)}</div> });
        else void message.success(summary);
        if (alive.current) {
          setWriting(false);
          update(empty);
          setFeedback(summary + '。按 Enter 重新查找');
          field.current?.focus();
        }
      },
    });
  }
  const toggles = [['exactCase', '区分大小写', 'Aa'], ['word', '全字匹配', 'ab'], ['regex', '正则表达式', '.*']] as const;
  const disabled = offline || busy || writing;
  return <section className="project-search" aria-label="项目查找" onKeyDown={e => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || writing) return;
    e.stopPropagation();
    if (busy) { stop(); update(prev => ({ ...prev, done: true, error: '已停止，结果不完整' })); }
    else close();
  }}>
    <div className="ps-root" title={scope}><bdi>{scope}</bdi></div>
    <div className="ps-tools">
      <Segmented size="small" disabled={writing} options={['内容', '文件名']} value={options.names ? '文件名' : '内容'}
        onChange={v => change({ names: v === '文件名' })} />
      <Button size="small" type="text" icon={<FilterOutlined />} title="包含与排除路径" aria-label="筛选文件"
        aria-pressed={filters} onClick={() => showFilters(!filters)} />
      <Button type="text" size="small" title="返回项目文件 (Esc)" aria-label="关闭项目查找" disabled={writing}
        icon={<CloseOutlined />} onClick={close} />
    </div>
    <div className="ps-field">
      {!options.names && <Button size="small" type="text" icon={<RightOutlined rotate={replace ? 90 : 0} />}
        aria-expanded={replace} title={replace ? '收起替换' : '展开替换'} aria-label="项目替换" onClick={() => expand(!expanded)} />}
      <Input ref={field} aria-label="项目关键词" placeholder={options.names ? '文件名或相对路径' : '查找文件内容'} spellCheck={false}
        disabled={writing} value={options.query} onChange={e => change({ query: e.target.value })}
        onPressEnter={e => { if (!e.nativeEvent.isComposing) search(); }} allowClear />
      <Button size="small" type="text" title={busy ? '停止查找' : '查找 (Enter)'} aria-label={busy ? '停止查找' : '开始查找'}
        disabled={!options.query || writing || offline} icon={busy ? <StopOutlined /> : <SearchOutlined />}
        onClick={() => {
          if (!busy) return search();
          stop();
          update(prev => ({ ...prev, done: true, error: '已停止，结果不完整' }));
        }} />
    </div>
    {replace && <div className="ps-field">
      <Input aria-label="项目替换文本" value={text} placeholder="替换为，留空即删除" disabled={writing}
        onChange={e => setText(e.target.value)} />
      <Button type="text" size="small" icon={<SwapOutlined />} title="替换全部结果" aria-label="替换全部结果"
        disabled={!total || disabled || limited || !result.files.some(f => !f.readOnly)} onClick={() => confirm(result.files.filter(f => !f.readOnly))} />
    </div>}
    <div className="ps-tools ps-options">
      {toggles.map(([key, label, icon]) => <Button key={key} size="small" type="text" disabled={writing}
        title={label} aria-label={label} aria-pressed={options[key]} onClick={() => change({ [key]: !options[key] })}>{icon}</Button>)}
      <button className="ps-scope" title={root} onClick={() => showFilters(!filters)}>
        {options.include || (options.exclude ? '已排除部分路径' : '全部路径')}</button>
    </div>
    {filters && <div className="ps-filters">
      <Input size="small" placeholder="包含路径，如 *.md, src/**" aria-label="包含路径" value={options.include}
        onChange={e => change({ include: e.target.value })} onPressEnter={search} />
      <Input size="small" placeholder="排除路径，逗号分隔" aria-label="排除路径" value={options.exclude}
        onChange={e => change({ exclude: e.target.value })} onPressEnter={search} />
    </div>}
    <div className="ps-status" role="status">
      {offline ? '目录不可用' : writing ? '正在写入…' : feedback || (busy ? '正在查找 · 已扫描 ' + result.scanned + ' 个文件' :
        result === empty ? '输入关键词，按 Enter 查找' : result.error || (!total ? '未找到匹配' :
          result.files.length + ' 个文件' + (options.names ? '' : (result.limited ? ' · 已显示 ' : ' · ') + total + ' 处匹配')))}
      {result.limited && <div>仅展示部分匹配，请缩小范围后再全部替换</div>}
      {!!result.skipped && <small>已跳过 {result.skipped} 个非文本或编码不支持的文件</small>}
      {result.files.some(f => f.readOnly) && <small>只读文件仅供查找，不参与替换</small>}
      {!!result.failed && <div>{result.failed} 项读取失败</div>}
    </div>
    <div className="ps-results" aria-busy={busy}>
      {result.files.slice(0, visible).map((file, i) => {
        const { relative, hits } = file;
        if (options.names) return <button className="ps-name" key={relative} title={relative}
          aria-current={selected === relative} onClick={() => visit(file)}>{relative}</button>;
        return <details key={relative} open={i < 8}>
          <summary title={relative}><span>{relative.split('/').at(-1)}</span>
            {relative.includes('/') && <em>{relative.slice(0, relative.lastIndexOf('/'))}</em>}
            {file.readOnly && <small title={file.readOnly}>只读</small>}<small>{hits.length}</small>
            {replace && <Button size="small" type="text" icon={<SwapOutlined />} title={file.readOnly || '替换此文件中的匹配'}
              aria-label={'替换文件 ' + relative} disabled={disabled || limited || !!file.readOnly}
              onClick={e => { e.preventDefault(); confirm([file]); }} />}</summary>
          <ResultRows file={file} text={replace && !file.readOnly && !limited ? text : undefined} selected={selected} visit={index => visit(file, index)}
            confirm={index => confirm([{ ...file, hits: [hits[index]] }])} disabled={disabled || !!result.error} />
        </details>;
      })}
      {visible < result.files.length && <Button type="link" size="small" onClick={() => show(visible + 40)}>显示更多文件</Button>}
    </div>
  </section>;
}

function ResultRows({ file, text, selected, visit, confirm, disabled }: {
  file: ResultFile; text?: string; selected: string; visit: (index: number) => void; confirm: (index: number) => void; disabled: boolean;
}) {
  const [limit, more] = useState(20);
  return <>
    {file.hits.slice(0, limit).map((hit, index) => <div className="ps-hit" key={hit.page + ':' + hit.from} data-current={selected === file.relative + ':' + index}>
      <button title={hit.before + hit.value.slice(0, 300) + hit.after} onClick={() => visit(index)}>
        <small>{hit.line}</small><span><bdi>{hit.before}</bdi><mark>{hit.value.slice(0, 200)}</mark>
          {text !== undefined && <ins>{replacement(hit, text).slice(0, 200) || '删除'}</ins>}{hit.after}</span>
      </button>
      {text !== undefined && <Button type="text" size="small" icon={<SwapOutlined />} title={file.readOnly || '仅替换此处'}
        aria-label={'替换第 ' + hit.line + ' 行此处'} disabled={disabled || !!file.readOnly} onClick={() => confirm(index)} />}
    </div>)}
    {limit < file.hits.length && <Button type="link" size="small" onClick={() => more(limit + 40)}>显示更多匹配</Button>}
  </>;
}
