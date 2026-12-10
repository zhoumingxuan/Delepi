/**
 * MemoryManagementTab — 记忆管理 Tab（编排者记忆系统的用户操作面）
 *
 * 功能：
 * - 记忆列表：类型筛选 / 记忆ID或标题关键字搜索 / 创建时间范围 / 创建时间排序（默认降序）/ 服务端分页
 * - 记忆详情：弹框展示完整内容、创建时间、关联记忆（可点击跳转）
 * - 删除：行内「删除」入口 + 二次确认（仅确认删除对象） + 结果反馈
 * - 手动录入记忆：批量录入（类型为自由文本，默认预填「知识」）、关联记忆可选任意类型
 *
 * IPC 说明：
 * - 全部调用经 src/renderer/lib/memory-api.ts 封装；electron.d.ts 已声明 memory 分组，
 *   本文件不使用 as unknown as 断言（区别于 TeamManagementTab 的 team 断言范式）。
 * - 列表走 memory:list（只读 SQL）；memory:query 仅在关联跳转时调用（会更新目标记忆的
 *   最近查询时间，与 query_memories 工具语义一致），关闭详情时刷新列表。
 *
 * 可达性：由 ConfigDrawer 的 Tabs items（key='memory'）挂载，入口为 ChatHeader「配置」按钮。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  App as AntApp,
  Button,
  Col,
  DatePicker,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import type { TableProps } from 'antd';
import {
  CopyOutlined,
  DeleteOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { memoryApi } from '../lib/memory-api';
import type {
  MemoryRecordInput,
  MemoryRecordView,
  MemoryRelatedItem,
} from '@shared/types/memory';

/** 记忆类型标签统一配色（类型已放开为任意字符串，不再按取值区分颜色） */
const MEMORY_TYPE_TAG_COLOR = 'geekblue';

/** 默认每页条数 */
const DEFAULT_PAGE_SIZE = 20;

/** 标题长度上限（界面级保护，仓储层本身不限制长度） */
const TITLE_MAX_LENGTH = 120;

/** 内容长度上限（界面级保护，仓储层本身不限制长度） */
const CONTENT_MAX_LENGTH = 4000;

/** 适用场景长度上限（与仓储层 APPLICABLE_SCENES_MAX_LENGTH 一致） */
const APPLICABLE_SCENES_MAX_LENGTH = 500;

/** 剥离 Electron 主进程 handler 抛错的固定包装前缀 */
const IPC_ERROR_PREFIX_RE = /^(?:Error invoking remote method '[^']*':\s*)?(?:Error:\s*)*/;

/** 把 IPC 异常转成可直接展示的中文文案 */
function toReadableError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const stripped = raw.replace(IPC_ERROR_PREFIX_RE, '').trim();
  return stripped || fallback;
}

/** 内容摘要：JSON 形态内容先提取可读正文（历史数据把 {"id":"C28","conclusion":"…"} 整串写入 content），再折叠空白截断 60 字，长内容用省略号收尾（完整内容见详情弹框） */
function summarizeContent(content: string): string {
  let readable = content;
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ['conclusion', 'content', 'text', 'summary', 'title']) {
          const value = record[key];
          if (typeof value === 'string' && value.trim() !== '') {
            readable = value;
            break;
          }
        }
      }
    } catch {
      readable = content;
    }
  }
  const normalized = readable.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return '—';
  }
  return normalized.length > 60 ? `${normalized.slice(0, 60)}…` : normalized;
}

/** 复制文本：优先 Clipboard API，失败回落 execCommand（兼容 file:// 与旧内核） */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 走回落分支
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

type MemoryTableColumns = NonNullable<TableProps<MemoryRecordView>['columns']>;

/** 手动录入记忆表单的单条记忆值 */
interface MemoryEntryFormValue {
  type: string;
  title: string;
  content: string;
  applicableScenes: string;
  relatedIds?: number[];
}

/** 手动录入记忆表单值 */
interface MemoryRecordFormValues {
  entries: MemoryEntryFormValue[];
}

/** 新建一条空白记忆（类型默认预填「知识」，可自由改写为任意非空字符串） */
function createEmptyEntry(): MemoryEntryFormValue {
  return { type: '知识', title: '', content: '', applicableScenes: '', relatedIds: [] };
}

interface RelatedMemorySelectProps {
  value?: number[];
  onChange?: (value: number[]) => void;
}

/** 关联记忆选择器：列出库中任意类型的记忆（不按来源类型过滤）。 */
function RelatedMemorySelect({
  value,
  onChange,
}: RelatedMemorySelectProps): ReactElement {
  const [options, setOptions] = useState<Array<{ value: number; label: string }>>([]);
  const [searching, setSearching] = useState(false);
  const [keyword, setKeyword] = useState('');
  const requestSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setSearching(true);
      void (async () => {
        try {
          const result = await memoryApi.list({
            keyword,
            pageSize: 50,
          });
          if (cancelled || seq !== requestSeqRef.current) {
            return;
          }
          if (!result.ok) {
            setOptions([]);
            return;
          }
          setOptions(
            result.records.map((item) => ({
              value: item.id,
              label: `#${item.id} ${item.title || '（无标题）'}`,
            })),
          );
        } catch {
          if (!cancelled && seq === requestSeqRef.current) {
            setOptions([]);
          }
        } finally {
          if (!cancelled && seq === requestSeqRef.current) {
            setSearching(false);
          }
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [keyword]);

  return (
    <Select
      mode="multiple"
      showSearch
      filterOption={false}
      value={value}
      onChange={(nextValue: number[]) => onChange?.(nextValue)}
      onSearch={(nextKeyword: string) => setKeyword(nextKeyword.trim())}
      options={options}
      loading={searching}
      maxTagCount="responsive"
      placeholder="搜索并选择记忆（可多选，类型不限）"
      notFoundContent={searching ? <Spin size="small" /> : '无匹配记忆'}
      style={{ width: '100%' }}
    />
  );
}

export function MemoryManagementTab(): ReactElement {
  const { token } = theme.useToken();
  const { message: antdMessage, modal: antdModal } = AntApp.useApp();
  const [recordForm] = Form.useForm<MemoryRecordFormValues>();

  // ---------------- 列表状态 ----------------
  const [records, setRecords] = useState<MemoryRecordView[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [typeInput, setTypeInput] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [timeRange, setTimeRange] = useState<[string, string] | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  /** 重置筛选时递增，用于清空非受控 RangePicker 的内部值 */
  const [filterResetKey, setFilterResetKey] = useState(0);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const result = await memoryApi.list({
        type: typeFilter,
        keyword,
        startTime: timeRange?.[0],
        endTime: timeRange?.[1],
        page,
        pageSize,
      });
      if (!result.ok) {
        setLoadError(result.message || '记忆列表加载失败');
        setRecords([]);
        setTotal(0);
        return;
      }
      // 删除后当前页被清空（如删掉末页唯一一条）→ 自动回到第 1 页，避免停在空页
      if (result.records.length === 0 && result.total > 0 && page > 1) {
        setPage(1);
        return;
      }
      setRecords(result.records);
      setTotal(result.total);
    } catch (error) {
      setLoadError(toReadableError(error, '记忆列表加载失败'));
      setRecords([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [typeFilter, keyword, timeRange, page, pageSize]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, reloadTick]);

  /** 列表加载失败走顶部 message：loadError 由空变非空时提示一次（每次加载前先清空） */
  useEffect(() => {
    if (!loadError) {
      return;
    }
    antdMessage.error(`记忆列表加载失败：${loadError}`);
  }, [antdMessage, loadError]);

  const handleTypeFilterChange = useCallback((value: string) => {
    setTypeFilter(value.trim());
    setPage(1);
  }, []);

  const handleKeywordSearch = useCallback((value: string) => {
    setKeyword(value.trim());
    setPage(1);
  }, []);

  const handleTimeRangeChange = useCallback((value: unknown) => {
    const range = value as Array<{ format: (pattern: string) => string } | null> | null;
    const [start, end] = range ?? [];
    setTimeRange(
      start && end
        ? [start.format('YYYY-MM-DD HH:mm:ss'), end.format('YYYY-MM-DD HH:mm:ss')]
        : null,
    );
    setPage(1);
  }, []);

  const handleResetFilters = useCallback(() => {
    setTypeInput('');
    setTypeFilter('');
    setKeywordInput('');
    setKeyword('');
    setTimeRange(null);
    setPage(1);
    setPageSize(DEFAULT_PAGE_SIZE);
    setFilterResetKey((key) => key + 1);
  }, []);

  const hasActiveFilters = Boolean(
    typeFilter || keyword || timeRange,
  );

  // ---------------- 详情状态 ----------------
  const [detail, setDetail] = useState<MemoryRecordView | null>(null);
  const [detailQueryLoading, setDetailQueryLoading] = useState(false);
  /** 关联跳转触发过 memory:query → 关闭详情时刷新列表（目标记忆的最近查询时间已更新） */
  const listDirtyRef = useRef(false);

  const openDetail = useCallback((record: MemoryRecordView) => {
    setDetail(record);
  }, []);

  const closeDetail = useCallback(() => {
    setDetail(null);
    if (listDirtyRef.current) {
      listDirtyRef.current = false;
      setReloadTick((tick) => tick + 1);
    }
  }, []);

  const handleRelatedNodeClick = useCallback(
    async (relatedId: number) => {
      setDetailQueryLoading(true);
      try {
        const result = await memoryApi.query({ ids: [relatedId] });
        if (!result.ok) {
          antdMessage.error(`查询记忆 #${relatedId} 失败：${result.message || '未知错误'}`);
          return;
        }
        listDirtyRef.current = true;
        if (result.missing_ids.includes(relatedId)) {
          antdMessage.warning(`记忆 #${relatedId} 已失效（库中不存在，missing_ids）`);
          return;
        }
        const target = result.records.find((item) => item.id === relatedId);
        if (target) {
          setDetail(target);
        }
      } catch (error) {
        antdMessage.error(`查询记忆 #${relatedId} 失败：${toReadableError(error, '未知错误')}`);
      } finally {
        setDetailQueryLoading(false);
      }
    },
    [antdMessage],
  );

  const handleCopy = useCallback(
    async (text: string, successText: string) => {
      const ok = await copyText(text);
      if (ok) {
        antdMessage.success(successText);
      } else {
        antdMessage.error('复制失败，请手动选择文本复制');
      }
    },
    [antdMessage],
  );

  // ---------------- 删除状态 ----------------
  const [deleteTarget, setDeleteTarget] = useState<MemoryRecordView | null>(null);
  const [deleting, setDeleting] = useState(false);

  /** 打开删除二次确认：只记录待删除对象，弹窗仅用于确认删除对象本身 */
  const openDelete = useCallback((record: MemoryRecordView) => {
    setDeleteTarget(record);
  }, []);

  const closeDelete = useCallback(() => {
    setDeleteTarget(null);
  }, []);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteTarget) {
      return;
    }
    setDeleting(true);
    try {
      const result = await memoryApi.delete({ ids: [deleteTarget.id] });
      if (!result.ok) {
        antdMessage.error(`删除失败：${result.message || '未知错误'}`);
        return;
      }
      const item = result.items.find((entry) => entry.id === deleteTarget.id);
      if (item?.deleted) {
        antdMessage.success(`已删除记忆 #${deleteTarget.id}「${deleteTarget.title}」`);
      } else {
        antdMessage.warning(`记忆 #${deleteTarget.id} 不存在，未执行删除（可能已被删除）`);
      }
      setDeleteTarget(null);
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      antdMessage.error(`删除失败：${toReadableError(error, '未知错误')}`);
    } finally {
      setDeleting(false);
    }
  }, [antdMessage, deleteTarget]);

  // ---------------- 手动录入记忆状态 ----------------
  const [recordOpen, setRecordOpen] = useState(false);
  const [recording, setRecording] = useState(false);

  const openRecordModal = useCallback(() => {
    recordForm.resetFields();
    setRecordOpen(true);
  }, [recordForm]);

  const closeRecordModal = useCallback(() => {
    setRecordOpen(false);
  }, []);

  const handleRecordSubmit = useCallback(async () => {
    let values: MemoryRecordFormValues;
    try {
      values = await recordForm.validateFields();
    } catch (error) {
      // 表单校验错误由 Form.Item 就地展示，不再弹全局错误
      if (typeof error === 'object' && error !== null && 'errorFields' in error) {
        return;
      }
      antdMessage.error(`提交失败：${toReadableError(error, '未知错误')}`);
      return;
    }

    const memories: MemoryRecordInput[] = values.entries.map((entry) => ({
      type: entry.type,
      title: entry.title.trim(),
      content: entry.content.trim(),
      applicable_scenes: entry.applicableScenes.trim(),
      related_ids: Array.isArray(entry.relatedIds) ? entry.relatedIds : [],
    }));
    if (memories.length === 0) {
      antdMessage.warning('至少需要录入 1 条记忆');
      return;
    }

    setRecording(true);
    try {
      const result = await memoryApi.record({ memories });
      if (!result.ok) {
        const position = result.index >= 0 ? `第 ${result.index + 1} 条：` : '';
        antdMessage.error(`${position}${result.message || '记忆记录失败'}（${result.code || 'UNKNOWN'}）`);
        return;
      }
      setRecordOpen(false);
      setPage(1);
      setReloadTick((tick) => tick + 1);
      antdModal.success({
        title: `已记录 ${result.records.length} 条记忆`,
        content: (
          <Flex vertical gap={4}>
            {result.records.map((item) => (
              <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Typography.Text code>#{item.id}</Typography.Text>
                <Tag color={MEMORY_TYPE_TAG_COLOR}>{item.type}</Tag>
                <Typography.Text ellipsis style={{ flex: '1 1 0%', minWidth: 0 }}>
                  {item.title}
                </Typography.Text>
              </div>
            ))}
            <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
              同批记录之间未建立关联（记忆ID为本批新分配，提交前不可知）；需要互相关联时请分两次提交。
            </Typography.Text>
          </Flex>
        ),
      });
    } catch (error) {
      antdMessage.error(`提交失败：${toReadableError(error, '未知错误')}`);
    } finally {
      setRecording(false);
    }
  }, [antdMessage, antdModal, recordForm]);

  // ---------------- 表格列（8 个独立列；列宽用容器百分比，窄抽屉内横向滚动） ----------------
  const columns = useMemo<MemoryTableColumns>(
    () => [
      {
        title: '记忆ID',
        dataIndex: 'id',
        key: 'id',
        width: '8%',
        align: 'center',
        render: (value: number) => (
          <Typography.Text code style={{ whiteSpace: 'nowrap' }}>
            #{value}
          </Typography.Text>
        ),
      },
      {
        title: '记忆类型',
        dataIndex: 'type',
        key: 'type',
        width: '10%',
        render: (value: string) => (
          <Tag color={MEMORY_TYPE_TAG_COLOR}>{value}</Tag>
        ),
      },
      {
        title: '适用场景',
        dataIndex: 'applicable_scenes',
        key: 'applicable_scenes',
        width: '12%',
        ellipsis: true,
        render: (value: string) => value || '—',
      },
      {
        title: '记忆标题',
        dataIndex: 'title',
        key: 'title',
        width: '14%',
        ellipsis: true,
        render: (value: string, record: MemoryRecordView) => (
          <Typography.Link
            ellipsis
            style={{ display: 'block', maxWidth: '100%' }}
            onClick={() => openDetail(record)}
          >
            {value || '（无标题）'}
          </Typography.Link>
        ),
      },
      {
        title: '内容摘要',
        dataIndex: 'content',
        key: 'content',
        width: '13%',
        ellipsis: true,
        render: (value: string) => summarizeContent(value),
      },
      {
        title: '关联记忆',
        dataIndex: 'related_memories',
        key: 'related_memories',
        width: '11%',
        align: 'center',
        render: (value: MemoryRelatedItem[]) => {
          const missingCount = value.filter((item) => !item.title).length;
          return (
            <Tooltip
              title={
                missingCount > 0
                  ? `${value.length} 条关联记忆，其中 ${missingCount} 条已失效`
                  : `${value.length} 条关联记忆`
              }
            >
              <Tag
                color={missingCount > 0 ? 'red' : value.length > 0 ? 'blue' : 'default'}
                style={{ marginInlineEnd: 0, whiteSpace: 'nowrap' }}
              >
                {value.length}
                {missingCount > 0 ? `（${missingCount} 失效）` : ''}
              </Tag>
            </Tooltip>
          );
        },
      },
      {
        title: '创建时间',
        dataIndex: 'created_at',
        key: 'created_at',
        width: '10%',
        render: (value: string) => value || '—',
      },
      {
        title: '操作',
        key: 'actions',
        fixed: 'right',
        width: '9%',
        render: (_value: unknown, record: MemoryRecordView) => (
          <Space size={0}>
            <Tooltip title="详情">
              <Button
                type="text"
                size="small"
                aria-label="查看记忆详情"
                icon={<InfoCircleOutlined />}
                onClick={(event) => {
                  event.stopPropagation();
                  openDetail(record);
                }}
              />
            </Tooltip>
            <Tooltip title="删除">
              <Button
                type="text"
                size="small"
                danger
                aria-label="删除该记忆"
                icon={<DeleteOutlined />}
                onClick={(event) => {
                  event.stopPropagation();
                  openDelete(record);
                }}
              />
            </Tooltip>
          </Space>
        ),
      },
    ],
    [openDelete, openDetail],
  );

  return (
    <Flex vertical gap={12}>
      <Flex justify="space-between" align="center" wrap gap={12}>
        <div>
          <Typography.Title level={5} style={{ marginTop: 0, marginBottom: 0, fontSize: 16, fontWeight: 500 }}>
            记忆管理
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            编排者记忆库：记忆类型为自由文本；默认按「录入时间」从新到旧排列。
          </Typography.Text>
        </div>
        <Flex gap={8} wrap>
          <Button icon={<ReloadOutlined />} onClick={() => setReloadTick((tick) => tick + 1)}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openRecordModal}>
            手动录入记忆
          </Button>
        </Flex>
      </Flex>

      <Row gutter={[8, 8]}>
        <Col xs={24} sm={12}>
          <Input.Search
            allowClear
            placeholder="筛选记忆类型（文本精确匹配）"
            style={{ width: '100%' }}
            value={typeInput}
            onChange={(event) => {
              const nextValue = event.target.value;
              setTypeInput(nextValue);
              if (nextValue.trim() === '') {
                handleTypeFilterChange('');
              }
            }}
            onSearch={handleTypeFilterChange}
            enterButton={<SearchOutlined />}
          />
        </Col>
        <Col xs={24} sm={12}>
          <Input.Search
            allowClear
            placeholder="搜索记忆标题"
            style={{ width: '100%' }}
            value={keywordInput}
            onChange={(event) => setKeywordInput(event.target.value)}
            onSearch={handleKeywordSearch}
            enterButton={<SearchOutlined />}
          />
        </Col>
        <Col xs={24}>
          <Flex align="center" gap={8}>
            <DatePicker.RangePicker
              key={filterResetKey}
              showTime
              format="YYYY-MM-DD HH:mm:ss"
              placeholder={['创建时间起', '创建时间止']}
              onChange={handleTimeRangeChange}
              style={{ flex: '1 1 0%' }}
            />
            <Button type="text" icon={<ReloadOutlined />} onClick={handleResetFilters}>
              重置
            </Button>
          </Flex>
        </Col>
      </Row>

      <Table<MemoryRecordView>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={records}
        loading={{ spinning: loading, delay: 200 }}
        tableLayout="fixed"
        scroll={{ x: '200%' }}
        onRow={(record) => ({
          onClick: () => openDetail(record),
          style: { cursor: 'pointer' },
        })}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          pageSizeOptions: [10, 20, 50],
          showTotal: (count) => `共 ${count} 条`,
          onChange: (nextPage, nextPageSize) => {
            if (nextPageSize !== pageSize) {
              setPageSize(nextPageSize);
              setPage(1);
            } else {
              setPage(nextPage);
            }
          },
        }}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                hasActiveFilters
                  ? '没有符合条件的记忆，试试调整筛选条件或关键字'
                  : '暂无记忆，点击右上角「手动录入记忆」创建第一条'
              }
            />
          ),
        }}
      />

      {/* ---------------- 详情弹框 ---------------- */}
      <Modal
        open={detail !== null}
        onCancel={closeDetail}
        width="min(60vw, 46rem)"
        styles={{ body: { maxHeight: '70vh', overflowY: 'auto' } }}
        title={
          <Space>
            <span>记忆 #{detail?.id}</span>
            {detail ? <Tag color={MEMORY_TYPE_TAG_COLOR}>{detail.type}</Tag> : null}
          </Space>
        }
        footer={
          <Space>
            {detail ? (
              <Button
                danger
                icon={<DeleteOutlined />}
                onClick={() => {
                  const target = detail;
                  closeDetail();
                  openDelete(target);
                }}
              >
                删除该记忆
              </Button>
            ) : null}
            <Button onClick={closeDetail}>关闭</Button>
          </Space>
        }
      >
        {detail ? (
          <Flex vertical gap={12}>
            <Space wrap size={[16, 8]}>
              <Typography.Text type="secondary">创建时间</Typography.Text>
              <Typography.Text>{detail.created_at || '—'}</Typography.Text>
            </Space>

            <div>
              <Typography.Text type="secondary">记忆标题</Typography.Text>
              <div style={{ fontWeight: 600, marginTop: 2 }}>{detail.title || '（无标题）'}</div>
            </div>

            <div>
              <Typography.Text type="secondary">适用场景</Typography.Text>
              <div style={{ marginTop: 2 }}>{detail.applicable_scenes || '—'}</div>
            </div>

            <div>
              <Flex justify="space-between" align="center">
                <Typography.Text type="secondary">记忆内容</Typography.Text>
                <Button
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={() => void handleCopy(detail.content, '已复制记忆内容')}
                >
                  复制内容
                </Button>
              </Flex>
              <div
                style={{
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontFamily: "'Cascadia Mono', Consolas, 'Courier New', monospace",
                  fontSize: 13,
                  lineHeight: 1.6,
                  background: token.colorBgLayout,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  borderRadius: token.borderRadius,
                  padding: 12,
                  maxHeight: '40vh',
                  overflow: 'auto',
                  marginTop: 6,
                }}
              >
                {detail.content || '（无内容）'}
              </div>
            </div>

            <div>
              <Flex align="center" gap={8}>
                <Typography.Text type="secondary">
                  关联记忆（{detail.related_memories.length}）
                </Typography.Text>
                {detailQueryLoading ? <Spin size="small" /> : null}
              </Flex>
              <div style={{ marginTop: 6 }}>
                {detail.related_memories.length === 0 ? (
                  <Typography.Text type="secondary">无关联记忆</Typography.Text>
                ) : (
                  <Flex wrap gap={6}>
                    {detail.related_memories.map((item) => (
                      <Tag
                        key={item.id}
                        color={item.title ? 'blue' : 'red'}
                        style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                        title={`点击查看记忆 #${item.id}`}
                        onClick={() => void handleRelatedNodeClick(item.id)}
                      >
                        #{item.id} {item.title || '已失效（库中不存在）'}
                      </Tag>
                    ))}
                  </Flex>
                )}
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                关联不限制记忆类型方向。点击关联ID可跳转。
              </Typography.Text>
            </div>
          </Flex>
        ) : null}
      </Modal>

      {/* ---------------- 删除二次确认 ---------------- */}
      <Modal
        open={deleteTarget !== null}
        onCancel={closeDelete}
        onOk={() => void handleDeleteConfirm()}
        okText="确认删除"
        width="min(44vw, 32rem)"
        okButtonProps={{ danger: true, loading: deleting }}
        cancelText="取消"
        title="删除记忆"
      >
        {deleteTarget ? (
          <Flex vertical gap={12}>
            <div>
              <Typography.Text code>#{deleteTarget.id}</Typography.Text>
              <Tag color={MEMORY_TYPE_TAG_COLOR} style={{ marginInlineStart: 8 }}>
                {deleteTarget.type}
              </Tag>
              <Typography.Text style={{ marginInlineStart: 8 }}>{deleteTarget.title}</Typography.Text>
            </div>
            <Typography.Text type="secondary">删除后不可恢复。</Typography.Text>
          </Flex>
        ) : null}
      </Modal>

      {/* ---------------- 手动录入记忆（批量） ---------------- */}
      <Modal
        open={recordOpen}
        onCancel={closeRecordModal}
        onOk={() => void handleRecordSubmit()}
        okText="提交记录"
        okButtonProps={{ loading: recording }}
        cancelText="取消"
        width="min(72vw, 56rem)"
        styles={{ body: { maxHeight: '68vh', overflowY: 'auto' } }}
        destroyOnHidden
        title="手动录入记忆（非任务得出）"
      >
        <Flex vertical gap={12}>
          <Flex align="flex-start" gap={6}>
            <InfoCircleOutlined style={{ color: token.colorInfoText, marginTop: 3 }} />
            <Typography.Text type="secondary" style={{ fontSize: 12, lineHeight: 1.6 }}>
              记忆ID由系统批量预分配，同批新建记忆之间无法互相关联；需要互相关联时请分两次提交：先录入被关联方，再用返回的记忆ID建立关联。
            </Typography.Text>
          </Flex>
          <Form<MemoryRecordFormValues>
            form={recordForm}
            layout="vertical"
            initialValues={{ entries: [createEmptyEntry()] }}
          >
            <Form.List name="entries">
              {(fields, { add, remove }) => (
                <>
                  {fields.map((field) => {
                    return (
                      <div
                        key={field.key}
                        style={{
                          border: `1px solid ${token.colorBorderSecondary}`,
                          borderRadius: token.borderRadius,
                          padding: 12,
                          marginBottom: 12,
                          background: token.colorBgContainer,
                        }}
                      >
                        <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
                          <Typography.Text strong>第 {field.name + 1} 条</Typography.Text>
                          {fields.length > 1 ? (
                            <Button
                              type="text"
                              size="small"
                              danger
                              icon={<DeleteOutlined />}
                              onClick={() => remove(field.name)}
                            >
                              移除
                            </Button>
                          ) : null}
                        </Flex>
                        <Form.Item
                          name={[field.name, 'type']}
                          label="记忆类型"
                          rules={[{ required: true, whitespace: true, message: '请输入记忆类型' }]}
                          style={{ marginBottom: 8 }}
                        >
                          <Input placeholder="输入记忆类型（自由文本，不能为空）" />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'title']}
                          label="记忆标题"
                          rules={[
                            { required: true, whitespace: true, message: '记忆标题不能为空' },
                            { max: TITLE_MAX_LENGTH, message: `记忆标题不能超过 ${TITLE_MAX_LENGTH} 字` },
                          ]}
                          style={{ marginBottom: 8 }}
                        >
                          <Input
                            placeholder="标题需包含记忆内容的关键特性，准确、简洁"
                            showCount
                            maxLength={TITLE_MAX_LENGTH}
                          />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'content']}
                          label="记忆内容"
                          rules={[
                            { required: true, whitespace: true, message: '记忆内容不能为空' },
                            { max: CONTENT_MAX_LENGTH, message: `记忆内容不能超过 ${CONTENT_MAX_LENGTH} 字` },
                          ]}
                          style={{ marginBottom: 8 }}
                        >
                          <Input.TextArea
                            rows={3}
                            placeholder="原子级、自包含，禁止任何指代性表述"
                            showCount
                            maxLength={CONTENT_MAX_LENGTH}
                          />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'applicableScenes']}
                          label="适用场景"
                          rules={[
                            { required: true, whitespace: true, message: '适用场景不能为空' },
                            {
                              max: APPLICABLE_SCENES_MAX_LENGTH,
                              message: `适用场景不能超过 ${APPLICABLE_SCENES_MAX_LENGTH} 字`,
                            },
                          ]}
                          style={{ marginBottom: 8 }}
                        >
                          <Input
                            placeholder="写明该记忆适用的场景"
                            showCount
                            maxLength={APPLICABLE_SCENES_MAX_LENGTH}
                          />
                        </Form.Item>
                        <Form.Item
                          name={[field.name, 'relatedIds']}
                          label="关联的记忆ID（可选，类型不限）"
                          extra="可关联任意类型的记忆；可按记忆ID或标题关键字搜索。"
                          style={{ marginBottom: 0 }}
                        >
                          <RelatedMemorySelect />
                        </Form.Item>
                      </div>
                    );
                  })}
                  <Button type="dashed" block icon={<PlusOutlined />} onClick={() => add(createEmptyEntry())}>
                    再添加一条
                  </Button>
                </>
              )}
            </Form.List>
          </Form>
        </Flex>
      </Modal>
    </Flex>
  );
}
