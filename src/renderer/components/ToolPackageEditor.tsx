import { useMemo, useRef, useState } from 'react';
import { App, Button, Flex, Input, Modal, Select, Tabs } from 'antd';
import { DeleteOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { dump } from 'js-yaml';
import { missingFile, readTools, type RoleTool, type ToolFiles } from '@shared/role-tools';
import { exampleTool, exampleMultiTool, importToolFiles } from '../lib/role-tool-files';

type Part = keyof ToolFiles;
const steps: [Part, string, string][] = [
  ['yaml', '用途', 'YAML'],
  ['json', '参数', 'JSON'],
  ['scripts', '脚本', 'Python'],
];

function readHeader(yaml: string) {
  if (!yaml) return [{ name: '', applicable_conditions: '' }];
  try {
    return readTools({ yaml, json: '', scripts: {} })
      .map(tool => ({ name: tool.name, applicable_conditions: tool.conditions }));
  } catch { return null; }
}

function exampleArgs(tool: RoleTool) {
  return Object.entries(tool.protocol?.parameters ?? {})
    .flatMap(([key, field]) => ['--' + key, ({ string: '"示例文字"', boolean: 'true', number: '1.5', integer: '1' })[field.type]]).join(' ');
}

export function ToolPackageEditor({ role, initial, busy, onSave, onClose }: {
  role: string; initial: ToolFiles; busy: boolean; onSave: (files: ToolFiles) => Promise<void>; onClose: () => void;
}) {
  const { modal } = App.useApp();
  const [files, setFiles] = useState(initial);
  const [part, setPart] = useState<Part>(() => {
    if (!initial.yaml) return 'yaml';
    const missing = readTools(initial).find(missingFile);
    return missing ? (missing.protocol ? 'scripts' : 'json') : 'yaml';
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
      const tools = readTools(files);
      return { tools, draft: tools.every(missingFile) };
    } catch (error) { return { error: (error as Error).message }; }
  }, [files]);
  const entry = check.tools?.find(missingFile)?.protocol?.script ?? check.tools?.[0]?.protocol?.script;

  function change(next: ToolFiles) {
    setNotice('');
    setFiles(next);
  }
  function selectFiles(next: ToolFiles) {
    change(next);
    setScript(Object.keys(next.scripts)[0] ?? '');
    setPart(!next.yaml ? 'yaml' : !next.json ? 'json' : !Object.keys(next.scripts).length ? 'scripts' : 'yaml');
    const items = readHeader(next.yaml);
    if (items) setInfo(items);
    setRaw(!items);
  }
  function close() {
    if (locked) return;
    if (!changed) return onClose();
    modal.confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: onClose });
  }
  const header = useMemo(() => readHeader(files.yaml), [files.yaml]);
  const [info, setInfo] = useState(header ?? []);
  const fillingForm = part === 'yaml' && !raw && info.some(item => !item.name.trim() || !item.applicable_conditions.trim());
  function editInfo(items: typeof info, changedIndex?: number) {
    let json = files.json;
    if (json.trim() && (changedIndex !== undefined || items.length > info.length)) {
      try {
        const protocols = JSON.parse(json);
        if (info.length === 1 && items.length > 1 && typeof protocols.script === 'string') {
          json = JSON.stringify({ [info[0].name]: protocols }, null, 2);
        } else if (changedIndex !== undefined && protocols && typeof protocols === 'object' && typeof protocols.script !== 'string') {
          const oldName = info[changedIndex].name;
          const next = items.length === info.length ? items[changedIndex] : undefined;
          if (Object.hasOwn(protocols, oldName) && (!next || !Object.hasOwn(protocols, next.name))) {
            const entries = Object.entries(protocols).flatMap(([name, value]) =>
              name !== oldName ? [[name, value]] : next ? [[next.name, value]] : []);
            json = JSON.stringify(Object.fromEntries(entries), null, 2);
          }
        }
      } catch { /* JSON 尚未填完，保留原文。 */ }
    }
    setInfo(items);
    change({ ...files, json, yaml: dump(items.length === 1 ? items[0] : items, { lineWidth: -1 }) });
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
      <Button type="primary" loading={busy} disabled={!changed || locked || !check.tools} onClick={() => onSave(files)}>
        {check.draft ? '保存草稿' : '保存工具'}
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
        {empty && <>
          <Button size="small" type="link" onClick={() => selectFiles(exampleTool)}>使用示例</Button>
          <Button size="small" type="link" onClick={() => selectFiles(exampleMultiTool)}>多接口示例</Button>
        </>}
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
            {info.map((item, index) => <div key={index} className="tool-interface">
              <Flex gap={8} align="end">
                <label style={{ flex: 1 }}>接口名称<Input placeholder="例如 word_count" maxLength={64} value={item.name}
                  onChange={e => editInfo(info.map(row => row === item ? { ...item, name: e.target.value } : row), index)} /></label>
                {info.length > 1 && <Button type="text" icon={<DeleteOutlined />} aria-label={'移除接口 ' + item.name}
                  onClick={() => editInfo(info.filter(row => row !== item), index)} />}
              </Flex>
              <label>适用条件<Input.TextArea placeholder="例如 统计一段文字的字符数" rows={info.length > 1 ? 2 : 3} maxLength={500}
                value={item.applicable_conditions} onChange={e => editInfo(info.map(row => row === item ?
                  { ...item, applicable_conditions: e.target.value } : row))} /></label>
            </div>)}
            <Button size="small" type="link" style={{ justifySelf: 'start' }} icon={<PlusOutlined />}
              disabled={fillingForm || !check.tools}
              onClick={() => editInfo([...info, { name: '', applicable_conditions: '' }])}>添加接口</Button>
          </>}
        </>}
        {part === 'json' && <>
          <span>{header && header.length > 1 && '按接口名称分别填写协议。'}script 填入口脚本名，parameters 定义调用参数。</span>
          <Input.TextArea className="tool-source" aria-label="参数 JSON" spellCheck={false} value={files.json}
            placeholder={header && header.length > 1 ? exampleMultiTool.json : exampleTool.json} onChange={e => change({ ...files, json: e.target.value })} />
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
        check.tools && <div className="tool-example">{check.tools.map(tool => {
          const missing = missingFile(tool);
          return <div key={tool.name}>工具名称 <code>{tool.name}</code>　{missing ?
            <Button type="link" size="small" onClick={() => {
              if (tool.protocol) setScript(tool.protocol.script);
              setPart(tool.protocol ? 'scripts' : 'json');
            }}>
              {missing}，去补齐
            </Button> : <>调用参数 <code>{exampleArgs(tool) || '无需填写'}</code></>}</div>;
        })}</div>}
    </div>
  </Modal>;
}
