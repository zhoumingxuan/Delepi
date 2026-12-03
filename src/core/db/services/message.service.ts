import { randomUUID } from 'node:crypto';

import { DbService } from './db-service';

import { isJsonText, toErrorMessage } from '../../common/until';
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

/** 批量写入的消息条目：字段取自消息实体，仅 id 允许缺省。 */
export type MessageInsertItem = Pick<Message, 'role' | 'payload_json'> & {
  /** 消息 id，缺省时自动生成。 */
  id?: string;
};

/** 单条多值 INSERT 语句承载的最大行数（每行 6 个绑定参数）。 */
const ROWS_PER_MULTI_INSERT = 400;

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

  /** 追加单条消息，并在同一事务内刷新会话 updated_at。 */
  public appendMessage(
    conversationId: string,
    role: Message['role'],
    payloadJson: string,
    messageId?: string,
  ): DbResult<Message | null>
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
    if (typeof payloadJson !== 'string' || !isJsonText(payloadJson))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '消息载荷必须是合法的 JSON 文本', null);
    }
    let conversationMissing = false;
    try
    {
      const write = db.transaction((): Message | null =>
      {
        const seqRow = db.prepare(`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
          FROM messages
          WHERE conversation_id = ?
        `).get(conversationId) as { next_seq: number };
        const now = new Date().toISOString();
        const message: Message = {
          id: typeof messageId === 'string' && messageId ? messageId : randomUUID(),
          conversation_id: conversationId,
          seq: seqRow.next_seq,
          role,
          payload_json: payloadJson,
          created_at: now,
        };
        const inserted = db.prepare(`
          INSERT INTO messages (id, conversation_id, seq, role, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          message.id,
          message.conversation_id,
          message.seq,
          message.role,
          message.payload_json,
          message.created_at,
        );
        if (inserted.changes !== 1)
        {
          throw new Error('消息未写入任何行');
        }
        const touched = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
        if (touched.changes === 0)
        {
          conversationMissing = true;
          throw new Error('会话不存在，消息写入已回滚');
        }
        return message;
      });
      return this.ok(write.immediate());
    }
    catch (error)
    {
      if (conversationMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), null);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), null);
    }
  }

  /** 批量追加消息：单事务内分配连续序号、分段多值写入并刷新会话 updated_at。 */
  public insertMessages(conversationId: string, inputs: readonly MessageInsertItem[]): DbResult<Message[]>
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
    if (inputs.length === 0)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '批量插入的消息不能为空', []);
    }
    for (let index = 0; index < inputs.length; index += 1)
    {
      const input = inputs[index];
      if (typeof input.payload_json !== 'string' || !isJsonText(input.payload_json))
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条消息的载荷不是合法 JSON 文本`, []);
      }
    }
    let conversationMissing = false;
    try
    {
      const write = db.transaction((): Message[] =>
      {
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

        for (let offset = 0; offset < messages.length; offset += ROWS_PER_MULTI_INSERT)
        {
          const chunk = messages.slice(offset, offset + ROWS_PER_MULTI_INSERT);
          const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
          const params: Array<string | number> = [];
          for (const message of chunk)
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
          if (inserted.changes !== chunk.length)
          {
            throw new Error(`批量插入写入行数不符：期望 ${chunk.length} 行，实际 ${inserted.changes} 行`);
          }
        }

        const touched = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
        if (touched.changes === 0)
        {
          conversationMissing = true;
          throw new Error('会话不存在，批量写入已回滚');
        }
        return messages;
      });
      return this.ok(write.immediate());
    }
    catch (error)
    {
      if (conversationMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), []);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), []);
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
}
