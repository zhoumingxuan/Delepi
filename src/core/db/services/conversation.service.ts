import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { DbService } from './db-service';

import { normalizeUniqueStrings, toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { Conversation } from '../../models/conversation';
import { DEFAULT_CONVERSATION_TITLE } from '../../constants/db-domain';
import {
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import {
  DB_MESSAGE_CONVERSATION_ID_REQUIRED,
  DB_MESSAGE_CONVERSATION_TITLE_REQUIRED,
} from '../../constants/db-message';

/** 会话及其标签集合。 */
export type ConversationWithTags = Conversation & {
  /** 该会话的全部标签，按写入顺序排列。 */
  tags: string[];
};

/** 会话删除结果：已删除、因运行中跳过、会话不存在。 */
export type ConversationDeleteOutcome = 'deleted' | 'running' | 'missing';

/** 会话域数据库服务：会话、会话标签，以及会话聚合根下的子表清理。 */
export class ConversationService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'ConversationService';
  }

  /** 会话列表及其标签聚合（两次读取在同一只读事务内完成）。 */
  public listConversations(): DbResult<ConversationWithTags[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    try
    {
      const read = db.transaction((): ConversationWithTags[] =>
      {
        const rows = db.prepare(`
          SELECT id, title, is_running, created_at, updated_at, model_profile_id
          FROM conversations
          ORDER BY updated_at DESC, created_at DESC
        `).all() as Conversation[];

        const tagRows = db.prepare(`
          SELECT conversation_id, tag FROM conversation_tags ORDER BY id
        `).all() as Array<{ conversation_id: string; tag: string }>;

        const tagsByConversation = new Map<string, string[]>();
        for (const tagRow of tagRows)
        {
          const bucket = tagsByConversation.get(tagRow.conversation_id);
          if (bucket)
          {
            bucket.push(tagRow.tag);
          }
          else
          {
            tagsByConversation.set(tagRow.conversation_id, [tagRow.tag]);
          }
        }

        return rows.map((row) => ({
          ...row,
          tags: tagsByConversation.get(row.id) ?? [],
        }));
      });
      return this.ok(read());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 按会话 id 读取单个会话，不存在时返回 null。 */
  public getConversation(conversationId: string): DbResult<Conversation | null>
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
        SELECT id, title, is_running, created_at, updated_at, model_profile_id
        FROM conversations
        WHERE id = ?
      `).get(conversationId) as Conversation | undefined;
      return this.ok(row ?? null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 判断会话是否存在。 */
  public conversationExists(conversationId: string): DbResult<boolean>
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
    try
    {
      const row = db
        .prepare('SELECT COUNT(1) AS total FROM conversations WHERE id = ?')
        .get(conversationId) as { total: number };
      return this.ok(row.total > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), false);
    }
  }

  /** 新建会话，返回是否新建成功。 */
  public createConversation(
    modelProfileId: string,
    title: string = DEFAULT_CONVERSATION_TITLE,
  ): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const normalizedTitle = title.trim();
    if (!normalizedTitle)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_TITLE_REQUIRED, false);
    }
    try
    {
      const now = new Date().toISOString();
      const conversation: Conversation = {
        id: randomUUID(),
        title: normalizedTitle,
        is_running: 0,
        created_at: now,
        updated_at: now,
        model_profile_id: modelProfileId,
      };
      const result = db.prepare(`
        INSERT INTO conversations (id, title, model_profile_id, is_running, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
      `).run(
        conversation.id,
        conversation.title,
        conversation.model_profile_id,
        conversation.created_at,
        conversation.updated_at,
      );
      if (result.changes !== 1)
      {
        return this.fail(DB_RESULT_CODE_WRITE_FAILED, '新建会话未写入任何行', false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 删除会话及其消息、上下文压缩、标签（同一事务内先删子表再删父表）。 */
  public deleteConversation(
    conversationId: string,
    skipRunningCheck: boolean = false,
  ): DbResult<ConversationDeleteOutcome>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, 'missing');
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, 'missing');
    }
    const skipCheck = skipRunningCheck === true;
    try
    {
      const remove = db.transaction((): ConversationDeleteOutcome =>
      {
        const row = db.prepare('SELECT is_running FROM conversations WHERE id = ?').get(conversationId) as
          | { is_running: number }
          | undefined;
        if (!row)
        {
          return 'missing';
        }
        if (!skipCheck && row.is_running !== 0)
        {
          return 'running';
        }
        db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM context_compressions WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM conversation_tags WHERE conversation_id = ?').run(conversationId);
        db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
        return 'deleted';
      });
      return this.ok(remove.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), 'missing');
    }
  }

  /** 写入会话运行中标记，返回是否写入了会话行。 */
  public setConversationRunning(conversationId: string, isRunning: boolean): DbResult<boolean>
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
    try
    {
      const write = db.transaction((): boolean =>
      {
        const result = db.prepare('UPDATE conversations SET is_running = ? WHERE id = ?').run(
          isRunning ? 1 : 0,
          conversationId,
        );
        return result.changes > 0;
      });
      return this.ok(write.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 仅刷新会话的 updated_at，返回受影响行数。 */
  public touchConversation(conversationId: string): DbResult<number>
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
      const result = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(
        new Date().toISOString(),
        conversationId,
      );
      return this.ok(result.changes);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), 0);
    }
  }

  /** 改写会话标题；bumpUpdatedAt 为 true 时同时刷新 updated_at。 */
  public renameConversationTitle(
    conversationId: string,
    title: string,
    bumpUpdatedAt: boolean,
  ): DbResult<boolean>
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
    const normalizedTitle = title.trim();
    if (!normalizedTitle)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_TITLE_REQUIRED, false);
    }
    try
    {
      const result = bumpUpdatedAt
        ? db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(
            normalizedTitle,
            new Date().toISOString(),
            conversationId,
          )
        : db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(normalizedTitle, conversationId);
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 仅当当前标题仍等于期望标题时改写标题；条件不满足返回 false。 */
  public renameConversationTitleIfUnchanged(
    conversationId: string,
    expectedTitle: string,
    newTitle: string,
    bumpUpdatedAt: boolean,
  ): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '会话 id 与期望标题不能为空', false);
    }
    const normalizedTitle = newTitle.trim();
    if (!normalizedTitle)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_TITLE_REQUIRED, false);
    }
    try
    {
      const result = bumpUpdatedAt
        ? db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND title = ?').run(
            normalizedTitle,
            new Date().toISOString(),
            conversationId,
            expectedTitle,
          )
        : db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND title = ?').run(
            normalizedTitle,
            conversationId,
            expectedTitle,
          );
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 读取会话绑定的模型方案 id，未绑定或会话不存在时返回空串。 */
  public getModelProfileId(conversationId: string): DbResult<string>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, '');
    }
    if (!conversationId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_CONVERSATION_ID_REQUIRED, '');
    }
    try
    {
      const row = db.prepare('SELECT model_profile_id FROM conversations WHERE id = ?').get(conversationId) as
        | { model_profile_id?: string }
        | undefined;
      const value = row?.model_profile_id;
      return this.ok(typeof value === 'string' ? value : '');
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), '');
    }
  }

  /** 写入会话绑定的模型方案 id，会话不存在时返回 false。 */
  public setModelProfileId(conversationId: string, profileId: string): DbResult<boolean>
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
    try
    {
      const result = db
        .prepare('UPDATE conversations SET model_profile_id = ? WHERE id = ?')
        .run(profileId, conversationId);
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 清除指向指定模型方案的全部会话绑定，返回受影响行数。 */
  public clearModelProfileBindings(profileId: string): DbResult<number>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, 0);
    }
    if (!profileId)
    {
      return this.ok(0);
    }
    try
    {
      const result = db
        .prepare("UPDATE conversations SET model_profile_id = '' WHERE model_profile_id = ?")
        .run(profileId);
      return this.ok(result.changes);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), 0);
    }
  }

  /** 列出会话的全部标签，按写入顺序排列。 */
  public listTags(conversationId: string): DbResult<string[]>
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
      const rows = db
        .prepare('SELECT tag FROM conversation_tags WHERE conversation_id = ? ORDER BY id')
        .all(conversationId) as Array<{ tag: string }>;
      return this.ok(rows.map((row) => row.tag));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 追加单个标签，标签已存在时返回 false。 */
  public addTag(conversationId: string, tag: string): DbResult<boolean>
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
    const normalizedTag = tag.trim();
    if (!normalizedTag)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '标签内容不能为空', false);
    }
    try
    {
      const result = db.prepare(`
        INSERT INTO conversation_tags (conversation_id, tag, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(conversation_id, tag) DO NOTHING
      `).run(conversationId, normalizedTag, new Date().toISOString());
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 删除单个标签，标签不存在时返回 false。 */
  public removeTag(conversationId: string, tag: string): DbResult<boolean>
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
    try
    {
      const result = db
        .prepare('DELETE FROM conversation_tags WHERE conversation_id = ? AND tag = ?')
        .run(conversationId, tag);
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 用给定标签整体替换会话标签，返回是否替换成功。 */
  public replaceTags(conversationId: string, tags: readonly string[]): DbResult<boolean>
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
    const normalizedTags = normalizeUniqueStrings(tags);
    try
    {
      const now = new Date().toISOString();
      const rebuild = db.transaction((): boolean =>
      {
        db.prepare('DELETE FROM conversation_tags WHERE conversation_id = ?').run(conversationId);
        this.insertTags(db, conversationId, normalizedTags, now);
        return true;
      });
      return this.ok(rebuild.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 列出没有任何消息的会话 id。 */
  public listEmptyConversationIds(): DbResult<string[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT c.id AS id
        FROM conversations c
        WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
      `).all() as Array<{ id: string }>;
      return this.ok(rows.map((row) => row.id));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 用一条多值 INSERT 写入会话的全部标签，标签为空时不写入。 */
  public insertTags(db: Database.Database, conversationId: string, tags: readonly string[], createdAt: string): void
  {
    if (tags.length === 0)
    {
      return;
    }
    const valuesSql = tags.map(() => '(?, ?, ?)').join(', ');
    const params: string[] = [];
    for (const tag of tags)
    {
      params.push(conversationId, tag, createdAt);
    }
    db.prepare(`
      INSERT INTO conversation_tags (conversation_id, tag, created_at)
      VALUES ${valuesSql}
    `).run(...params);
  }
}
