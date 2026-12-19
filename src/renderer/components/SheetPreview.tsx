import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Pagination, Select } from 'antd';
import { FileExcelOutlined, SearchOutlined } from '@ant-design/icons';
import { columnName, readSheet, readWorkbook, type Cell, type Workbook } from '../lib/sheet-data';

type Quote = (value: string) => void;
const pageSize = 40;

function sheetResult(book: Workbook, index: number) {
  try {
    return { sheet: readSheet(book, index) };
  } catch (error) {
    return { error: error instanceof Error && error.message.includes('请打开原文件') ?
      error.message : '工作表无法预览，请打开原文件' };
  }
}

function SheetRows({ book, index, onQuote }: { book: Workbook; index: number; onQuote?: Quote }) {
  const result = useMemo(() => sheetResult(book, index), [book, index]);
  const grid = useRef<HTMLDivElement>(null);
  const [selection, setActive] = useState<Cell>();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const { rows, located } = useMemo(() => {
    const term = query.trim().toLowerCase();
    const data = result.sheet?.rows ?? [];
    const address = /^([a-z]{1,3})([1-9]\d*)$/.exec(term);
    if (address) {
      const row = data.find(item => item.rowNumber === Number(address[2]));
      const cell = row && Array.from(row.cells.values()).find(c => c.address === term.toUpperCase());
      if (row && cell) return { rows: [row], located: cell };
    }
    const rows = term ? data.filter(row => Array.from(row.cells.values()).some(cell =>
      [cell.display, cell.raw, cell.formula].some(v => v?.toLowerCase().includes(term)))) : data;
    return { rows, located: undefined };
  }, [result, query]);
  const active = selection ?? located;
  useLayoutEffect(() => {
    if (located && !selection) {
      grid.current?.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
  }, [located, selection, query]);

  if (!result.sheet) return <Alert type="warning" title={result.error} />;
  const { columns } = result.sheet;
  const quote = (cell: Cell) => {
    const formula = cell.formula ? '（' + cell.formula + '，' + (cell.missing ? '未计算' : '文件缓存值') + '）' : '';
    const raw = cell.numeric && cell.raw !== cell.display ? '（原值 ' + cell.raw + '）' : '';
    onQuote?.(' ' + book.sheets[index]!.name + '!' + cell.address + '  ' + cell.display + raw + formula);
  };

  return <>
    <div className="sheet-bar">
      <Input allowClear aria-label="查找单元格" placeholder="查找内容或单元格" prefix={<SearchOutlined />}
        value={query} onChange={e => { setQuery(e.target.value); setPage(1); setActive(undefined); }} />
      <span>{rows.length} 行</span>
      {rows.length > pageSize && <Pagination simple size="small" current={page} pageSize={pageSize}
        showSizeChanger={false} total={rows.length} onChange={n => { setPage(n); setActive(undefined); }} />}
    </div>
    <div className="cell-bar">
      {active ? <>
        <strong>{active.address}</strong>
        <span className="cell-value" title={active.raw}>{active.display}</span>
        {active.numeric && active.raw !== active.display && <small>原值 {active.raw}</small>}
        {active.formula && <code title={active.formula}>{active.formula}</code>}
        {onQuote && <Button size="small" type="primary" onClick={() => quote(active)}>引用单元格</Button>}
      </> : <span>{onQuote ? '点选单元格查看原值或引用到草稿' : '选择单元格查看原值'}</span>}
    </div>
    <div className="sheet-scroll" ref={grid} key={page + ':' + query}>
      {rows.length ? <table aria-label={book.sheets[index]!.name}>
        <thead><tr><th />{columns.map(n => <th key={n} scope="col">{columnName(n)}</th>)}</tr></thead>
        <tbody>{rows.slice((page - 1) * pageSize, page * pageSize).map(row =>
          <tr key={row.rowNumber}><th scope="row">{row.rowNumber}</th>
            {columns.map(n => {
              const cell = row.cells.get(n);
              return <td key={n}>{cell && <button type="button" data-address={cell.address}
                aria-label={cell.address + ' ' + cell.display} aria-pressed={cell === active}
                data-number={cell.numeric} data-missing={cell.missing} title={cell.display}
                onClick={() => setActive(cell)}>{cell.display}</button>}</td>;
            })}
          </tr>)}</tbody>
      </table> : <div className="empty-sheet">{query ? '未找到匹配的行' : '此工作表没有可显示的数据'}</div>}
    </div>
  </>;
}

export default function SheetPreview({ data, onQuote }: { data: ArrayBuffer; onQuote?: Quote }) {
  const book = useMemo(() => {
    try { return readWorkbook(data); } catch { return null; }
  }, [data]);
  const [index, setIndex] = useState(0);
  if (!book) return <Alert type="warning" title="工作簿过大或无法读取，请打开原文件" />;
  return <div className="sheet-preview">
    <div className="sheet-title">
      <FileExcelOutlined />
      <Select aria-label="选择工作表" value={index} onChange={setIndex}
        options={book.sheets.map((s, i) => ({ label: s.name, value: i }))} />
      <small>只读 · 公式显示已保存的结果</small>
    </div>
    <SheetRows key={index} book={book} index={index} onQuote={onQuote} />
  </div>;
}
