import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Flex, Form, Input, Select, Spin, Switch, Typography } from 'antd';
import { SmartEditIcon } from './SmartEditIcon';
import type { EditSettings } from '@shared/smart-edit';
import '../styles/smart-edit.css';

export function AssistantSettingsTab({ effortOptions }: { effortOptions: { value: string; label: React.ReactNode }[] }) {
  const { message } = App.useApp();
  const [saved, setSaved] = useState<EditSettings>();
  const [form, setForm] = useState<EditSettings>();
  const [key, setKey] = useState<string>();
  const [mcp, setMcp] = useState<string>();
  const [savedMcp, setSavedMcp] = useState<string>();
  const [tools, setTools] = useState<string[]>();
  const mcpPanel = useRef<HTMLDetailsElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void window.electronAPI.projectFiles.smartEdit({ action: 'settings' }).then(response => {
      if ('settings' in response) {
        setSaved(response.settings);
        setForm(response.settings);
      } else setError('无法读取智能编辑配置');
    }).catch(() => setError('无法读取智能编辑配置'));
  }, []);
  if (!form || !saved) return error ? <Alert type="error" title={error} /> : <Spin />;

  async function loadMcp(test = false) {
    setBusy(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.smartEdit(test
        ? { action: 'testMcp', mcpConfig: mcp ?? '' } : { action: 'mcpConfig' });
      if ('error' in result) setError(result.error);
      if ('mcpConfig' in result) { setMcp(result.mcpConfig); setSavedMcp(result.mcpConfig); }
      if ('mcpTools' in result) setTools(result.mcpTools);
    } catch { setError('无法读取 MCP 配置或工具'); }
    finally { setBusy(false); }
  }
  async function save(settings: EditSettings, apiKey?: string, mcpConfig?: string) {
    setBusy(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.smartEdit({ action: 'configure', settings, apiKey, mcpConfig });
      if ('error' in result) return setError(result.error);
      if ('settings' in result) {
        setSaved(result.settings);
        setForm(result.settings);
        setKey(undefined);
        if (mcpPanel.current) mcpPanel.current.open = false;
        setMcp(undefined);
        setSavedMcp(undefined);
        setTools(undefined);
        window.dispatchEvent(new Event('smart-edit-configured'));
        message.success(result.settings.enabled ? '智能编辑已启用，配置已保存' : '配置已保存，智能编辑已关闭');
      }
    } catch { setError('保存失败，请重试'); }
    finally { setBusy(false); }
  }
  const dirty = saved !== form || key !== undefined || mcp !== savedMcp;
  return <section aria-label="智能编辑配置" className="assistant-settings">
    <Flex align="center" justify="space-between">
      <Typography.Title level={5} style={{ margin: 0 }}><SmartEditIcon /> 智能编辑</Typography.Title>
      <Switch aria-label="启用智能编辑" checked={saved.enabled} loading={busy}
        onChange={enabled => enabled ? save({ ...form, enabled }, key, mcp) : save({ ...saved, enabled })} />
    </Flex>
    <Typography.Paragraph type="secondary" style={{ margin: '0.3em 0 .8em' }}>
      在编辑器中生成草稿，核对差异后应用。各项目共用下方的独立模型。
    </Typography.Paragraph>
    <Form layout="vertical" disabled={busy} onFinish={() => save(form, key, mcp)}>
      <div className="assistant-fields">
      <Form.Item label="接口地址" required htmlFor="edit-url">
        <Input id="edit-url" placeholder="https://example.com/v1" value={form.baseUrl}
          onChange={e => setForm({ ...form, baseUrl: e.target.value })} />
      </Form.Item>
      <Form.Item label="接口密钥" htmlFor="edit-key">
        <Flex gap={8}>
          <Input.Password id="edit-key" autoComplete="new-password" value={key ?? ''}
            placeholder={saved.hasKey && key === undefined ? '已保存，留空保留原密钥' : '无鉴权的本地接口可留空'}
            onChange={e => setKey(e.target.value || undefined)} />
          {saved.hasKey && <Button onClick={() => setKey(key === '' ? undefined : '')}>{key === '' ? '撤销清除' : '清除密钥'}</Button>}
        </Flex>
      </Form.Item>
      <Form.Item label="模型名称" required htmlFor="edit-model">
        <Input id="edit-model" placeholder="支持工具调用的模型 ID" value={form.model} onChange={e => setForm({ ...form, model: e.target.value })} />
      </Form.Item>
      <Form.Item label="思考强度" htmlFor="edit-effort">
        <Select id="edit-effort" value={form.thinkingLevel} options={effortOptions}
          onChange={thinkingLevel => setForm({ ...form, thinkingLevel })} />
      </Form.Item>
      <Flex gap="small" align="center">
        <Switch aria-label="多模态模型" checked={form.multimodal} onChange={multimodal => setForm({ ...form, multimodal })} />
        多模态模型
      </Flex>
      <Flex gap="small" align="center">
        <Switch aria-label="显示思考" checked={form.showThinking} onChange={showThinking => setForm({ ...form, showThinking })} />
        显示思考
        <Typography.Text type="secondary">有返回时可展开</Typography.Text>
      </Flex>
      </div>
      <Typography.Paragraph type="secondary" style={{ margin: '.4em 0 .8em' }}>
        默认允许模型按需查看编辑区截图，纯文本模型请关闭此项。编辑时会发送当前文件或选区的相关内容及活跃记忆。保存配置会结束进行中的编辑。
      </Typography.Paragraph>
      <details className="assistant-mcp" ref={mcpPanel} onToggle={e => {
        if (e.currentTarget.open && mcp === undefined) void loadMcp();
      }}>
        <summary>MCP 工具{saved.hasMcp ? ' · 已配置' : ' · 可选'}</summary>
        <Typography.Paragraph type="secondary">
          填入 mcpServers JSON，支持 stdio 和 Streamable HTTP。测试连接或开始编辑会启动服务，请仅配置可信来源。清空并保存可移除。
        </Typography.Paragraph>
        <Input.TextArea aria-label="MCP 配置" autoSize={{ minRows: 3, maxRows: 12 }} value={mcp ?? ''}
          disabled={busy || mcp === undefined} spellCheck={false}
          placeholder={'{"mcpServers":{"docs":{"url":"http://localhost:3000/mcp"},"local":{"command":"node","args":["server.js"]}}}'}
          onChange={e => { setMcp(e.target.value); setTools(undefined); }} />
        <Button size="small" disabled={!mcp?.trim() || busy} onClick={() => loadMcp(true)}>测试连接</Button>
        {tools && <div>{tools.length ? tools.join('、') : '未发现工具'}</div>}
      </details>
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} />}
      <Flex gap={8} justify="end">
        <Button type="primary" htmlType="submit" disabled={!dirty} loading={busy}>保存配置</Button>
        {!saved.enabled && <Button onClick={() => save({ ...form, enabled: true }, key, mcp)}>保存并启用</Button>}
      </Flex>
    </Form>
  </section>;
}
