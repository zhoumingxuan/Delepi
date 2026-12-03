import { randomUUID } from 'node:crypto';

import { DbService } from './db-service';

import { isJsonText, toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { AgentConfigSln } from '../../models/agent-config-sln';
import {
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_NOT_FOUND,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import { DB_MESSAGE_AGENT_CONFIG_SLN_ID_REQUIRED } from '../../constants/db-message';

/** 配置方案域数据库服务。 */
export class AgentConfigService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'AgentConfigService';
  }

  /** 列出配置方案，可按方案类型过滤。 */
  public listSolutions(slnType?: AgentConfigSln['sln_type']): DbResult<AgentConfigSln[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    try
    {
      const rows = (slnType === undefined
        ? db.prepare(`
            SELECT id, sln_name, sln_type, sln_json_data, create_time, update_time
            FROM agent_config_sln
            ORDER BY update_time DESC, id ASC
          `).all()
        : db.prepare(`
            SELECT id, sln_name, sln_type, sln_json_data, create_time, update_time
            FROM agent_config_sln
            WHERE sln_type = ?
            ORDER BY update_time DESC, id ASC
          `).all(slnType)) as AgentConfigSln[];
      return this.ok(rows.map((row) => this.normalizeSolution(row)));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 按方案 id 读取单个配置方案，不存在时返回 null。 */
  public getSolution(slnId: string): DbResult<AgentConfigSln | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    if (!slnId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_AGENT_CONFIG_SLN_ID_REQUIRED, null);
    }
    try
    {
      const row = db.prepare(`
        SELECT id, sln_name, sln_type, sln_json_data, create_time, update_time
        FROM agent_config_sln
        WHERE id = ?
      `).get(slnId) as AgentConfigSln | undefined;
      return this.ok(row ? this.normalizeSolution(row) : null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 新增配置方案，入参非法时返回入参错误码。 */
  public createSolution(
    slnName: string,
    slnType: AgentConfigSln['sln_type'],
    slnJsonData: string,
  ): DbResult<AgentConfigSln | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    const invalid = this.validateInput(slnName, slnJsonData);
    if (invalid)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, invalid, null);
    }
    try
    {
      const slnId = randomUUID();
      db.prepare(`
        INSERT INTO agent_config_sln (id, sln_name, sln_type, sln_json_data)
        VALUES (?, ?, ?, ?)
      `).run(slnId, slnName.trim(), slnType, slnJsonData);
      const row = db.prepare(`
        SELECT id, sln_name, sln_type, sln_json_data, create_time, update_time
        FROM agent_config_sln
        WHERE id = ?
      `).get(slnId) as AgentConfigSln | undefined;
      if (!row)
      {
        return this.fail(DB_RESULT_CODE_WRITE_FAILED, '配置方案新增后回读失败', null);
      }
      return this.ok(this.normalizeSolution(row));
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), null);
    }
  }

  /** 按方案 id 覆盖方案名称、类型与数据，方案不存在时返回相应错误码。 */
  public updateSolution(
    slnId: string,
    slnName: string,
    slnType: AgentConfigSln['sln_type'],
    slnJsonData: string,
  ): DbResult<AgentConfigSln | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    if (!slnId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_AGENT_CONFIG_SLN_ID_REQUIRED, null);
    }
    const invalid = this.validateInput(slnName, slnJsonData);
    if (invalid)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, invalid, null);
    }
    try
    {
      const result = db.prepare(`
        UPDATE agent_config_sln
        SET sln_name = ?, sln_type = ?, sln_json_data = ?, update_time = datetime('now','localtime')
        WHERE id = ?
      `).run(slnName.trim(), slnType, slnJsonData, slnId);
      if (result.changes === 0)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, '配置方案不存在', null);
      }
      const row = db.prepare(`
        SELECT id, sln_name, sln_type, sln_json_data, create_time, update_time
        FROM agent_config_sln
        WHERE id = ?
      `).get(slnId) as AgentConfigSln | undefined;
      return this.ok(row ? this.normalizeSolution(row) : null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), null);
    }
  }

  /** 删除配置方案，方案不存在时返回 false。 */
  public deleteSolution(slnId: string): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!slnId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_AGENT_CONFIG_SLN_ID_REQUIRED, false);
    }
    try
    {
      const remove = db.transaction((): boolean =>
      {
        db
          .prepare("UPDATE conversations SET model_profile_id = '' WHERE model_profile_id = ?")
          .run(slnId);
        const result = db.prepare('DELETE FROM agent_config_sln WHERE id = ?').run(slnId);
        return result.changes > 0;
      });
      return this.ok(remove.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 方案类型列取值为整数，读取后收敛为 1 或 2。 */
  private normalizeSolution(row: AgentConfigSln): AgentConfigSln
  {
    return {
      ...row,
      sln_type: row.sln_type === 2 ? 2 : 1,
    };
  }

  /** 校验方案入参，合法时返回空串。 */
  private validateInput(
    slnName: string,
    slnJsonData: string,
  ): string
  {
    if (!slnName.trim())
    {
      return '方案名称不能为空';
    }
    if (!isJsonText(slnJsonData))
    {
      return '方案数据必须是合法的 JSON 文本';
    }
    return '';
  }
}
