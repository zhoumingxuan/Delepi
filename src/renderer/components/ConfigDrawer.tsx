/**
 * ConfigDrawer 配置抽屉组件
 * 配置项：API/模型/视觉识别 + Python 环境（双 Tab 布局）
 * 客户端单主题：antd v6 ConfigProvider 默认值
 */

import {
  type ComponentProps,
  type ReactElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  AutoComplete,
  Button,
  Divider,
  Drawer,
  Flex,
  Form,
  Input,
  type InputRef,
  Modal,
  Popconfirm,
  Select,
  Switch,
  Tag,
  Tabs,
  Tooltip,
  Typography,
  App as AntApp,
  theme as antdTheme,
} from 'antd';
import {
  ApiOutlined,
  DeleteOutlined,
  ProfileOutlined,
  RobotOutlined,
  ThunderboltOutlined,
  EyeOutlined,
  DownloadOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { AppSettings, ModelProfile, CustomSkillTag } from '@shared/types/config';
import { EMPTY_MODEL_SLOT_VALUES, MODEL_PROTOCOL_VALUES, MODEL_SLOT_CONFIG_KEYS, PROTOCOL_CONFIG_KEYS } from '@shared/constants';
import { PythonEnvTab } from './PythonEnvTab';
import { TeamManagementTab } from './TeamManagementTab';
import { MemoryManagementTab } from './MemoryManagementTab';
import { OtherSettingsTab } from './OtherSettingsTab';

/** 会话级方案绑定只读视图（config:profiles-list 带 conversationId 时返回） */
interface ConversationProfileView {
  conversationId: string;
  boundProfileId: string;
  boundProfileName: string;
  boundProfileValid: boolean;
  activeProfileId: string;
  activeProfileName: string;
}

/** 配置方案列表/切换结果（主进程 config:profiles-* 通道返回） */
interface ProfileListResult {
  profiles: ModelProfile[];
  activeProfileId: string;
  /**
   * 该会话已落库的方案绑定 id（主进程直读 conversations.model_profile_id 的原值，'' = 尚未选择方案）。
   * 这是「本对话用哪个方案」的权威字段（与运行期解析同源），界面判定只认它。
   */
  conversationBoundProfileId: string;
  /** 该会话绑定视图（展示用副本，禁止用于判定绑定态） */
  conversationProfile?: ConversationProfileView | null;
}

/** 方案切换结果 */
interface ProfileSwitchResult {
  activeProfileId: string;
  profileName: string;
  /** 切换时带了 conversationId 才有值（该会话被绑定到新方案） */
  conversationProfileId?: string;
  /** 带 conversationId 分支返回的新方案合成配置（全局设置+新方案 15 键覆盖），会话分支回填表单用 */
  resolvedSettings?: Partial<AppSettings>;
}

/** 方案导出结果：成功含落盘完整路径；canceled=true 为用户取消（渲染层静默不反馈） */
type ProfileExportResult =
  | { ok: true; filePath: string }
  | { ok: false; canceled?: boolean; error?: string };

/** 方案导入结果：失败附 code（READ_ERROR/INVALID_JSON/NOT_A_PROFILE）供文案一一映射 */
type ProfileImportResult =
  | {
      ok: true;
      profile: ModelProfile;
      profiles: ModelProfile[];
      activeProfileId: string;
      importedCount: number;
      skippedCount: number;
      renamed: boolean;
    }
  | { ok: false; code: 'READ_ERROR' | 'INVALID_JSON' | 'NOT_A_PROFILE'; error?: string };

/**
 * 方案操作 API 局部类型：window.electronAPI 的全局类型声明（electron.d.ts）不在本次改动白名单内，
 * preload 已暴露下列六个方法，此处以局部类型断言安全对接（运行时经 contextBridge 正常可达）。
 */
/** 方案写操作返回（不含绑定态：绑定态只由 listProfiles 的 conversationBoundProfileId 给出） */
interface ProfileMutationResult {
  profiles: ModelProfile[];
  activeProfileId: string;
}

type ProfilesConfigApi = {
  listProfiles: (params?: { conversationId?: string }) => Promise<ProfileListResult>;
  saveProfile: (params: { name: string; blank?: boolean }) => Promise<ProfileMutationResult>;
  deleteProfile: (params: { id: string }) => Promise<ProfileMutationResult>;
  switchProfile: (params: { id: string; conversationId?: string }) => Promise<ProfileSwitchResult>;
  exportProfile: (params: { profileId: string; conversationId?: string }) => Promise<ProfileExportResult>;
  importProfile: (params: { filePath: string }) => Promise<ProfileImportResult>;
};

/** 文件选择对话框 API 局部类型：electron.d.ts 无 dialog 声明且不在改动白名单，preload 已暴露 showOpenDialog */
type DialogApi = {
  showOpenDialog: (options: unknown) => Promise<{ canceled: boolean; filePaths: string[] }>;
};

/** 内置技能标签只读条目（skills:list 返回；内置9项不可编辑/删除；owner=归属分组） */
interface SkillBuiltinItem {
  name: string;
  title: string;
  description: string;
  fileName: string;
  owner: 'main' | 'executor';
}

/** 技能列表结果（skills:list 返回） */
interface SkillsListResult {
  builtin: SkillBuiltinItem[];
  custom: CustomSkillTag[];
  limit: number;
  templateMaxLength: number;
}

/**
 * 技能管理 API 局部类型：同 ProfilesConfigApi 方式——preload 已暴露 skills 三方法，
 * 以局部类型断言安全对接（运行时经 contextBridge 正常可达）。
 */
type SkillsConfigApi = {
  list: () => Promise<SkillsListResult>;
  save: (params: {
    originalName?: string;
    name: string;
    title: string;
    description?: string;
    enabled?: boolean;
    owner?: 'main' | 'executor';
    templateContent?: string;
  }) => Promise<{ custom: CustomSkillTag[] }>;
  delete: (params: { name: string }) => Promise<{ custom: CustomSkillTag[] }>;
  readTemplate: (params: { source: 'builtin' | 'custom'; key: string }) => Promise<{ success: boolean; content?: string; error?: string }>;
  saveBuiltinOverride: (params: { fileName: string; content: string | null }) => Promise<{ success: boolean; error?: string }>;
};

/**
 * 本地模型预设常量（纯前端数据，禁止任何网络请求）。
 * 仅作为模型名称 AutoComplete 的建议项，输入框保留自由输入以兼容未来新模型；
 * baseUrl 为该服务商 OpenAI 兼容端点示例（预设条目内容待用户按实际使用情况补充校准）。
 */
const MODEL_PROVIDER_PRESETS: Array<{ provider: string; baseUrl: string; models: string[] }> = [
  { provider: 'OpenAI 官方', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.6-luna', 'gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o', 'gpt-4o-mini', 'o3'] },
  { provider: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat'] },
  { provider: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.3', 'glm-5.2', 'glm-4.6', 'glm-4.5', 'glm-4.5-air'] },
  { provider: '阿里通义千问（DashScope 兼容）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen3.8-max', 'qwen3.7-plus', 'qwen3-max', 'qwen-max', 'qwen-plus'] },
  { provider: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6'] },
  { provider: '字节豆包（方舟）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-1-6', 'doubao-pro-32k'] },
  { provider: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', models: ['MiniMax-M3', 'MiniMax-M2.7'] },
  { provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['z-ai/glm-5.3', 'moonshotai/kimi-k3', 'minimax/minimax-m3', 'openai/gpt-5.5', 'openai/gpt-4o', 'deepseek/deepseek-chat'] },
  { provider: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-Omni-30B-A3B-Instruct', 'deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'] },
  { provider: 'Ollama 本地', baseUrl: 'http://localhost:11434/v1', models: ['qwen3.5', 'gemma4', 'qwen3', 'llama3', 'gemma3'] },
];

/** reasoning_effort 档位选项（主/子思考程度共用；空串=不设置=请求体不携带 reasoning_effort 字段，服务端走默认档位）；
 *  minimal/medium/high/xhigh 为特殊档位（仅有部分模型支持，选项内以灰色小字直接可见，不依赖 hover），''/low/max 为通用档位不加提示 */
const REASONING_EFFORT_OPTIONS: Array<{ value: string; label: string | ReactElement }> = [
  { value: '', label: '不设置（默认）' },
  {
    value: 'minimal',
    label: (
      <span>
        minimal{' '}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          仅有部分模型支持
        </Typography.Text>
      </span>
    ),
  },
  { value: 'low', label: 'low' },
  {
    value: 'medium',
    label: (
      <span>
        medium{' '}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          仅有部分模型支持
        </Typography.Text>
      </span>
    ),
  },
  {
    value: 'high',
    label: 'high',
  },
  {
    value: 'xhigh',
    label: (
      <span>
        xhigh{' '}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          仅有部分模型支持
        </Typography.Text>
      </span>
    ),
  },
  { value: 'max', label: 'max' },
];

/** API 协议选项（主/子智能体各自独立选择；'cc'=Chat Completion（默认，兼容大多数服务商），'responses'=OpenAI Responses 端点） */
const MODEL_PROTOCOL_OPTIONS: Array<{ value: string; label: string | ReactElement }> = [
  {
    value: 'cc',
    label: (
      <span>
        Chat Completion{' '}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          默认
        </Typography.Text>
      </span>
    ),
  },
  { value: 'responses', label: 'Response API' },
];

/** 执行子智能体触发上下文压缩阈值（字符数）档位选项（子智能体专用；''=不设置=默认；64K/128K/256K=对应字符数阈值档位） */
const EXECUTOR_CONTEXT_COMPRESSION_THRESHOLD_OPTIONS: Array<{ value: string; label: string | ReactElement }> = [
  { value: '', label: '不设置（默认）' },
  { value: '64K', label: '64K' },
  { value: '128K', label: '128K' },
  { value: '256K', label: '256K' },
];

/**
 * API 密钥密码框包装组件：受控可见性切换 + 焦点接管。
 * antd Input.Password 眼睛控件的 mousedown/up 均 preventDefault（防焦点丢失/光标移动），
 * 点击眼睛后焦点仍停留在切换前所在控件（如模型名称框），Ctrl+A/Ctrl+C 的作用对象由
 * 焦点历史决定，偶发复制到模型名称。此处以对象式受控 visibilityToggle（visible 与
 * onVisibleChange 成对实现）接管切换，并在显示分支 requestAnimationFrame 将焦点确定性
 * 移入密钥输入框（cursor:'end' 不打断后续编辑），使鼠标点击眼睛与键盘 Enter/Space 切换后
 * 复制目标恒为 API 密钥值。
 */
function ApiKeyPassword(props: ComponentProps<typeof Input.Password>) {
  const [visible, setVisible] = useState(false);
  const inputRef = useRef<InputRef>(null);
  return (
    <Input.Password
      {...props}
      ref={inputRef}
      visibilityToggle={{
        visible,
        onVisibleChange: (v) => {
          setVisible(v);
          requestAnimationFrame(() => inputRef.current?.focus({ cursor: 'end' }));
        },
      }}
    />
  );
}

/** 方案下拉内的「新建方案」入口值（选中即弹新建弹窗，不参与切换） */
const PROFILE_CREATE_OPTION_VALUE = '__create_profile__';

/** 三块模型配置的空态表单值（13 个可空键取空值；协议两键为必填枚举，清空为 undefined 显示「未选择」） */
const EMPTY_SLOT_FORM_VALUES: Record<string, unknown> = {
  ...EMPTY_MODEL_SLOT_VALUES,
  mainModelProtocol: undefined,
  executorModelProtocol: undefined,
};

/**
 * 协议键缺键时的空态文案（唯一来源）：缺键不合成任何默认协议值，只把「方案缺这个字段」如实呈现出来。
 * 缺 placeholder 的 Select 在值为 undefined 时是一片空白，用户无法区分「方案缺字段」与「界面异常」。
 */
const PROTOCOL_MISSING_PLACEHOLDER = '未选择（该方案缺少此字段）';
const PROTOCOL_MISSING_HINT =
  '该方案未包含 API 协议字段（旧版本创建，或由旧版本文件导入）：请在此选择协议，选择后保存到当前方案；补齐前该方案不能用于发送。';

/** 取方案自身已定义的槽位值（不携带 id/name；未定义键不出现 → 由调用方保持空态） */
function pickSlotValues(profile: ModelProfile): Partial<AppSettings> {
  const source = profile as unknown as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of MODEL_SLOT_CONFIG_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  return picked as Partial<AppSettings>;
}

interface ConfigDrawerProps {
  open: boolean;
  onClose: () => void;
  config: AppSettings;
  configLoading: boolean;
  /**
   * 当前打开/活跃的对话 id（会话级模型方案绑定）
   * - 有值时：列出该会话的绑定；切换方案把它绑定到新方案（其他会话不受影响）
   * - 无值时（列表态）：切换=设定全局选中方案（新建对话在创建时按其落库绑定）
   */
  conversationId?: string | null;
  /**
   * 保存回调：第 3 参透传当前会话 id；第 4 参 profileId =
   * 保存发起时的上下文方案身份（displayProfileId：会话绑定方案；列表态为全局选中方案），随载荷上传，
   * 主进程到达时直接定位该方案写入——迟到的保存天然写回发起时的上下文方案。
   */
  onSave: (
    key: keyof AppSettings,
    value: unknown,
    conversationId?: string | null,
    profileId?: string | null,
  ) => Promise<void> | void;
  onSaveAll: (updates: Partial<AppSettings>) => Promise<void> | void;
  onReload: () => Promise<void> | void;
  /** 外部控制当前激活的 Tab（不传时内部自管） */
  activeTab?: string;
  /** Tab 切换回调 */
  onTabChange?: (tab: string) => void;
  /**
   * 方案绑定发生变更（切换 / 新建并切换 / 删除后置空）时通知外层：
   * 外层据此重新拉取 config:conversation-readiness，使「发送前置」与「抽屉关闭守卫」
   * 与刚写入的绑定同一时刻一致（切换成功后界面必须立即复活，不能停留在旧的「无方案」判定）。
   */
  onProfileBindingChanged?: () => void;
}

export const ConfigDrawer = memo(function ConfigDrawer({
  open,
  onClose,
  config,
  configLoading,
  conversationId,
  onSave,
// onSaveAll 保留接口兼容性，当前无调用方
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  onSaveAll: _onSaveAll,
  // onReload：方案切换/删除后调用，刷新 useSettings.config 使全局消费点与库一致
  onReload,
  activeTab: externalActiveTab,
  onTabChange,
  onProfileBindingChanged,
}: ConfigDrawerProps): ReactElement {
  const { token } = antdTheme.useToken();
  const { message: antdMessage, modal: antdModal } = AntApp.useApp();
  const [form] = Form.useForm<AppSettings>();

  const calcDrawerWidth = useCallback(() => {
    const w = window.innerWidth;
    if (w >= 1200) return Math.min(700, Math.round(w * 0.38));
    if (w >= 900) return Math.round(w * 0.45);
    return Math.max(320, Math.round(w * 0.8));
  }, []);

  const [drawerWidth, setDrawerWidth] = useState(calcDrawerWidth);

  useEffect(() => {
    let frameId: number;
    const handleResize = () => {
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => {
        setDrawerWidth(calcDrawerWidth());
      });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      cancelAnimationFrame(frameId);
    };
  }, [calcDrawerWidth]);

  // ---- Tab 状态：外部控制优先，否则内部自管 ----
  const [internalActiveTab, setInternalActiveTab] = useState('model');
  const activeKey = externalActiveTab ?? internalActiveTab;

  const handleTabChange = useCallback(
    (key: string) => {
      if (onTabChange) {
        onTabChange(key);
      } else {
        setInternalActiveTab(key);
      }
    },
    [onTabChange],
  );

  // ---- 配置方案（多槽位）状态与操作 ----
  const profilesApi = useMemo(
    () => window.electronAPI?.config as unknown as ProfilesConfigApi | undefined,
    [],
  );
  const dialogApi = useMemo(
    () => (window as unknown as { electronAPI?: { dialog?: DialogApi } }).electronAPI?.dialog,
    [],
  );
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState('');
  /** 当前对话已落库的方案绑定 id（'' = 尚未选择方案）；唯一来源 = config:profiles-list 的 conversationBoundProfileId */
  const [conversationBoundProfileId, setConversationBoundProfileId] = useState('');
  const [profileCreateModalOpen, setProfileCreateModalOpen] = useState(false);
  const [profileCreateNameInput, setProfileCreateNameInput] = useState('');
  const [profileActionLoading, setProfileActionLoading] = useState(false);
  const profilesApiMissingRef = useRef(false);

  /**
   * 该对话已落库的方案绑定 id（唯一来源 = config:profiles-list 直读 conversations.model_profile_id 的
   * conversationBoundProfileId，与运行期解析同一字段）。
   * 不得改用 conversationProfile（同一事实的异步副本）推断绑定态：副本滞后/缺失时界面会判「无方案」，
   * 而运行期其实解析得到方案——这正是「明明有方案却提示没有模型配置、切换后界面不复活」的来源。
   */
  const boundProfileId = conversationId ? conversationBoundProfileId : '';

  /**
   * 「当前选中方案」唯一判定（显示/保存/导出/删除全部只认这一个值）：
   * - 有对话上下文 → 该对话已落库的绑定方案（绑定 id 不在 profiles 中 = 方案已被删除 → 无方案，
   *   绝不回落全局选中方案）；
   * - 无对话上下文 → 全局选中方案（列表态语义）。
   * 声明须位于 handleSave 之前（handleSave 第 4 参使用该值，TDZ）。
   */
  const displayProfileId = conversationId ? boundProfileId : activeProfileId;
  const matchedProfile = displayProfileId === ''
    ? undefined
    : profiles.find((item) => item.id === displayProfileId);
  const selectedProfile = matchedProfile === undefined ? null : matchedProfile;
  /** 无方案：三块模型配置必须为空、不出现任何替代值 */
  const noProfile = selectedProfile === null;

  /**
   * 表单显示值 = 全局非槽位键（visionEnabled 等）+ 当前选中方案的 15 个槽位键。
   * 先清空 13 个可空槽位键再填方案值：无方案时三块模型配置即为空态，不取任何全局残留值；
   * 并为 handleSave 的同值跳过提供比较基准。
   */
  const displayConfig = useMemo<Partial<AppSettings>>(() => {
    const next: Record<string, unknown> = {
      ...(config as unknown as Record<string, unknown>),
      ...EMPTY_SLOT_FORM_VALUES,
    };
    if (selectedProfile) {
      const source = selectedProfile as unknown as Record<string, unknown>;
      for (const key of MODEL_SLOT_CONFIG_KEYS) {
        const value = source[key];
        if (value !== undefined) {
          next[key] = value;
        }
      }
    }
    return next as Partial<AppSettings>;
  }, [config, selectedProfile]);

  /**
   * 当前选中方案缺失的协议键（纯事实判定：方案对象里该键的值是否属于合法枚举；不取任何替代值）。
   * 缺键、空串、null、非法字符串一律判为缺失：antd Select 在值为 undefined/null 且无 placeholder 时
   * 渲染为可见空白（已实测），必须由占位文案与就地补齐提示把这类空态如实呈现出来。
   */
  const missingProtocolKeys = useMemo<string[]>(() => {
    if (!selectedProfile) return [];
    const source = selectedProfile as unknown as Record<string, unknown>;
    const legalValues: readonly unknown[] = MODEL_PROTOCOL_VALUES;
    return (PROTOCOL_CONFIG_KEYS as readonly string[]).filter((key) => !legalValues.includes(source[key]));
  }, [selectedProfile]);

  /**
   * 视觉模型三字段是否未配置（用于视觉识别开关旁轻量提示）。
   * 取值源 = 当前展示方案的三块槽位值（displayConfig：会话绑定方案 / 列表态全局选中方案），
   * 不再读全局运行时三键——全局键只是全局激活方案的投影，会话绑定方案非激活时会误报。
   */
  const visionLlmUnconfigured = !displayConfig.visionLlmBaseUrl
    || !displayConfig.visionLlmApiKey
    || !displayConfig.visionLlmModel;

  /** 清空三块模型配置（规格3 的第一步；协议两键清为 undefined → 下拉显示「未选择」） */
  const clearModelSlots = useCallback(() => {
    form.setFieldsValue(EMPTY_SLOT_FORM_VALUES);
  }, [form]);

  /** 以「空态 + 目标方案槽位值」重放表单（resetFields 清 touched 后重放，避免旧方案编辑残留） */
  const replayModelSlots = useCallback((values: Partial<AppSettings> | null) => {
    form.resetFields();
    form.setFieldsValue(EMPTY_SLOT_FORM_VALUES);
    if (values) {
      form.setFieldsValue(values);
    }
  }, [form]);

  const handleSave = useCallback(
    async (key: keyof AppSettings) => {
      try {
        const value = form.getFieldValue(key);
        // 同值跳过：比较基准为合成显示值（= 当前选中方案的槽位值），消除失焦/焦点
        // 交互类噪声写库（如 ApiKeyPassword 点眼睛经 rAF 聚焦再失焦产生的同值 onBlur）。
        if (value === displayConfig[key]) return;
        // 写入目标随数据携带：第 4 参 = 保存发起时的「当前选中方案」（displayProfileId），
        // 主进程按载荷定位写入、不读到达时刻可变状态——迟到的保存写回发起时上下文方案；
        // 无方案（''）时主进程直接拒绝写入（ERR_NO_MODEL_PROFILE）
        await onSave(key, value, conversationId, displayProfileId);
      } catch (err) {
        antdMessage.error('保存失败');
      }
    },
    [form, onSave, antdMessage, displayConfig, conversationId, displayProfileId],
  );

  const loadProfiles = useCallback(async () => {
    if (!profilesApi) {
      if (!profilesApiMissingRef.current) {
        profilesApiMissingRef.current = true;
      }
      return;
    }
    try {
      // 带 conversationId → 主进程额外返回该会话的绑定视图（只读，不写库）
      const result = await profilesApi.listProfiles(
        conversationId ? { conversationId } : undefined,
      );
      setProfiles(result?.profiles ?? []);
      setActiveProfileId(result?.activeProfileId ?? '');
      if (result) {
        // 绑定态只认权威字段（主进程直读 conversations.model_profile_id 的原值）
        setConversationBoundProfileId(conversationId ? result.conversationBoundProfileId : '');
      }
      // 返回本次拉取结果：供删除/切换刷新链在 await 后直接取「最新列表+绑定视图」定位新上下文方案
      return result;
    } catch {
      antdMessage.error('加载配置方案失败');
      return null;
    }
  }, [profilesApi, antdMessage, conversationId]);

  // 抽屉打开时拉取一次方案列表（activeProfileId 以主进程为权威；对话切换后重新拉取绑定视图）
  useEffect(() => {
    if (open) {
      void loadProfiles();
    }
  }, [open, loadProfiles]);

// 打开配置抽屉时，以最新显示配置全量刷新表单。
  // antd Form initialValues 仅在首次挂载时生效一次，且 Drawer 未配置 destroyOnClose（Form store 跨打开保留），
// 若不显式 setFieldsValue，打开配置页后表单将显示过期/残留值。
  // 填充源 = 合成显示值 displayConfig（槽位键只取当前选中方案，见其定义处的说明）。
  const latestConfigRef = useRef(displayConfig);
  latestConfigRef.current = displayConfig;
  useEffect(() => {
    if (open && !configLoading) {
      form.setFieldsValue(latestConfigRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, configLoading, form]);

  // config 引用变化时，同步全部未 touched 字段（用户正在编辑的字段不打断）。
  // 覆盖"打开配置页时 config 异步加载完成"与"加载/切换方案后 reload 刷新 config"两类时序，
  // 保证表单字段始终与当前生效配置一致，杜绝 ApiKey 等字段残留 BaseUrl 值。
  // 同步源为合成显示值 displayConfig：方案列表刷新/切换完成时（loadProfiles 返回后）同样触发，
  // 使表单 15 键始终 = 当前选中方案的槽位值；无方案时三块槽位键全部为空。
  useEffect(() => {
    if (configLoading) return;
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(displayConfig)) {
      if (form.isFieldTouched(key as keyof AppSettings)) {
        continue;
      }
      // undefined 也要写入：无方案时协议两键显示值即 undefined（下拉呈现「未选择」），
      // 若跳过不写会把上一方案的协议值留在界面上，违背「三块配置必须为空」
      patch[key] = value;
    }
    form.setFieldsValue(patch);
  }, [displayConfig, configLoading, form]);

  /**
   * 「当前选中方案」发生变化（切换对话 / 切换方案 / 方案被删除后置空）时：重置 touched 并整体重放显示值。
   * 必要性：上方同步 effect 只写未 touched 字段，若上一方案（或上一对话）里改过某字段（touched），
   * 切到新上下文后该字段会带着旧值残留；此处以 displayConfig 为唯一来源强制重放，
   * 保证切换对话/方案后三块模型配置必然等于当前选中方案（无方案即全空）。
   */
  const lastDisplayKeyRef = useRef<string>('');
  useEffect(() => {
    if (configLoading) return;
    const key = `${conversationId ?? ''}::${displayProfileId}`;
    if (lastDisplayKeyRef.current === key) return;
    lastDisplayKeyRef.current = key;
    form.resetFields();
    form.setFieldsValue(displayConfig);
  }, [conversationId, displayProfileId, displayConfig, configLoading, form]);

  /**
   * 切换方案（规格3 严格时序）：
   * ① 清空三块模型配置 → ② 调用主进程切换（会话分支落库绑定 + 返回目标方案槽位值）
   * → ③ 按返回值填充 → ④ 重新拉取绑定视图并重放表单。
   * 任一环节失败或返回为空：三块配置保持为空，绝不回填切换前的旧值、绝不合并默认值。
   */
  const handleSwitchProfile = useCallback(
    async (id: string) => {
      if (!profilesApi || !id) return;
      setProfileActionLoading(true);
      // ① 先清空（发起切换的第一动作）
      clearModelSlots();
      let filled: Partial<AppSettings> | null = null;
      try {
        // ② 读取：带 conversationId → 主进程只改该会话绑定并落库；列表态 → 设定全局选中方案
        const result = await profilesApi.switchProfile(
          conversationId ? { id, conversationId } : { id },
        );
        setActiveProfileId(result?.activeProfileId ?? '');
        if (conversationId && result && typeof result.conversationProfileId === 'string') {
          // 绑定已由主进程落库并校验（changes>0）：立即用返回值作为界面选中态，
          // 不再等下一次 listProfiles——否则切换成功后界面仍停留在切换前的「无方案」判定
          setConversationBoundProfileId(result.conversationProfileId);
        }
        if (!conversationId) {
          // 列表态：选中方案写的是全局 15 键，刷新全局 config 后再以最新方案记录回填
          await onReload();
        }
        const freshList = await loadProfiles();
        if (conversationId) {
          // ③ 填写：只认主进程返回的目标方案槽位值；无返回值 = 读取失败/为空 → 保持空态
          filled = result?.resolvedSettings ? { ...result.resolvedSettings } : null;
        } else {
          const freshProfile = (freshList?.profiles ?? []).find((item) => item.id === id);
          filled = freshProfile ? pickSlotValues(freshProfile) : null;
        }
        if (filled) {
          form.setFieldsValue(filled);
        }
        antdMessage.success(
          conversationId
            ? `已切换到方案「${result?.profileName ?? ''}」，并绑定到当前对话`
            : `已切换到方案「${result?.profileName ?? ''}」`,
        );
        // ④ 刷新绑定视图后重放（resetFields 清 touched → 空态 → 目标方案值）
        replayModelSlots(filled);
        // ⑤ 通知外层：绑定已变 → 重新拉取 config:conversation-readiness（发送前置与关闭守卫同刻复活）
        if (conversationId && onProfileBindingChanged) {
          onProfileBindingChanged();
        }
      } catch (err) {
        // 切换失败：三块配置保持空态（已在①清空），并重新拉取真实绑定，避免界面停留在错误状态
        antdMessage.error(
          err instanceof Error ? err.message : '切换方案失败：三块模型配置已清空，请重试',
        );
        await loadProfiles();
        replayModelSlots(null);
      } finally {
        setProfileActionLoading(false);
      }
    },
    [profilesApi, form, antdMessage, onReload, loadProfiles, conversationId, clearModelSlots, replayModelSlots, onProfileBindingChanged],
  );

  // 新建方案名重名实时校验：弹窗内即时提示 + 提交时 handler 内同步拦截，双保险防 profiles-save 同名覆盖
  const profileCreateNameTrimmed = profileCreateNameInput.trim();
  const profileCreateNameDuplicate =
    profileCreateNameTrimmed !== '' &&
    profiles.some((item) => item.name === profileCreateNameTrimmed);

  /**
   * 新建方案（禁止重名）：经 profilesApi.saveProfile({ name, blank: true }) 创建空白方案
   * （主进程 blank 分支：9 个文本键取空串、协议键取必填枚举默认值；前端不自行拼装方案对象写库）；
   * 随后取新方案 id（saveProfile 返回按唯一名匹配，缺失时回退 listProfiles 匹配），
   * 经 switchProfile 链路切换为「当前选中方案」（有会话上下文时带 conversationId → 绑定当前会话）。
   * 表单处理与切换一致：先清空三块模型配置，再只填新方案自身槽位值（空白方案 → 空态），
   * 不合并任何默认值。全程不写旧方案任何内容，此后字段修改写入新方案。
   */
  const handleCreateProfile = useCallback(async () => {
    const name = profileCreateNameTrimmed;
    if (!profilesApi) return;
    if (!name) {
      antdMessage.warning('请输入方案名称');
      return;
    }
    if (profiles.some((item) => item.name === name)) {
      antdMessage.error(`方案「${name}」已存在，请更换名称`);
      return;
    }
    setProfileActionLoading(true);
    try {
      const result = await profilesApi.saveProfile({ name, blank: true });
      let newProfiles = result?.profiles ?? [];
      let target = newProfiles.find((item) => item.name === name);
      if (!target) {
        const listed = await profilesApi.listProfiles();
        newProfiles = listed?.profiles ?? [];
        target = newProfiles.find((item) => item.name === name);
      }
      if (!target) {
        throw new Error('未找到新建的方案');
      }
      // 有会话上下文时带 conversationId：新方案绑定当前会话（零全局写入），
      // displayProfileId/loadProfiles 后切换到新方案，此后编辑保存写入新方案（上下文一致）；
      // 列表态不带 → 应用默认方案（全局写入，旧行为）
      const switchResult = await profilesApi.switchProfile(
        conversationId ? { id: target.id, conversationId } : { id: target.id },
      );
      setProfiles(newProfiles);
      setActiveProfileId(switchResult?.activeProfileId ?? '');
      if (conversationId && switchResult && typeof switchResult.conversationProfileId === 'string') {
        // 新方案已绑定到当前对话（主进程落库并校验）：界面选中态立即取自返回值
        setConversationBoundProfileId(switchResult.conversationProfileId);
      }
      // 先清空再只填新方案自身槽位值（不合并默认值：空白方案即空态）
      replayModelSlots(pickSlotValues(target));
      setProfileCreateModalOpen(false);
      setProfileCreateNameInput('');
      antdMessage.success(`已创建并切换到方案「${switchResult?.profileName ?? name}」`);
      // 会话分支：主进程零全局写入，全局 config 未变，仅 loadProfiles 刷新绑定视图即可；
      // 列表态：onReload 刷新全局 config（与 handleSwitchProfile 同语义）
      if (!conversationId) {
        await onReload();
      }
      await loadProfiles();
      if (conversationId && onProfileBindingChanged) {
        onProfileBindingChanged();
      }
    } catch (err) {
      antdMessage.error(err instanceof Error ? err.message : '新建方案失败');
    } finally {
      setProfileActionLoading(false);
    }
  }, [profilesApi, profileCreateNameTrimmed, profiles, form, antdMessage, onReload, loadProfiles, conversationId, onProfileBindingChanged]);

  /**
   * 删除方案：入参恒为当前选中方案（displayProfileId，与 Select 显示同源），不做任何误删。
   * 主进程删除即删除：不转移选中态、不补选第一个方案、不清空其他方案内容；
   * 会话绑定该方案的对话其绑定被清空 → 这些对话进入「无方案」（三块配置为空、无可选项）。
   * 删除后表单按「空态 + 新选中方案槽位值」重放：无新选中方案则三块保持空态。
   */
  const handleDeleteProfile = useCallback(
    (id: string) => {
      if (!profilesApi || !id) return;
      const target = profiles.find((item) => item.id === id);
      const isActive = id === activeProfileId;
      // 会话上下文补充提示：删除目标是当前对话绑定的方案时，预告删除后本对话将进入无方案状态
      // 方案（修复#1 后 isActive 按全局激活判断，会话态删除绑定非激活方案不再误入「激活转移」文案分支）
      const isSessionBound = conversationId ? conversationBoundProfileId === id : false;
      const sessionBoundHint = isSessionBound
        ? '该方案是当前对话绑定的方案，删除后本对话进入「无方案」状态（下拉无可选项、三块模型配置全部为空）。'
        : '';
      antdModal.confirm({
        title: '删除配置方案',
        content: isActive
          ? `确定删除当前选中的方案「${target?.name ?? ''}」？删除后「当前方案」置空（不会自动选中其他方案），需重新选择方案才能继续对话。${sessionBoundHint}`
          : `确定删除方案「${target?.name ?? ''}」？${sessionBoundHint}`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          // 删除确认链路纳入 profileActionLoading：工具栏四按钮与 Select 同步进入禁用态，
          // 防删除期间连点触发并发操作（对齐 handleSwitchProfile/handleCreateProfile 的 true/finally 复位范式）
          setProfileActionLoading(true);
          try {
            const result = await profilesApi.deleteProfile({ id });
            const nextProfiles = result?.profiles ?? [];
            const nextActiveId = result?.activeProfileId ?? '';
            setProfiles(nextProfiles);
            setActiveProfileId(nextActiveId);
            if (isActive) {
              // 删除的是全局选中方案：选中态已置空（不转移），刷新全局 config 使界面与库一致
              await onReload();
            }
            // 统一重拉方案列表（会话态含绑定视图）：删除绑定方案后主进程已清空其会话绑定
            const freshList = await loadProfiles();
            const freshProfiles = freshList?.profiles ?? nextProfiles;
            const freshActiveId = freshList?.activeProfileId ?? nextActiveId;
            // 删除后绑定真值同样取自权威字段（主进程删除时已清空指向该方案的会话绑定）
            const freshBoundId = freshList ? freshList.conversationBoundProfileId : '';
            // 与 displayProfileId 同源判定：无对话 → 全局选中方案；有对话 → 该对话绑定（无绑定即无方案）
            const nextDisplayId = conversationId ? freshBoundId : freshActiveId;
            const nextProfile = freshProfiles.find((item) => item.id === nextDisplayId);
            // 先清空后按新选中方案填充；无新选中方案 → 三块保持空态（不回填默认值/其他方案）
            replayModelSlots(nextProfile ? pickSlotValues(nextProfile) : null);
            antdMessage.success('方案已删除');
            if (conversationId && onProfileBindingChanged) {
              onProfileBindingChanged();
            }
          } catch (err) {
            antdMessage.error(err instanceof Error ? err.message : '删除方案失败');
          } finally {
            setProfileActionLoading(false);
          }
        },
      });
    },
    [profilesApi, profiles, activeProfileId, antdModal, antdMessage, onReload, loadProfiles, conversationId, conversationBoundProfileId, replayModelSlots, onProfileBindingChanged],
  );

  /**
   * 导出「当前已选择的方案」到文件（规格4）：数据源恒为 displayProfileId（= 会话绑定方案 / 列表态全局选中方案），
   * 绝不用 activeProfileId 兜底；主进程再按 conversationId 核对绑定一致性并从库中取方案原文落盘。
   */
  const handleExportProfile = useCallback(async () => {
    if (!profilesApi || !displayProfileId) return;
    setProfileActionLoading(true);
    try {
      const result = await profilesApi.exportProfile(
        conversationId ? { profileId: displayProfileId, conversationId } : { profileId: displayProfileId },
      );
      if (result?.ok) {
        antdMessage.success(`方案已导出到：${result.filePath}`);
      } else if (!result?.canceled) {
        // canceled=true 为用户取消：静默；其余为业务失败，附具体原因
        antdMessage.error(`导出失败：${result?.error ?? ''}`);
      }
    } catch {
      antdMessage.error('导出方案失败，请重试');
    } finally {
      setProfileActionLoading(false);
    }
  }, [profilesApi, displayProfileId, conversationId, antdMessage]);

  /**
   * 从文件导入方案：先经现成 dialog.showOpenDialog 选文件（取消静默、不进 loading），再 invoke 导入；
   * 成功仅刷新方案列表与激活标记（对齐既有方案操作 handler 用法），不回填表单、不调 onReload——
   * 导入不激活，当前生效配置与表单零变化。
   */
  const handleImportProfile = useCallback(async () => {
    if (!profilesApi || !dialogApi) return;
    let picked: { canceled: boolean; filePaths: string[] };
    try {
      picked = await dialogApi.showOpenDialog({
        title: '选择方案文件',
        filters: [{ name: 'Delepi 配置方案', extensions: ['json'] }],
        properties: ['openFile'],
      });
    } catch {
      antdMessage.error('导入方案失败，请重试');
      return;
    }
    if (picked.canceled || !picked.filePaths?.length) {
      return;
    }
    setProfileActionLoading(true);
    try {
      const result = await profilesApi.importProfile({ filePath: picked.filePaths[0] });
      if (result?.ok) {
        setProfiles(result.profiles ?? []);
        setActiveProfileId(result.activeProfileId ?? activeProfileId);
        const notes: string[] = [];
        if (result.skippedCount > 0) {
          notes.push(`（${result.skippedCount} 个无效字段已忽略）`);
        }
        if (result.renamed) {
          notes.push(`（与现有方案重名，已自动改名）`);
        }
        antdMessage.success(`已导入方案「${result.profile.name}」，点击下拉切换使用${notes.join('')}`);
      } else if (result?.code === 'INVALID_JSON') {
        antdMessage.error('所选文件不是有效的 JSON 文件');
      } else if (result?.code === 'NOT_A_PROFILE') {
        antdMessage.error('所选文件不是 Delepi 配置方案文件');
      } else if (result?.code === 'READ_ERROR') {
        antdMessage.error(`读取文件失败：${result?.error ?? ''}`);
      } else {
        antdMessage.error('导入方案失败，请重试');
      }
    } catch {
      antdMessage.error('导入方案失败，请重试');
    } finally {
      setProfileActionLoading(false);
    }
  }, [profilesApi, dialogApi, antdMessage, activeProfileId]);

  // ---- 技能管理（内部自治；与聊天流零连接点，故 useChat.ts 零改动） ----
  const skillsApi = useMemo(
    () => (window as unknown as { electronAPI?: { skills?: SkillsConfigApi } }).electronAPI?.skills,
    [],
  );
  const [skillsData, setSkillsData] = useState<SkillsListResult | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsSaving, setSkillsSaving] = useState(false);
  const [skillModalOpen, setSkillModalOpen] = useState(false);
  /** 编辑中的原标签名（''=新建；非空=编辑该标签，改名时以此定位） */
  const [skillEditingOriginalName, setSkillEditingOriginalName] = useState('');
  const [skillFormName, setSkillFormName] = useState('');
  const [skillFormTitle, setSkillFormTitle] = useState('');
  const [skillFormDescription, setSkillFormDescription] = useState('');
  const [skillFormTemplate, setSkillFormTemplate] = useState('');
  /** 内置技能编辑态（非空=弹框处于内置编辑模式；标签名/标题/描述常量锁定，仅允许编辑模板内容） */
  const [skillEditingBuiltin, setSkillEditingBuiltin] = useState<SkillBuiltinItem | null>(null);
  /** 技能归属表单值（新建默认执行子智能体；内置编辑模式只读回显） */
  const [skillFormOwner, setSkillFormOwner] = useState<'main' | 'executor'>('executor');
  /** 内置技能按归属双分组（主智能体技能/执行子智能体技能；按 item.owner 前端分组，不依赖后端返回顺序） */
  const builtinSkillGroups = useMemo(() => {
    const builtin = skillsData?.builtin ?? [];
    return [
      { key: 'main', label: '主智能体技能', items: builtin.filter((item) => item.owner === 'main') },
      { key: 'executor', label: '执行子智能体技能', items: builtin.filter((item) => item.owner !== 'main') },
    ].filter((group) => group.items.length > 0);
  }, [skillsData?.builtin]);

  const loadSkills = useCallback(async () => {
    if (!skillsApi) {
      return;
    }
    setSkillsLoading(true);
    try {
      const result = await skillsApi.list();
      setSkillsData(result ?? null);
    } catch (error) {
      antdMessage.error(`加载技能列表失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSkillsLoading(false);
    }
  }, [skillsApi, antdMessage]);

  // 抽屉打开时刷新技能列表（含内置9项只读展示与自定义元数据）
  useEffect(() => {
    if (open) {
      void loadSkills();
    }
  }, [open, loadSkills]);

  const openSkillCreateModal = useCallback(() => {
    setSkillEditingBuiltin(null);
    setSkillEditingOriginalName('');
    setSkillFormOwner('executor');
    setSkillFormName('');
    setSkillFormTitle('');
    setSkillFormDescription('');
    setSkillFormTemplate('');
    setSkillModalOpen(true);
  }, []);

  const openSkillEditModal = useCallback(async (item: CustomSkillTag) => {
    setSkillEditingBuiltin(null);
    setSkillEditingOriginalName(item.name);
    setSkillFormOwner(item.owner ?? 'executor');
    setSkillFormName(item.name);
    setSkillFormTitle(item.title);
    setSkillFormDescription(item.description);
    setSkillFormTemplate('');
    setSkillModalOpen(true);
    if (!skillsApi) {
      return;
    }
    // 编辑回显：读取既有模板内容（从未写过模板的自定义技能 content='' 即空；读取失败置空并提示）
    try {
      const result = await skillsApi.readTemplate({ source: 'custom', key: item.slug });
      if (result?.success) {
        setSkillFormTemplate(result.content ?? '');
      } else {
        antdMessage.error(`读取模板内容失败：${result?.error ?? '未知错误'}（保存时填写内容将整体覆盖）`);
      }
    } catch (error) {
      antdMessage.error(`读取模板内容失败：${error instanceof Error ? error.message : String(error)}（保存时填写内容将整体覆盖）`);
    }
  }, [skillsApi, antdMessage]);

  const openSkillEditBuiltinModal = useCallback(async (item: SkillBuiltinItem) => {
    if (!skillsApi) {
      return;
    }
    setSkillEditingBuiltin(item);
    setSkillEditingOriginalName('');
    setSkillFormOwner(item.owner);
    setSkillFormName(item.name);
    setSkillFormTitle(item.title);
    setSkillFormDescription(item.description);
    setSkillFormTemplate('');
    // 内置编辑回显：覆写优先（无覆写回退内置默认内容）；读取失败不打开弹框
    try {
      const result = await skillsApi.readTemplate({ source: 'builtin', key: item.fileName });
      if (!result?.success) {
        antdMessage.error(`读取内置模板内容失败：${result?.error ?? '未知错误'}`);
        return;
      }
      setSkillFormTemplate(result.content ?? '');
      setSkillModalOpen(true);
    } catch (error) {
      antdMessage.error(`读取内置模板内容失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [skillsApi, antdMessage]);

  const handleSaveSkill = useCallback(async () => {
    if (!skillsApi) {
      return;
    }
    // 内置编辑模式：仅保存模板内容覆写（标签名/标题/描述常量锁定，不提交）
    if (skillEditingBuiltin) {
      setSkillsSaving(true);
      try {
        const result = await skillsApi.saveBuiltinOverride({
          fileName: skillEditingBuiltin.fileName,
          content: skillFormTemplate,
        });
        if (!result?.success) {
          antdMessage.error(`保存内置技能失败：${result?.error ?? '未知错误'}`);
          return;
        }
        setSkillModalOpen(false);
        antdMessage.success(`内置技能「${skillEditingBuiltin.name}」内容已更新`);
      } catch (error) {
        antdMessage.error(`保存内置技能失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setSkillsSaving(false);
      }
      return;
    }
    setSkillsSaving(true);
    try {
      const result = await skillsApi.save({
        originalName: skillEditingOriginalName || undefined,
        name: skillFormName,
        title: skillFormTitle,
        description: skillFormDescription,
        enabled: true,
        owner: skillFormOwner,
        templateContent: skillFormTemplate || undefined,
      });
      setSkillModalOpen(false);
      if (result?.custom) {
        setSkillsData((prev) => (prev ? { ...prev, custom: result.custom } : prev));
      }
      antdMessage.success(skillEditingOriginalName ? '自定义技能已更新' : '自定义技能已创建');
    } catch (error) {
      antdMessage.error(`保存自定义技能失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSkillsSaving(false);
    }
  }, [skillsApi, skillEditingBuiltin, skillEditingOriginalName, skillFormName, skillFormTitle, skillFormDescription, skillFormTemplate, skillFormOwner, antdMessage]);

  const handleResetBuiltinSkill = useCallback(async () => {
    if (!skillsApi || !skillEditingBuiltin) {
      return;
    }
    setSkillsSaving(true);
    try {
      const result = await skillsApi.saveBuiltinOverride({
        fileName: skillEditingBuiltin.fileName,
        content: null,
      });
      if (!result?.success) {
        antdMessage.error(`恢复默认失败：${result?.error ?? '未知错误'}`);
        return;
      }
      setSkillModalOpen(false);
      antdMessage.success('已恢复默认内容');
      void loadSkills();
    } catch (error) {
      antdMessage.error(`恢复默认失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSkillsSaving(false);
    }
  }, [skillsApi, skillEditingBuiltin, antdMessage, loadSkills]);

  const handleToggleSkillEnabled = useCallback(async (item: CustomSkillTag, enabled: boolean) => {
    if (!skillsApi) {
      return;
    }
    // 乐观切换；失败回滚并提示
    setSkillsData((prev) => (prev
      ? { ...prev, custom: prev.custom.map((c) => (c.name === item.name ? { ...c, enabled } : c)) }
      : prev));
    try {
      const result = await skillsApi.save({
        originalName: item.name,
        name: item.name,
        title: item.title,
        description: item.description,
        enabled,
        owner: item.owner ?? 'executor',
        templateContent: undefined,
      });
      if (result?.custom) {
        setSkillsData((prev) => (prev ? { ...prev, custom: result.custom } : prev));
      }
      antdMessage.success(enabled ? `技能「${item.name}」已启用` : `技能「${item.name}」已停用，不再生效`);
    } catch (error) {
      setSkillsData((prev) => (prev
        ? { ...prev, custom: prev.custom.map((c) => (c.name === item.name ? { ...c, enabled: item.enabled } : c)) }
        : prev));
      antdMessage.error(`操作失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [skillsApi, antdMessage]);

  const handleDeleteSkill = useCallback((item: CustomSkillTag) => {
    if (!skillsApi) {
      return;
    }
    antdModal.confirm({
      title: '删除自定义技能',
      content: `将删除自定义技能「${item.name}」及其模板文件（内置技能不受影响），确定删除？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          const result = await skillsApi.delete({ name: item.name });
          if (result?.custom) {
            setSkillsData((prev) => (prev ? { ...prev, custom: result.custom } : prev));
          }
          antdMessage.success(`自定义技能「${item.name}」已删除`);
        } catch (error) {
          antdMessage.error(`删除失败：${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
  }, [skillsApi, antdModal, antdMessage]);

  /** 模型名称 AutoComplete 建议（按服务商分组；本地常量，无网络请求，自由输入不受限） */
  const modelNamePresetOptions = useMemo(
    () =>
      MODEL_PROVIDER_PRESETS.map((preset) => ({
        label: preset.provider,
        options: preset.models.map((modelName) => ({ value: modelName })),
      })),
    [],
  );



  return (
    <Drawer
      title="配置"
      placement="right"
      closable={false}
      width={drawerWidth}
      open={open}
      onClose={onClose}
      styles={{
        body: {
          padding: `${token.paddingMD}px ${token.paddingLG}px`,
          background: token.colorBgContainer,
        },
      }}
    >
      <Flex vertical gap={token.paddingMD} style={{ height: "100%" }}>
        <Tabs
          activeKey={activeKey}
          onChange={handleTabChange}
          destroyInactiveTabPane={false}
          items={[
            {
              key: "model",
              label: "模型配置",
              children: (
                <>
                  {/* 配置方案栏：单行主操作（选择/新建/导出/导入/删除）+ 当前方案状态 + 无方案空态 */}
                  <div
                    style={{
                      borderLeft: `3px solid ${token.colorInfo}`,
                      background: token.colorBgContainer,
                      border: `1px solid ${token.colorBorderSecondary}`,
                      borderRadius: token.borderRadius,
                      padding: 16,
                      marginBottom: 24,
                    }}
                  >
                    <Flex align="center" gap={token.paddingXS} wrap="wrap" style={{ marginBottom: token.paddingSM }}>
                      <ProfileOutlined />
                      <Typography.Text strong style={{ fontSize: 14 }}>
                        模型配置方案
                      </Typography.Text>
                      {noProfile
                        ? <Tag>无方案</Tag>
                        : <Tag color="processing">{selectedProfile?.name ?? ''}</Tag>}
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {conversationId ? '当前对话使用的方案' : '未打开对话：以下为全局默认方案'}
                      </Typography.Text>
                    </Flex>

                    <Flex gap={token.paddingXS} align="middle" wrap="wrap">
                      <Select
                        style={{ minWidth: 220, flex: 1 }}
                        placeholder={
                          profiles.length === 0
                            ? "暂无方案：选择「＋ 新建方案…」创建"
                            : "选择方案（当前对话立即切换）"
                        }
                        value={displayProfileId || undefined}
                        onChange={(value: string) => {
                          if (value === PROFILE_CREATE_OPTION_VALUE) {
                            setProfileCreateNameInput("");
                            setProfileCreateModalOpen(true);
                            return;
                          }
                          void handleSwitchProfile(value);
                        }}
                        loading={profileActionLoading}
                        disabled={configLoading}
                        options={[
                          ...profiles.map((item) => ({ value: item.id, label: item.name })),
                          { value: PROFILE_CREATE_OPTION_VALUE, label: "＋ 新建方案…" },
                        ]}
                      />
                      <Tooltip title="导出当前已选择的方案">
                        <span>
                          <Button
                            icon={<DownloadOutlined />}
                            disabled={configLoading || profileActionLoading || !displayProfileId}
                            onClick={() => handleExportProfile()}
                          >
                            导出
                          </Button>
                        </span>
                      </Tooltip>
                      <Tooltip title="从文件导入方案（追加为新方案：缺失的模型槽位保持空态不补位，且不改变当前方案）">
                        <span>
                          <Button
                            icon={<UploadOutlined />}
                            disabled={configLoading || profileActionLoading}
                            onClick={() => handleImportProfile()}
                          >
                            导入
                          </Button>
                        </span>
                      </Tooltip>
                      <Tooltip title="删除当前已选择的方案">
                        <span>
                          <Button
                            danger
                            icon={<DeleteOutlined />}
                            disabled={configLoading || profileActionLoading || !displayProfileId}
                            onClick={() => handleDeleteProfile(displayProfileId)}
                          >
                            删除
                          </Button>
                        </span>
                      </Tooltip>
                    </Flex>

                    {noProfile ? (
                      <Alert
                        type="info"
                        showIcon
                        style={{ marginTop: token.paddingSM }}
                        message={
                          profiles.length === 0
                            ? "系统中还没有任何模型配置方案"
                            : (conversationId ? "当前对话尚未选择模型配置方案" : "当前未选中模型配置方案")
                        }
                        description={
                          profiles.length === 0
                            ? "请选择「＋ 新建方案…」创建并填写三块模型配置；未创建方案前无法对话。"
                            : `已有 ${profiles.length} 个方案可选：请在上方下拉中选择一个${conversationId ? "（选中即绑定到本对话）" : ""}。`
                        }
                      />
                    ) : (
                      <Typography.Paragraph
                        type="secondary"
                        style={{ fontSize: 12, margin: `${token.paddingSM}px 0 0` }}
                      >
                        切换即在当前对话生效（先清空三块配置，再填入新方案值）；字段改动自动保存到当前方案。
                      </Typography.Paragraph>
                    )}
                  </div>

                  <Form
                    form={form}
                    layout="vertical"
                    initialValues={displayConfig}
                    disabled={configLoading || noProfile}
                  >
                    {/* 主智能体配置 */}
                    <div
                      style={{
                        borderLeft: `3px solid ${token.colorPrimary}`,
                        background: token.colorBgContainer,
                        border: `1px solid ${token.colorBorderSecondary}`,
                        borderRadius: token.borderRadius,
                        padding: 16,
                        marginBottom: 24,
                      }}
                    >
                      <Typography.Title
                        level={5}
                        style={{
                          fontSize: 14,
                          fontWeight: 500,
                          color: token.colorText,
                          marginTop: 0,
                          marginBottom: token.paddingMD,
                        }}
                      >
                        <Flex align="center" gap={token.paddingXS}>
                          <ApiOutlined /> 主智能体（对话与回答）
                        </Flex>
                      </Typography.Title>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            接口地址（Base URL）
                          </span>
                        }
                        name="mainModelBaseUrl"
                      >
                        <Input
                          placeholder="https://api.example.com/v1"
                          onBlur={() => handleSave("mainModelBaseUrl")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            API 密钥
                          </span>
                        }
                        name="mainModelApiKey"
                      >
                        <ApiKeyPassword
                          placeholder="在模型服务商官网申请，如 sk-..."
                          onBlur={() => handleSave("mainModelApiKey")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            模型名称
                          </span>
                        }
                        name="mainModelName"
                      >
                        <AutoComplete
                          options={modelNamePresetOptions}
                          filterOption={(input, option) =>
                            String(
                              (option as { value?: unknown } | undefined)
                                ?.value ?? "",
                            )
                              .toLowerCase()
                              .includes(input.toLowerCase())
                          }
                          placeholder="选择或输入模型名称（支持自由输入）"
                          onBlur={() => handleSave("mainModelName")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            支持图片输入（多模态）
                          </span>
                        }
                        name="mainModelMultimodal"
                        valuePropName="checked"
                        extra={
                          !config.visionEnabled
                            ? "视觉识别已关闭，此开关暂不生效"
                            : undefined
                        }
                      >
                        <Switch
                          disabled={!config.visionEnabled}
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.mainModelMultimodal) return;
                            onSave("mainModelMultimodal", value, conversationId, displayProfileId);
                          }}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            思考程度（推理档位）
                          </span>
                        }
                        name="mainThinkingLevel"
                      >
                        <Select
                          options={REASONING_EFFORT_OPTIONS}
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.mainThinkingLevel) return;
                            onSave("mainThinkingLevel", value, conversationId, displayProfileId);
                          }}
                          style={{ maxWidth: 220 }}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            API 协议
                          </span>
                        }
                        name="mainModelProtocol"
                        extra={
                          missingProtocolKeys.includes("mainModelProtocol") ? PROTOCOL_MISSING_HINT : undefined
                        }
                      >
                        <Select
                          options={MODEL_PROTOCOL_OPTIONS}
                          placeholder={
                            missingProtocolKeys.includes("mainModelProtocol")
                              ? PROTOCOL_MISSING_PLACEHOLDER
                              : "选择 API 协议"
                          }
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.mainModelProtocol) return;
                            onSave("mainModelProtocol", value, conversationId, displayProfileId);
                          }}
                          style={{ maxWidth: 220 }}
                        />
                      </Form.Item>
                    </div>

                    {/* 子智能体配置 */}
                    <div
                      style={{
                        borderLeft: `3px solid ${token.colorWarning}`,
                        background: token.colorBgContainer,
                        border: `1px solid ${token.colorBorderSecondary}`,
                        borderRadius: token.borderRadius,
                        padding: 16,
                        marginBottom: 24,
                      }}
                    >
                      <Typography.Title
                        level={5}
                        style={{
                          fontSize: 14,
                          fontWeight: 500,
                          color: token.colorText,
                          marginTop: 0,
                          marginBottom: token.paddingMD,
                        }}
                      >
                        <Flex align="center" gap={token.paddingXS}>
                          <ThunderboltOutlined /> 子智能体（执行任务）
                        </Flex>
                      </Typography.Title>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            接口地址（Base URL）
                          </span>
                        }
                        name="executorModelBaseUrl"
                      >
                        <Input
                          placeholder="https://api.example.com/v1"
                          onBlur={() => handleSave("executorModelBaseUrl")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            API 密钥
                          </span>
                        }
                        name="executorModelApiKey"
                      >
                        <ApiKeyPassword
                          placeholder="在模型服务商官网申请，如 sk-..."
                          onBlur={() => handleSave("executorModelApiKey")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            模型名称
                          </span>
                        }
                        name="executorModelName"
                      >
                        <AutoComplete
                          options={modelNamePresetOptions}
                          filterOption={(input, option) =>
                            String(
                              (option as { value?: unknown } | undefined)
                                ?.value ?? "",
                            )
                              .toLowerCase()
                              .includes(input.toLowerCase())
                          }
                          placeholder="选择或输入模型名称（支持自由输入）"
                          onBlur={() => handleSave("executorModelName")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            思考程度（推理档位）
                          </span>
                        }
                        name="executorThinkingLevel"
                      >
                        <Select
                          options={REASONING_EFFORT_OPTIONS}
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.executorThinkingLevel) return;
                            onSave("executorThinkingLevel", value, conversationId, displayProfileId);
                          }}
                          style={{ maxWidth: 220 }}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            触发上下文压缩阈值（字符数）
                          </span>
                        }
                        name="executorContextCompressionThreshold"
                      >
                        <Select
                          options={EXECUTOR_CONTEXT_COMPRESSION_THRESHOLD_OPTIONS}
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.executorContextCompressionThreshold) return;
                            onSave("executorContextCompressionThreshold", value, conversationId, displayProfileId);
                          }}
                          style={{ maxWidth: 220 }}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            API 协议
                          </span>
                        }
                        name="executorModelProtocol"
                        extra={
                          missingProtocolKeys.includes("executorModelProtocol") ? PROTOCOL_MISSING_HINT : undefined
                        }
                      >
                        <Select
                          options={MODEL_PROTOCOL_OPTIONS}
                          placeholder={
                            missingProtocolKeys.includes("executorModelProtocol")
                              ? PROTOCOL_MISSING_PLACEHOLDER
                              : "选择 API 协议"
                          }
                          onChange={(value) => {
                            // 同值跳过（基准=合成显示值）；第 4 参=保存发起时
                            // 的上下文方案身份（displayProfileId），主进程按载荷定位写入，无需切换窗口拦截
                            if (value === displayConfig.executorModelProtocol) return;
                            onSave("executorModelProtocol", value, conversationId, displayProfileId);
                          }}
                          style={{ maxWidth: 220 }}
                        />
                      </Form.Item>
                    </div>

                    {/* 视觉识别配置 */}
                    <div
                      style={{
                        borderLeft: `3px solid ${token.colorSuccess}`,
                        background: token.colorBgContainer,
                        border: `1px solid ${token.colorBorderSecondary}`,
                        borderRadius: token.borderRadius,
                        padding: 16,
                        marginBottom: 24,
                      }}
                    >
                      <Typography.Title
                        level={5}
                        style={{
                          fontSize: 14,
                          fontWeight: 500,
                          color: token.colorText,
                          marginTop: 0,
                          marginBottom: token.paddingMD,
                        }}
                      >
                        <Flex align="center" gap={token.paddingXS}>
                          <EyeOutlined /> 视觉识别
                        </Flex>
                      </Typography.Title>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            启用视觉识别
                          </span>
                        }
                        name="visionEnabled"
                        valuePropName="checked"
                        extra={
                          visionLlmUnconfigured
                            ? "视觉模型 API 未配置，视觉识别会报错"
                            : undefined
                        }
                      >
                        <Switch
                          onChange={(value) => {
                            // 同值跳过（visionEnabled 为非方案键，恒取全局；无方案身份，第 4 参
                            // 传 displayProfileId 亦不入档——主进程对非方案键走全局设置写入）
                            if (value === displayConfig.visionEnabled) return;
                            if (value) {
                              antdMessage.info(
                                "开启视觉识别需配置模型 API，否则视觉识别会报错",
                              );
                            }
                            onSave("visionEnabled", value, conversationId);
                          }}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            接口地址（Base URL）
                          </span>
                        }
                        name="visionLlmBaseUrl"
                      >
                        <Input
                          disabled={configLoading || !config.visionEnabled}
                          placeholder="https://api.example.com/v1"
                          onBlur={() => handleSave("visionLlmBaseUrl")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            API 密钥
                          </span>
                        }
                        name="visionLlmApiKey"
                      >
                        <ApiKeyPassword
                          disabled={configLoading || !config.visionEnabled}
                          placeholder="在模型服务商官网申请，如 sk-..."
                          onBlur={() => handleSave("visionLlmApiKey")}
                        />
                      </Form.Item>

                      <Form.Item
                        label={
                          <span
                            style={{
                              color: token.colorTextSecondary,
                              fontSize: 13,
                            }}
                          >
                            模型名称
                          </span>
                        }
                        name="visionLlmModel"
                      >
                        <AutoComplete
                          disabled={configLoading || !config.visionEnabled}
                          options={modelNamePresetOptions}
                          filterOption={(input, option) =>
                            String(
                              (option as { value?: unknown } | undefined)
                                ?.value ?? "",
                            )
                              .toLowerCase()
                              .includes(input.toLowerCase())
                          }
                          placeholder="选择或输入模型名称（支持自由输入）"
                          onBlur={() => handleSave("visionLlmModel")}
                        />
                      </Form.Item>
                    </div>
                  </Form>

                </>
              ),
            },
            {
              key: "python",
              label: "Python 环境",
              children: <PythonEnvTab />,
            },
            {
              key: "other",
              label: "其他设置",
              children: <OtherSettingsTab />,
            },
            {
              key: "team",
              label: "人员管理",
              children: <TeamManagementTab />,
            },
            {
              key: "memory",
              label: "记忆管理",
              children: <MemoryManagementTab />,
            },
          ]}
        />

        {/* 新建配置方案：创建空白方案（重名实时拦截），创建后自动切换为当前方案 */}
        <Modal
          title="新建配置方案"
          open={profileCreateModalOpen}
          onOk={() => {
            void handleCreateProfile();
          }}
          onCancel={() => {
            setProfileCreateModalOpen(false);
            setProfileCreateNameInput("");
          }}
          okText="创建并切换"
          cancelText="取消"
          confirmLoading={profileActionLoading}
          okButtonProps={{ disabled: profileCreateNameDuplicate }}
        >
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            将创建一个空白方案（三组模型配置从零填写，思考档位与多模态开关为空态），创建后立即设为当前方案；新方案需填写接口地址、密钥与模型名称后方可对话。
          </Typography.Paragraph>
          <Input
            placeholder="方案名称，如：DeepSeek-生产 / GLM-测试"
            value={profileCreateNameInput}
            onChange={(e) => setProfileCreateNameInput(e.target.value)}
            onPressEnter={() => {
              if (!profileCreateNameDuplicate) {
                void handleCreateProfile();
              }
            }}
            maxLength={50}
            showCount
            status={profileCreateNameDuplicate ? "error" : undefined}
          />
          {profileCreateNameDuplicate && (
            <Typography.Paragraph
              type="danger"
              style={{ fontSize: 12, marginTop: 4, marginBottom: 0 }}
            >
              方案「{profileCreateNameTrimmed}」已存在，请更换名称。
            </Typography.Paragraph>
          )}
        </Modal>

        {/* 技能编辑 Modal（自定义：新建必填/编辑回显；内置：仅编辑模板内容+恢复默认） */}
        <Modal
          title={
            skillEditingBuiltin
              ? `编辑内置技能：${skillEditingBuiltin.name}`
              : skillEditingOriginalName
                ? `编辑自定义技能：${skillEditingOriginalName}`
                : "新建自定义技能"
          }
          open={skillModalOpen}
          onOk={() => {
            void handleSaveSkill();
          }}
          onCancel={() => {
            setSkillModalOpen(false);
          }}
          okText="保存"
          cancelText="取消"
          confirmLoading={skillsSaving}
          width={640}
          styles={{ body: { paddingBottom: 28 } }}
          footer={
            skillEditingBuiltin
              ? [
                  <Popconfirm
                    key="reset"
                    title="确定恢复该技能默认内容？"
                    description="将删除你的修改"
                    okText="恢复默认"
                    cancelText="取消"
                    onConfirm={() => {
                      void handleResetBuiltinSkill();
                    }}
                  >
                    <Button danger disabled={skillsSaving}>
                      恢复默认
                    </Button>
                  </Popconfirm>,
                  <Button key="cancel" onClick={() => setSkillModalOpen(false)}>
                    取消
                  </Button>,
                  <Button
                    key="save"
                    type="primary"
                    loading={skillsSaving}
                    onClick={() => {
                      void handleSaveSkill();
                    }}
                  >
                    保存
                  </Button>,
                ]
              : undefined
          }
        >
          <Flex vertical gap={token.paddingSM}>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                技能名称（不可与内置技能重名，≤32 字符）
              </Typography.Text>
              <Input
                placeholder="如：需求梳理 / 竞品分析"
                value={skillFormName}
                onChange={(e) => setSkillFormName(e.target.value)}
                maxLength={32}
                showCount
                disabled={Boolean(skillEditingBuiltin)}
              />
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                模板标题（将显示为「##【标题】工作方式」，≤64 字符）
              </Typography.Text>
              <Input
                placeholder="如：需求梳理"
                value={skillFormTitle}
                onChange={(e) => setSkillFormTitle(e.target.value)}
                maxLength={64}
                showCount
                disabled={Boolean(skillEditingBuiltin)}
              />
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                模板描述（技能列表中显示，≤200 字符）
              </Typography.Text>
              <Input
                placeholder="该技能的适用范围与用途说明"
                value={skillFormDescription}
                onChange={(e) => setSkillFormDescription(e.target.value)}
                maxLength={200}
                showCount
                disabled={Boolean(skillEditingBuiltin)}
              />
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                技能归属（决定该技能出现在哪个智能体的技能清单）
              </Typography.Text>
              <Tooltip title={skillEditingBuiltin ? "内置技能归属固定" : undefined}>
                <Select
                  style={{ width: "100%", marginTop: 4 }}
                  value={skillFormOwner}
                  onChange={setSkillFormOwner}
                  disabled={Boolean(skillEditingBuiltin)}
                  options={[
                    { value: "executor", label: "执行子智能体" },
                    { value: "main", label: "主智能体" },
                  ]}
                />
              </Tooltip>
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                模板内容（纯 Markdown）
              </Typography.Text>
              <Input.TextArea
                placeholder={
                  skillEditingOriginalName || skillEditingBuiltin
                    ? "修改后保存即覆盖生效"
                    : "## 适用\n（技能正文，Markdown）"
                }
                value={skillFormTemplate}
                onChange={(e) => setSkillFormTemplate(e.target.value)}
                showCount
                autoSize={{ minRows: 10, maxRows: 20 }}
              />
            </div>
          </Flex>
        </Modal>
      </Flex>
    </Drawer>
  );
});
