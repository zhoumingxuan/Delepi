import { randomUUID } from 'node:crypto';

import { DbService } from './db-service';

import { toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { ContextCompression } from '../../models/context-compression';
import {
  CONTEXT_COMPRESSION_STATUS_COMPLETED,
  CONTEXT_COMPRESSION_STATUS_RUNNING,
} from '../../constants/db-domain';
import {
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_INVALID_STATE,
  DB_RESULT_CODE_NOT_FOUND,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import {
  DB_MESSAGE_COMPRESSION_ID_REQUIRED,
  DB_MESSAGE_CONVERSATION_ID_REQUIRED,
} from '../../constants/db-message';

/** 压缩完成动作的事务内结果分类：已更新。 */
const COMPLETE_OUTCOME_UPDATED = 1;

/** 压缩完成动作的事务内结果分类：记录存在但不在进行中。 */
const COMPLETE_OUTCOME_NOT_RUNNING = 2;

/** 压缩完成动作的事务内结果分类：记录不存在。 */
const COMPLETE_OUTCOME_MISSING = 3;

/** 上下文压缩启动结果。 */
export type ContextCompressionStartResult = {
  /** 同一 max_message_seq 是否已存在完成的压缩记录。 */
  completed_exists: boolean;
  /** 本次启动或复用的进行中压缩记录，已存在完成记录时为 null。 */
  compression: ContextCompression | null;
};

/** 中断态运行时重置结果。 */
export type RuntimeResetOutcome = {
  /** 被复位运行标记的会话行数。 */
  reset_conversations: number;
  /** 被清理的进行中压缩行数。 */
  removed_compressions: number;
};

/** 上下文压缩域数据库服务：压缩记录生命周期与中断态运行时重置。 */
export class ContextCompressionService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'ContextCompressionService';
  }

  /** 读取指定序号之前最新一条已完成的压缩记录。 */
  public getLatestCompleted(
    conversationId: string,
    beforeSeq: number,
  ): DbResult<ContextCompression | null>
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
    if (!Number.isInteger(beforeSeq))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '消息序号必须是整数', null);
    }
    try
    {
      const row = db.prepare(`
        SELECT id, conversation_id, max_message_seq, status, context_text, created_at, finished_at
        FROM context_compressions
        WHERE conversation_id = ? AND status = ? AND max_message_seq < ?
        ORDER BY max_message_seq DESC
        LIMIT 1
      `).get(conversationId, CONTEXT_COMPRESSION_STATUS_COMPLETED, beforeSeq) as
        | ContextCompression
        | undefined;
      return this.ok(row ? this.normalizeCompression(row) : null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 启动压缩：已存在完成记录时不再启动，存在进行中记录时复用该记录并重置内容。 */
  public startCompression(
    conversationId: string,
    maxMessageSeq: number,
  ): DbResult<ContextCompressionStartResult>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, {
        completed_exists: false,
        compression: null,
      });
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, {
        completed_exists: false,
        compression: null,
      });
    }
    if (!Number.isInteger(maxMessageSeq) || maxMessageSeq < 0)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '压缩上界消息序号必须是非负整数', {
        completed_exists: false,
        compression: null,
      });
    }
    try
    {
      const start = db.transaction((): ContextCompressionStartResult =>
      {
        const existing = db.prepare(`
          SELECT id, conversation_id, max_message_seq, status, context_text, created_at, finished_at
          FROM context_compressions
          WHERE conversation_id = ? AND max_message_seq = ?
        `).get(conversationId, maxMessageSeq) as ContextCompression | undefined;

        if (existing && existing.status === CONTEXT_COMPRESSION_STATUS_COMPLETED)
        {
          return { completed_exists: true, compression: null };
        }

        const now = new Date().toISOString();
        if (existing)
        {
          db.prepare(`
            UPDATE context_compressions
            SET status = ?, context_text = ?, created_at = ?, finished_at = NULL
            WHERE id = ?
          `).run(CONTEXT_COMPRESSION_STATUS_RUNNING, '', now, existing.id);
          return {
            completed_exists: false,
            compression: {
              id: existing.id,
              conversation_id: conversationId,
              max_message_seq: maxMessageSeq,
              status: 'running',
              context_text: '',
              created_at: now,
              finished_at: null,
            },
          };
        }

        const compression: ContextCompression = {
          id: randomUUID(),
          conversation_id: conversationId,
          max_message_seq: maxMessageSeq,
          status: 'running',
          context_text: '',
          created_at: now,
          finished_at: null,
        };
        db.prepare(`
          INSERT INTO context_compressions
            (id, conversation_id, max_message_seq, status, context_text, created_at, finished_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
        `).run(
          compression.id,
          compression.conversation_id,
          compression.max_message_seq,
          compression.status,
          compression.context_text,
          compression.created_at,
        );
        return { completed_exists: false, compression };
      });
      return this.ok(start.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), {
        completed_exists: false,
        compression: null,
      });
    }
  }

  /** 把进行中的压缩记录标记为完成；记录不存在或状态不符时返回相应错误码。 */
  public completeCompression(
    conversationId: string,
    compressionId: string,
    contextText: string,
  ): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!conversationId || !compressionId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_COMPRESSION_ID_REQUIRED, false);
    }
    try
    {
      const write = db.transaction((): number =>
      {
        const result = db.prepare(`
          UPDATE context_compressions
          SET status = ?, context_text = ?, finished_at = ?
          WHERE id = ? AND conversation_id = ? AND status = ?
        `).run(
          CONTEXT_COMPRESSION_STATUS_COMPLETED,
          contextText,
          new Date().toISOString(),
          compressionId,
          conversationId,
          CONTEXT_COMPRESSION_STATUS_RUNNING,
        );
        if (result.changes > 0)
        {
          return COMPLETE_OUTCOME_UPDATED;
        }
        const row = db.prepare(`
          SELECT status FROM context_compressions WHERE id = ? AND conversation_id = ?
        `).get(compressionId, conversationId) as { status: string } | undefined;
        if (!row)
        {
          return COMPLETE_OUTCOME_MISSING;
        }
        return COMPLETE_OUTCOME_NOT_RUNNING;
      });
      const outcome = write.immediate();
      if (outcome === COMPLETE_OUTCOME_UPDATED)
      {
        return this.ok(true);
      }
      if (outcome === COMPLETE_OUTCOME_MISSING)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, '压缩记录不存在', false);
      }
      return this.fail(DB_RESULT_CODE_INVALID_STATE, '压缩记录不处于进行中状态', false);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 删除单条压缩记录，记录不存在时返回 false。 */
  public deleteCompression(conversationId: string, compressionId: string): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!conversationId || !compressionId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_COMPRESSION_ID_REQUIRED, false);
    }
    try
    {
      const result = db
        .prepare('DELETE FROM context_compressions WHERE id = ? AND conversation_id = ?')
        .run(compressionId, conversationId);
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 列出会话的全部压缩记录，按压缩上界消息序号升序排列。 */
  public listCompressions(conversationId: string): DbResult<ContextCompression[]>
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
        SELECT id, conversation_id, max_message_seq, status, context_text, created_at, finished_at
        FROM context_compressions
        WHERE conversation_id = ?
        ORDER BY max_message_seq ASC
      `).all(conversationId) as ContextCompression[];
      return this.ok(rows.map((row) => this.normalizeCompression(row)));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 重置中断态：同一事务内清空会话运行标记并删除全部进行中压缩记录。 */
  public resetInterruptedRuntimeState(): DbResult<RuntimeResetOutcome>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, {
        reset_conversations: 0,
        removed_compressions: 0,
      });
    }
    try
    {
      const reset = db.transaction((): RuntimeResetOutcome =>
      {
        const conversations = db.prepare(`
          UPDATE conversations SET is_running = 0 WHERE is_running <> 0
        `).run();
        const compressions = db
          .prepare('DELETE FROM context_compressions WHERE status = ?')
          .run(CONTEXT_COMPRESSION_STATUS_RUNNING);
        return {
          reset_conversations: conversations.changes,
          removed_compressions: compressions.changes,
        };
      });
      return this.ok(reset.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), {
        reset_conversations: 0,
        removed_compressions: 0,
      });
    }
  }

  /** 压缩状态列取值为文本，读取后收敛为两种合法取值。 */
  private normalizeCompression(row: ContextCompression): ContextCompression
  {
    return {
      ...row,
      status: row.status === CONTEXT_COMPRESSION_STATUS_COMPLETED ? 'completed' : 'running',
    };
  }
}
