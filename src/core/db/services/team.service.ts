import type Database from 'better-sqlite3';

import { DbService } from './db-service';

import { toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { TeamMember } from '../../models/team-member';
import type { TeamMemberSkill } from '../../models/team-member-skill';
import {
  DB_RESULT_CODE_CONFLICT,
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_NOT_FOUND,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import {
  DB_MESSAGE_TEAM_MEMBER_NICKNAME_REQUIRED,
  DB_MESSAGE_TEAM_MEMBER_ROLE_TYPE_INVALID,
} from '../../constants/db-message';

/** 成员改名的事务内结果分类。 */
type MemberRenameOutcome = 'renamed' | 'unchanged' | 'missing' | 'conflict';

/** 成员写入信息：取自成员实体的可写字段，并额外承载不属于实体的技能标签集合。 */
export type TeamMemberInput = Omit<TeamMember, 'created_at' | 'updated_at' | 'nickname'> & {
  /** 成员昵称，成员表与技能表的定位键，写入前去除首尾空白。 */
  nickname: string;
  /** 成员技能标签，对应 team_member_skills 表的行记录；缺省时不写入技能标签。 */
  skillTags?: readonly string[];
};

/** 团队域数据库服务：团队成员与其基础技能标签。 */
export class TeamService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'TeamService';
  }

  /** 人员列表，keyword 命中昵称或职业时保留；关键字为空返回全部成员。 */
  public listMembers(keyword?: string): DbResult<TeamMember[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    const rawKeyword = typeof keyword === 'string' ? keyword.trim() : '';
    const whereSql = rawKeyword ? "WHERE (nickname LIKE ? ESCAPE '\\' OR profession LIKE ? ESCAPE '\\')" : '';
    const params = rawKeyword
      ? [`%${this.escapeLikePattern(rawKeyword)}%`, `%${this.escapeLikePattern(rawKeyword)}%`]
      : [];
    try
    {
      const rows = db.prepare(`
        SELECT nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at
        FROM team_members
        ${whereSql}
        ORDER BY created_at ASC, rowid ASC
      `).all(...params) as TeamMember[];
      return this.ok(rows.map((row) => this.normalizeMember(row)));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 启用状态的人员列表，status 为 1 或空值视为启用。 */
  public listEnabledMembers(): DbResult<TeamMember[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at
        FROM team_members
        WHERE status = 1 OR status IS NULL
        ORDER BY created_at ASC, nickname ASC
      `).all() as TeamMember[];
      return this.ok(rows.map((row) => this.normalizeMember(row)));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 按昵称读取单个成员，不存在时返回 null。 */
  public getMember(nickname: string): DbResult<TeamMember | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    const target = nickname.trim();
    if (!target)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_NICKNAME_REQUIRED, null);
    }
    try
    {
      const row = db.prepare(`
        SELECT nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at
        FROM team_members
        WHERE nickname = ?
        ORDER BY rowid ASC
        LIMIT 1
      `).get(target) as TeamMember | undefined;
      return this.ok(row ? this.normalizeMember(row) : null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 列出指定成员绑定的基础技能标签，按写入顺序排列。 */
  public listMemberSkills(nickname: string): DbResult<TeamMemberSkill[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    const target = nickname.trim();
    if (!target)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_NICKNAME_REQUIRED, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT nickname, skill_tag, created_at
        FROM team_member_skills
        WHERE nickname = ?
        ORDER BY created_at ASC, rowid ASC
      `).all(target) as TeamMemberSkill[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 新增成员及其技能标签，昵称重复时返回冲突错误码；返回是否新增成功。 */
  public createMember(member: TeamMemberInput): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const memberNickname = member.nickname.trim();
    if (
      member.role_type === null ||
      !Number.isInteger(member.role_type) ||
      member.role_type < 1 ||
      member.role_type > 5
    )
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_ROLE_TYPE_INVALID, false);
    }
    try
    {
      const create = db.transaction((): boolean =>
      {
        if (this.memberExists(db, memberNickname))
        {
          return false;
        }
        db.prepare(`
          INSERT INTO team_members (nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
        `).run(
          memberNickname,
          member.role_type,
          member.profession,
          member.duty,
          member.is_multi_task_parallel,
          member.status,
        );
        this.insertMemberSkills(db, memberNickname, member.skillTags ?? []);
        return true;
      });

      if (!create.immediate())
      {
        return this.fail(DB_RESULT_CODE_CONFLICT, `人员昵称「${memberNickname}」已存在`, false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 成员改名：只改昵称，并把 team_member_skills 的技能行随昵称迁移；返回是否改名成功。 */
  public renameMember(originalNickname: string, member: Pick<TeamMemberInput, 'nickname'>): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const sourceNickname = originalNickname.trim();
    if (!sourceNickname)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '待修改人员的原昵称不能为空', false);
    }
    const targetNickname = member.nickname.trim();
    try
    {
      const rename = db.transaction((): MemberRenameOutcome =>
      {
        if (!this.memberExists(db, sourceNickname))
        {
          return 'missing';
        }
        if (sourceNickname === targetNickname)
        {
          return 'unchanged';
        }
        if (this.memberExists(db, targetNickname))
        {
          return 'conflict';
        }
        const skillTags = (db.prepare(`
          SELECT skill_tag
          FROM team_member_skills
          WHERE nickname = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(sourceNickname) as Array<{ skill_tag: string | null }>)
          .map((row) => (typeof row.skill_tag === 'string' ? row.skill_tag : ''))
          .filter((tag) => tag !== '');
        db.prepare(`
          UPDATE team_members
          SET nickname = ?, updated_at = datetime('now','localtime')
          WHERE nickname = ?
        `).run(targetNickname, sourceNickname);
        this.deleteMemberSkills(db, sourceNickname);
        this.saveMemberSkills(db, targetNickname, skillTags);
        return 'renamed';
      });

      const outcome = rename.immediate();
      if (outcome === 'missing')
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, `人员「${sourceNickname}」不存在`, false);
      }
      if (outcome === 'conflict')
      {
        return this.fail(DB_RESULT_CODE_CONFLICT, `人员昵称「${targetNickname}」已存在`, false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 更新成员除昵称以外的字段与技能标签；skillTags 缺省时沿用既有标签集合；返回是否更新成功。 */
  public updateMember(originalNickname: string, changes: Omit<TeamMemberInput, 'nickname'>): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const sourceNickname = originalNickname.trim();
    if (!sourceNickname)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '待修改人员的原昵称不能为空', false);
    }
    if (
      changes.role_type === null ||
      !Number.isInteger(changes.role_type) ||
      changes.role_type < 1 ||
      changes.role_type > 5
    )
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_ROLE_TYPE_INVALID, false);
    }
    try
    {
      const update = db.transaction((): boolean =>
      {
        if (!this.memberExists(db, sourceNickname))
        {
          return false;
        }
        db.prepare(`
          UPDATE team_members
          SET role_type = ?, profession = ?, duty = ?, is_multi_task_parallel = ?, status = ?, updated_at = datetime('now','localtime')
          WHERE nickname = ?
        `).run(
          changes.role_type,
          changes.profession,
          changes.duty,
          changes.is_multi_task_parallel,
          changes.status,
          sourceNickname,
        );
        if (changes.skillTags !== undefined)
        {
          this.saveMemberSkills(db, sourceNickname, changes.skillTags);
        }
        return true;
      });

      if (!update.immediate())
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, `人员「${sourceNickname}」不存在`, false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 删除成员及其全部技能标签，成员不存在时返回相应错误码。 */
  public deleteMember(nickname: string): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const target = nickname.trim();
    if (!target)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '待删除人员的昵称不能为空', false);
    }
    try
    {
      const remove = db.transaction((): boolean =>
      {
        if (!this.memberExists(db, target))
        {
          return false;
        }
        db.prepare('DELETE FROM team_members WHERE nickname = ?').run(target);
        this.deleteMemberSkills(db, target);
        return true;
      });
      if (!remove.immediate())
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, `人员「${target}」不存在`, false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 用给定标签整体替换成员技能：同一事务内先删后写，成员不存在时返回相应错误码；返回是否替换成功。 */
  public replaceMemberSkills(nickname: string, tags: readonly string[]): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    const target = nickname.trim();
    if (!target)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_NICKNAME_REQUIRED, false);
    }
    try
    {
      const rebuild = db.transaction((): boolean =>
      {
        if (!this.memberExists(db, target))
        {
          return false;
        }
        this.saveMemberSkills(db, target, tags);
        return true;
      });
      if (!rebuild.immediate())
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, `人员「${target}」不存在`, false);
      }
      return this.ok(true);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 并行标记列可为空，读取后收敛为默认值。 */
  private normalizeMember(row: TeamMember): TeamMember
  {
    return {
      ...row,
      is_multi_task_parallel: typeof row.is_multi_task_parallel === 'number' ? row.is_multi_task_parallel : 1,
    };
  }

  /** 判断成员昵称在团队成员表中是否存在。 */
  public memberExists(db: Database.Database, nickname: string): boolean
  {
    const row = db
      .prepare('SELECT COUNT(1) AS total FROM team_members WHERE nickname = ?')
      .get(nickname) as { total: number };
    return row.total > 0;
  }

  /** 删除成员的全部技能标签行（多行关联整体删除）。 */
  public deleteMemberSkills(db: Database.Database, nickname: string): void
  {
    db.prepare('DELETE FROM team_member_skills WHERE nickname = ?').run(nickname);
  }

  /** 整体替换成员技能标签：先删后插，供技能替换、改名迁移与字段更新复用。 */
  public saveMemberSkills(db: Database.Database, nickname: string, tags: readonly string[]): void
  {
    this.deleteMemberSkills(db, nickname);
    this.insertMemberSkills(db, nickname, tags);
  }

  /** 用一条多值 INSERT 写入成员的全部技能标签，标签为空时不写入。 */
  public insertMemberSkills(db: Database.Database, nickname: string, tags: readonly string[]): void
  {
    if (tags.length === 0)
    {
      return;
    }
    const valuesSql = tags.map(() => "(?, ?, datetime('now','localtime'))").join(', ');
    const params: string[] = [];
    for (const tag of tags)
    {
      params.push(nickname, tag);
    }
    db.prepare(`
      INSERT INTO team_member_skills (nickname, skill_tag, created_at)
      VALUES ${valuesSql}
    `).run(...params);
  }
}
