import { DbService } from './db-service';

import { normalizeUniqueStrings, toErrorMessage } from '../../common/until';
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
  DB_MESSAGE_TEAM_MEMBER_SKILL_TAGS_INVALID,
} from '../../constants/db-message';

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

  /** 新增成员及其技能标签，昵称重复时返回冲突错误码。 */
  public createMember(
    nickname: TeamMember['nickname'],
    roleType: TeamMember['role_type'],
    profession: TeamMember['profession'] = null,
    duty: TeamMember['duty'] = null,
    isMultiTaskParallel: boolean = true,
    status: TeamMember['status'] = 1,
    skillTags: readonly string[] = [],
  ): DbResult<TeamMember | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    let duplicated = false;
    try
    {
      const memberNickname = this.normalizeNickname(nickname);
      if (roleType === null || !Number.isInteger(roleType) || roleType < 1 || roleType > 5)
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_ROLE_TYPE_INVALID, null);
      }
      const memberProfession = this.normalizeOptionalText(profession);
      const memberDuty = this.normalizeOptionalText(duty);
      const parallelFlag = isMultiTaskParallel !== false;
      const memberStatus = typeof status === 'number' && Number.isInteger(status) ? status : 1;
      const normalizedTags = this.normalizeSkillTags(skillTags);

      const create = db.transaction((): TeamMember | undefined =>
      {
        const existing = db
          .prepare('SELECT nickname FROM team_members WHERE nickname = ? LIMIT 1')
          .get(memberNickname) as { nickname: string | null } | undefined;
        if (existing)
        {
          duplicated = true;
          throw new Error(`人员昵称「${memberNickname}」已存在`);
        }
        db.prepare(`
          INSERT INTO team_members (nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
        `).run(memberNickname, roleType, memberProfession, memberDuty, parallelFlag ? 1 : 0, memberStatus);
        const insertSkill = db.prepare(`
          INSERT INTO team_member_skills (nickname, skill_tag, created_at)
          VALUES (?, ?, datetime('now','localtime'))
        `);
        for (const tag of normalizedTags)
        {
          insertSkill.run(memberNickname, tag);
        }
        return db.prepare(`
          SELECT nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at
          FROM team_members
          WHERE nickname = ?
          ORDER BY rowid ASC
          LIMIT 1
        `).get(memberNickname) as TeamMember | undefined;
      });

      const row = create.immediate();
      if (!row)
      {
        return this.fail(DB_RESULT_CODE_WRITE_FAILED, '人员新增后回读失败', null);
      }
      return this.ok(this.normalizeMember(row));
    }
    catch (error)
    {
      if (duplicated)
      {
        return this.fail(DB_RESULT_CODE_CONFLICT, toErrorMessage(error), null);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), null);
    }
  }

  /** 修改成员及其技能标签；skillTags 缺省时沿用既有标签集合。 */
  public updateMember(
    originalNickname: string,
    nickname: TeamMember['nickname'],
    roleType: TeamMember['role_type'],
    profession: TeamMember['profession'] = null,
    duty: TeamMember['duty'] = null,
    isMultiTaskParallel: boolean = true,
    status: TeamMember['status'] = 1,
    skillTags?: readonly string[],
  ): DbResult<TeamMember | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    const sourceNickname = originalNickname.trim();
    if (!sourceNickname)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '待修改人员的原昵称不能为空', null);
    }
    let missing = false;
    let duplicated = false;
    try
    {
      const memberNickname = this.normalizeNickname(nickname);
      if (roleType === null || !Number.isInteger(roleType) || roleType < 1 || roleType > 5)
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_ROLE_TYPE_INVALID, null);
      }
      const memberProfession = this.normalizeOptionalText(profession);
      const memberDuty = this.normalizeOptionalText(duty);
      const parallelFlag = isMultiTaskParallel !== false;
      const memberStatus = typeof status === 'number' && Number.isInteger(status) ? status : 1;
      const skillTagsProvided = Array.isArray(skillTags);
      const providedTags = skillTagsProvided ? this.normalizeSkillTags(skillTags) : [];

      const update = db.transaction((): TeamMember | undefined =>
      {
        const current = db
          .prepare('SELECT nickname FROM team_members WHERE nickname = ? LIMIT 1')
          .get(sourceNickname) as { nickname: string | null } | undefined;
        if (!current)
        {
          missing = true;
          throw new Error(`人员「${sourceNickname}」不存在`);
        }
        const renaming = memberNickname !== sourceNickname;
        if (renaming)
        {
          const conflict = db
            .prepare('SELECT nickname FROM team_members WHERE nickname = ? LIMIT 1')
            .get(memberNickname) as { nickname: string | null } | undefined;
          if (conflict)
          {
            duplicated = true;
            throw new Error(`人员昵称「${memberNickname}」已存在`);
          }
        }

        db.prepare(`
          UPDATE team_members
          SET nickname = ?, role_type = ?, profession = ?, duty = ?, is_multi_task_parallel = ?, status = ?, updated_at = datetime('now','localtime')
          WHERE nickname = ?
        `).run(
          memberNickname,
          roleType,
          memberProfession,
          memberDuty,
          parallelFlag ? 1 : 0,
          memberStatus,
          sourceNickname,
        );

        const effectiveTags = skillTagsProvided
          ? providedTags
          : (db.prepare(`
              SELECT skill_tag
              FROM team_member_skills
              WHERE nickname = ?
              ORDER BY created_at ASC, rowid ASC
            `).all(sourceNickname) as Array<{ skill_tag: string | null }>)
              .map((row) => (typeof row.skill_tag === 'string' ? row.skill_tag : ''))
              .filter((tag) => tag !== '');

        db.prepare('DELETE FROM team_member_skills WHERE nickname = ?').run(sourceNickname);
        if (renaming)
        {
          db.prepare('DELETE FROM team_member_skills WHERE nickname = ?').run(memberNickname);
        }
        const insertSkill = db.prepare(`
          INSERT INTO team_member_skills (nickname, skill_tag, created_at)
          VALUES (?, ?, datetime('now','localtime'))
        `);
        for (const tag of effectiveTags)
        {
          insertSkill.run(memberNickname, tag);
        }

        return db.prepare(`
          SELECT nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at
          FROM team_members
          WHERE nickname = ?
          ORDER BY rowid ASC
          LIMIT 1
        `).get(memberNickname) as TeamMember | undefined;
      });

      const row = update.immediate();
      if (!row)
      {
        return this.fail(DB_RESULT_CODE_WRITE_FAILED, '人员修改后回读失败', null);
      }
      return this.ok(this.normalizeMember(row));
    }
    catch (error)
    {
      if (missing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), null);
      }
      if (duplicated)
      {
        return this.fail(DB_RESULT_CODE_CONFLICT, toErrorMessage(error), null);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), null);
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
    let missing = false;
    try
    {
      const remove = db.transaction((): number =>
      {
        const existing = db
          .prepare('SELECT nickname FROM team_members WHERE nickname = ? LIMIT 1')
          .get(target) as { nickname: string | null } | undefined;
        if (!existing)
        {
          missing = true;
          throw new Error(`人员「${target}」不存在`);
        }
        const removed = db.prepare('DELETE FROM team_members WHERE nickname = ?').run(target);
        db.prepare('DELETE FROM team_member_skills WHERE nickname = ?').run(target);
        return removed.changes;
      });
      const changes = remove.immediate();
      return this.ok(changes > 0);
    }
    catch (error)
    {
      if (missing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), false);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 用给定标签整体替换成员技能：同一事务内先删后写，成员不存在时返回相应错误码。 */
  public replaceMemberSkills(nickname: string, tags: readonly string[]): DbResult<TeamMemberSkill[]>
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
    if (!Array.isArray(tags))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_TEAM_MEMBER_SKILL_TAGS_INVALID, []);
    }
    let normalizedTags: string[];
    try
    {
      normalizedTags = this.normalizeSkillTags(tags);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, toErrorMessage(error), []);
    }
    let missing = false;
    try
    {
      const rebuild = db.transaction((): TeamMemberSkill[] =>
      {
        const existing = db
          .prepare('SELECT nickname FROM team_members WHERE nickname = ? LIMIT 1')
          .get(target) as { nickname: string | null } | undefined;
        if (!existing)
        {
          missing = true;
          throw new Error(`人员「${target}」不存在`);
        }
        db.prepare('DELETE FROM team_member_skills WHERE nickname = ?').run(target);
        const insertSkill = db.prepare(`
          INSERT INTO team_member_skills (nickname, skill_tag, created_at)
          VALUES (?, ?, datetime('now','localtime'))
        `);
        for (const tag of normalizedTags)
        {
          insertSkill.run(target, tag);
        }
        return db.prepare(`
          SELECT nickname, skill_tag, created_at
          FROM team_member_skills
          WHERE nickname = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(target) as TeamMemberSkill[];
      });
      return this.ok(rebuild.immediate());
    }
    catch (error)
    {
      if (missing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), []);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), []);
    }
  }

  /** 昵称归一：去空白后必须非空。 */
  private normalizeNickname(value: TeamMember['nickname']): string
  {
    const nickname = value === null ? '' : value.trim();
    if (!nickname)
    {
      throw new Error(DB_MESSAGE_TEAM_MEMBER_NICKNAME_REQUIRED);
    }
    return nickname;
  }

  /** 可选文本归一：去空白后为空即视为无值。 */
  private normalizeOptionalText(value: TeamMember['profession']): string | null
  {
    if (value === null)
    {
      return null;
    }
    const text = value.trim();
    return text ? text : null;
  }

  /** 并行标记列可为空，读取后收敛为默认值。 */
  private normalizeMember(row: TeamMember): TeamMember
  {
    return {
      ...row,
      is_multi_task_parallel: typeof row.is_multi_task_parallel === 'number' ? row.is_multi_task_parallel : 1,
    };
  }

  /** 技能标签归一：校验取值类型后去空白、丢弃空串并去重。 */
  private normalizeSkillTags(value: unknown): string[]
  {
    if (value === null || value === undefined)
    {
      return [];
    }
    if (!Array.isArray(value))
    {
      throw new Error(DB_MESSAGE_TEAM_MEMBER_SKILL_TAGS_INVALID);
    }
    for (const item of value)
    {
      if (typeof item !== 'string')
      {
        throw new Error(DB_MESSAGE_TEAM_MEMBER_SKILL_TAGS_INVALID);
      }
    }
    return normalizeUniqueStrings(value);
  }
}
