import { useMemo, useRef, useState } from 'react';
import { App, Button, Flex, Input, Modal, Select, Tabs } from 'antd';
import { DeleteOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { dump } from 'js-yaml';
import { missingFile, readTool, type ToolFiles } from '@shared/role-tools';
import { exampleTool, importToolFiles } from '../lib/role-tool-files';

type Part = keyof ToolFiles;
const steps: [Part, string, string][] = [
  ['yaml', '用途', 'YAML'],
  ['json', '参数', 'JSON'],
  ['scripts', '脚本', 'Python'],
];

export function ToolPackageEditor({ role, initial, busy, onSave, onClose }: {
  role: string; initial: ToolFiles; busy: boolean; onSave: (files: ToolFiles) => Promise<void>; onClose: () => void;
}) {
  const { modal } = App.useApp();
  const [files, setFiles] = useState(initial);
  const [part, setPart] = useState<Part>(() => {
    if (!initial.yaml) return 'yaml';
    const tool = readTool(initial);
    return !tool.protocol ? 'json' : missingFile(tool) ? 'scripts' : 'yaml';
  });
  const [script, setScript] = useState(Object.keys(files.scripts)[0] ?? '');
  const [reading, setReading] = useState(false);
  const [notice, setNotice] = useState('');
  const [raw, setRaw] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const locked = busy || reading;
  const changed = files !== initial;
  const names = Object.keys(files.scripts);
  const empty = !files.yaml && !files.json && !names.length;
  const check = useMemo(() => {
    try {
      const tool = readTool(files);
      return { tool, missing: missingFile(tool) };
    } catch (error) { return { error: (error as Error).message }; }
  }, [files]);
  const entry = check.tool?.protocol?.script;
  const example = Object.entries(check.tool?.protocol?.parameters ?? {})
    .flatMap(([key, field]) => ['--' + key, ({ string: '"示例文字"', boolean: 'true', number: '1.5', integer: '1' })[field.type]]).join(' ');

  function change(next: ToolFiles) {
    setNotice('');
    setFiles(next);
  }
  function selectFiles(next: ToolFiles) {
    change(next);
    setScript(Object.keys(next.scripts)[0] ?? '');
    setPart(!next.yaml ? 'yaml' : !next.json ? 'json' : !Object.keys(next.scripts).length ? 'scripts' : 'yaml');
    try {
      const tool = readTool({ yaml: next.yaml, json: '', scripts: {} });
      setInfo({ name: tool.name, applicable_conditions: tool.conditions });
      setRaw(false);
    } catch { setRaw(!!next.yaml); }
  }
  function close() {
    if (locked) return;
    if (!changed) return onClose();
    modal.confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: onClose });
  }
  const header = useMemo(() => {
    if (!files.yaml) return { name: '', applicable_conditions: '' };
    try {
      const tool = readTool({ yaml: files.yaml, json: '', scripts: {} });
      return { name: tool.name, applicable_conditions: tool.conditions };
    } catch { return null; }
  }, [files.yaml]);
  const [info, setInfo] = useState(header ?? { name: '', applicable_conditions: '' });
  const fillingForm = part === 'yaml' && !raw && (!info.name.trim() || !info.applicable_conditions.trim());
  function editInfo(value: typeof info) {
    setInfo(value);
    change({ ...files, yaml: dump(value, { lineWidth: -1 }) });
  }
  function changeScript(name: string, text: string) {
    const scripts = { ...files.scripts };
    if (script !== name) delete scripts[script];
    change({ ...files, scripts: { ...scripts, [name]: text } });
    setScript(name);
  }
  return <Modal open centered width={710} title={(initial.yaml ? '编辑工具' : '添加工具') + ' · ' + role}
    maskClosable={false} onCancel={close} closable={!locked} footer={<Flex align="center" gap={8} wrap>
      <span className="role-footnote">脚本在本机运行，请确认来源可信</span>
      <Button disabled={locked} onClick={close}>取消</Button>
      <Button type="primary" loading={busy} disabled={!changed || locked || !check.tool} onClick={() => onSave(files)}>
        {check.missing ? '保存草稿' : '保存工具'}
      </Button>
    </Flex>}>
    <div className="tool-editor">
      <Flex align="center" wrap gap={10}>
        <input ref={input} type="file" hidden multiple accept=".yaml,.yml,.json,.py,.zip" onChange={async e => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (!list.length) return;
          setReading(true);
          try { selectFiles(await importToolFiles(list, files)); }
          catch (error) { setNotice((error as Error).message); }
          finally { setReading(false); }
        }} />
        <Button icon={<UploadOutlined />} onClick={() => input.current?.click()} disabled={locked}>导入文件</Button>
        <span>可多选 YAML、JSON、.py 或一个 ZIP</span>
        {empty && <Button size="small" type="link" onClick={() => selectFiles(exampleTool)}>使用示例</Button>}
      </Flex>
      <Tabs activeKey={part} onChange={key => setPart(key as Part)}
        items={steps.map(([key, title, ext]) => ({ key, label: <>{title} <small>{ext}</small></> }))} />
      <fieldset disabled={locked}>
        {part === 'yaml' && <>
          <Flex align="center" justify="space-between">
            <span>执行者根据名称和适用条件选择工具。</span>
            <Button type="link" size="small" disabled={raw && !header} onClick={() => {
              if (raw && header) setInfo(header);
              setRaw(!raw);
            }}>{raw ? '填写表单' : '编辑 YAML'}</Button>
          </Flex>
          {raw ? <Input.TextArea className="tool-source" aria-label="用途 YAML" spellCheck={false} value={files.yaml}
            placeholder={exampleTool.yaml} onChange={e => change({ ...files, yaml: e.target.value })} /> : <>
            <label>接口名称<Input placeholder="例如 word_count" maxLength={64} value={info.name}
              onChange={e => editInfo({ ...info, name: e.target.value })} /></label>
            <label>适用条件<Input.TextArea placeholder="例如 统计一段文字的字符数" rows={3} maxLength={500}
              value={info.applicable_conditions} onChange={e => editInfo({ ...info, applicable_conditions: e.target.value })} /></label>
          </>}
        </>}
        {part === 'json' && <>
          <span>script 填入口脚本名，parameters 定义传给脚本的参数。</span>
          <Input.TextArea className="tool-source" aria-label="参数 JSON" spellCheck={false} value={files.json}
            placeholder={exampleTool.json} onChange={e => change({ ...files, json: e.target.value })} />
        </>}
        {part === 'scripts' && <>
          <Flex gap={8} align="center" wrap>
            {names.length > 1 && <Select aria-label="切换脚本" style={{ maxWidth: 180 }} value={script}
              options={names.map(name => ({ value: name, label: name }))} onChange={setScript} />}
            <Input aria-label="脚本文件名" style={{ flex: '1 1 130px' }} placeholder={entry || 'count.py'} value={script}
              onChange={e => {
                const name = e.target.value;
                if (name !== script && Object.hasOwn(files.scripts, name)) return setNotice('已有同名脚本');
                changeScript(name, files.scripts[script] ?? '');
              }} />
            <Button type="text" icon={<PlusOutlined />} aria-label="添加脚本" disabled={!script || names.includes('')}
              onClick={() => { change({ ...files, scripts: { ...files.scripts, '': '' } }); setScript(''); }} />
            <Button type="text" aria-label="移除脚本" icon={<DeleteOutlined />} disabled={!names.length}
              onClick={() => {
                const scripts = { ...files.scripts };
                delete scripts[script];
                change({ ...files, scripts });
                setScript(Object.keys(scripts)[0] ?? '');
              }} />
          </Flex>
          <Input.TextArea className="tool-source" aria-label="Python 脚本" spellCheck={false}
            value={files.scripts[script] ?? ''} placeholder={exampleTool.scripts['count.py']}
            onChange={e => changeScript(script || entry || 'main.py', e.target.value)} />
        </>}
      </fieldset>
      {notice || (changed && !empty && !fillingForm && check.error) ? <div className="tool-error" role="alert">{notice || check.error}</div> :
        check.tool && <div className="tool-example">{check.missing ?
          <Button type="link" size="small" onClick={() => setPart(entry ? 'scripts' : 'json')}>
            {check.missing}，去补齐
          </Button> : <>工具名称 <code>{check.tool.name}</code>　调用参数 <code>{example || '无需填写'}</code></>}</div>}
    </div>
  </Modal>;
}
