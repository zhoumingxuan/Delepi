import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { DbService } from './db-service';

import { toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { Message } from '../../models/message';
import {
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_NOT_FOUND,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import {
  DB_MESSAGE_CONVERSATION_ID_REQUIRED,
} from '../../constants/db-message';

/** 消息写入条目：字段取自消息实体，仅 id 允许缺省。 */
export type MessageInsertItem = Pick<Message, 'role' | 'payload_json'> & {
  /** 消息 id，缺省时自动生成。 */
  id?: string;
};

/** 消息域数据库服务：消息读取、单条追加与批量追加。 */
export class MessageService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'MessageService';
  }

  /** 读取会话下一个可用序号（会话不存在时返回 1）。 */
  public getNextSeq(conversationId: string): DbResult<number>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, 0);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, 0);
    }
    try
    {
      const row = db.prepare(`
        SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
        FROM messages
        WHERE conversation_id = ?
      `).get(conversationId) as { next_seq: number };
      return this.ok(row.next_seq);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), 0);
    }
  }

  /** 追加单条消息，并在同一事务内刷新会话 updated_at；返回是否写入成功。 */
  public appendMessage(conversationId: string, input: MessageInsertItem): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, false);
    }
    let conversationMissing = false;
    try
    {
      const write = db.transaction((): boolean =>
      {
        if (!this.conversationExists(db, conversationId))
        {
          conversationMissing = true;
          return false;
        }
        const seqRow = db.prepare(`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
          FROM messages
          WHERE conversation_id = ?
        `).get(conversationId) as { next_seq: number };
        const now = new Date().toISOString();
        const inserted = db.prepare(`
          INSERT INTO messages (id, conversation_id, seq, role, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          typeof input.id === 'string' && input.id ? input.id : randomUUID(),
          conversationId,
          seqRow.next_seq,
          input.role,
          input.payload_json,
          now,
        );
        if (inserted.changes !== 1)
        {
          return false;
        }
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
        return true;
      });
      const written = write.immediate();
      if (conversationMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, '会话不存在，消息写入已放弃', false);
      }
      return this.ok(written);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 批量追加消息：单事务内分配连续序号、单条多值写入并刷新会话 updated_at；返回是否写入成功。 */
  public insertMessages(conversationId: string, inputs: readonly MessageInsertItem[]): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, false);
    }
    if (inputs.length === 0)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '批量插入的消息不能为空', false);
    }
    let conversationMissing = false;
    try
    {
      const write = db.transaction((): boolean =>
      {
        if (!this.conversationExists(db, conversationId))
        {
          conversationMissing = true;
          return false;
        }
        const seqRow = db.prepare(`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
          FROM messages
          WHERE conversation_id = ?
        `).get(conversationId) as { next_seq: number };
        const now = new Date().toISOString();
        const messages: Message[] = inputs.map((input, index) => ({
          id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
          conversation_id: conversationId,
          seq: seqRow.next_seq + index,
          role: input.role,
          payload_json: input.payload_json,
          created_at: now,
        }));

        const valuesSql = messages.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        const params: Array<string | number> = [];
        for (const message of messages)
        {
          params.push(
            message.id,
            message.conversation_id,
            message.seq,
            message.role,
            message.payload_json,
            message.created_at,
          );
        }
        const inserted = db.prepare(`
          INSERT INTO messages (id, conversation_id, seq, role, payload_json, created_at)
          VALUES ${valuesSql}
        `).run(...params);
        if (inserted.changes !== messages.length)
        {
          return false;
        }

        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
        return true;
      });
      const written = write.immediate();
      if (conversationMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, '会话不存在，批量写入已放弃', false);
      }
      return this.ok(written);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 读取会话全部消息，按序号升序排列。 */
  public listMessages(conversationId: string): DbResult<Message[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT id, conversation_id, seq, role, payload_json, created_at
        FROM messages
        WHERE conversation_id = ?
        ORDER BY seq ASC
      `).all(conversationId) as Message[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 读取会话最后一条消息，无消息时返回 null。 */
  public getLastMessage(conversationId: string): DbResult<Message | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, null);
    }
    try
    {
      const row = db.prepare(`
        SELECT id, conversation_id, seq, role, payload_json, created_at
        FROM messages
        WHERE conversation_id = ?
        ORDER BY seq DESC
        LIMIT 1
      `).get(conversationId) as Message | undefined;
      return this.ok(row ?? null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 列出工具消息载荷中引用到的全部执行日志路径。 */
  public listExecutionLogPaths(): DbResult<string[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT payload_json
        FROM messages
        WHERE role = 'tool' AND payload_json LIKE '%execution_log_path%'
      `).all() as Array<{ payload_json: string }>;
      const paths: string[] = [];
      for (const row of rows)
      {
        const logPath = this.readExecutionLogPath(row.payload_json);
        if (logPath)
        {
          paths.push(logPath);
        }
      }
      return this.ok(paths);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 从工具消息载荷文本中提取执行日志路径。 */
  private readExecutionLogPath(payloadJson: string): string
  {
    let payload: unknown;
    try
    {
      payload = JSON.parse(payloadJson);
    }
    catch
    {
      return '';
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    {
      return '';
    }
    const resultText = (payload as { result?: unknown }).result;
    if (typeof resultText !== 'string' || !resultText)
    {
      return '';
    }
    let resultPayload: unknown;
    try
    {
      resultPayload = JSON.parse(resultText);
    }
    catch
    {
      return '';
    }
    if (!resultPayload || typeof resultPayload !== 'object' || Array.isArray(resultPayload))
    {
      return '';
    }
    const currentTaskExecutionResult = (resultPayload as { current_task_execution_result?: unknown })
      .current_task_execution_result;
    if (!currentTaskExecutionResult || typeof currentTaskExecutionResult !== 'object')
    {
      return '';
    }
    const data = (currentTaskExecutionResult as { data?: unknown }).data;
    if (!data || typeof data !== 'object')
    {
      return '';
    }
    const logPath = (data as { execution_log_path?: unknown }).execution_log_path;
    return typeof logPath === 'string' ? logPath : '';
  }

  /** 判断会话在会话表中是否存在。 */
  public conversationExists(db: Database.Database, conversationId: string): boolean
  {
    const row = db
      .prepare('SELECT COUNT(1) AS total FROM conversations WHERE id = ?')
      .get(conversationId) as { total: number };
    return row.total > 0;
  }
}
