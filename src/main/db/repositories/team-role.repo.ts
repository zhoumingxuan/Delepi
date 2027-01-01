import {
  missingFile, readTools, roleSections,
  type DeliveryType, type RoleAction, type RoleConfiguration, type RoleExecution, type RoleView, type TeamRole, type ToolFiles,
} from '@shared/role-tools';
import { baseSkillPriorityRule, defaultRolePrompt } from '../../modules/executor-agent/role-defaults';
import { getDb } from '../sqlite-adapter';

const deliveryColumns = 'd.id, d.name, d.description, d.protocol, COALESCE(d.custom_prompt, d.default_prompt) AS prompt';

function readRoleConfiguration(id: number): { configuration: RoleConfiguration; delivery: DeliveryType } {
  const row = getDb().prepare(`
    SELECT r.default_prompt_json, r.custom_prompt_json, ${deliveryColumns}
    FROM team_roles r JOIN delivery_types d ON d.id = r.delivery_type_id
    WHERE r.id = ?
  `).get(id) as (DeliveryType & { default_prompt_json: string; custom_prompt_json: string }) | undefined;
  if (!row) throw Error('角色或交付类型已不存在，请重新选择');
  const { default_prompt_json, custom_prompt_json, ...delivery } = row;
  const defaults: RoleConfiguration['defaults'] = JSON.parse(default_prompt_json);
  // 同版本的存量角色仍保存旧排序规则，仅兼容默认章节，保留用户覆盖。
  if (defaults.analysis) {
    defaults.analysis = defaults.analysis.replace(
      '- 2.其中列入【优先使用的基础技能清单】的技能，排名各提升一位。',
      baseSkillPriorityRule,
    );
  }
  return {
    configuration: {
      deliveryTypeId: delivery.id,
      defaults,
      custom: JSON.parse(custom_prompt_json),
    },
    delivery,
  };
}

export function getRoleExecution(roleId?: number | null): RoleExecution {
  const { configuration, delivery } = readRoleConfiguration(roleId ?? 1);
  return { prompt: { ...configuration.defaults, ...configuration.custom }, delivery };
}

function filesForRole(id: number): ToolFiles[] {
  const rows = getDb().prepare('SELECT files FROM role_tools WHERE role_id = ? ORDER BY name').all(id) as { files: string }[];
  return rows.map(row => JSON.parse(row.files));
}

export function toolsForExecutor(role?: number | null) {
  if (!role) return [];
  return filesForRole(role).flatMap(files => {
    try {
      return readTools(files).filter(tool => !missingFile(tool));
    } catch {
      return [];
    }
  });
}

export function manageRoles(request: RoleAction): RoleView {
  const db = getDb();
  return db.transaction(() => {
    let id = request.action === 'list' ? undefined : request.id;
    const role = id === undefined ? undefined :
      db.prepare('SELECT builtin FROM team_roles WHERE id = ?').get(id) as { builtin: number } | undefined;
    if (!role && request.action !== 'list' && !(request.action === 'saveRole' && id === undefined)) {
      throw Error('角色已不存在，请重新选择');
    }
    const deliveries = request.action === 'list' ? undefined :
      db.prepare(`SELECT ${deliveryColumns} FROM delivery_types d ORDER BY d.id`).all() as DeliveryType[];
    switch (request.action) {
      case 'saveRole': {
        const name = request.name.trim();
        if (!name || name.length > 32) throw Error('角色名称请填写 1 至 32 个字');
        if (role?.builtin) throw Error('内置角色不可改名');
        if (db.prepare('SELECT 1 FROM team_roles WHERE name = ? AND id != ?').get(name, id ?? 0)) throw Error('已有同名角色');
        if (id) db.prepare('UPDATE team_roles SET name = ? WHERE id = ?').run(name, id);
        else {
          const report = deliveries?.find(item => item.name === '权威简报');
          if (!report) throw Error('内置交付类型缺失');
          id = Number(db.prepare(`
            INSERT INTO team_roles (name, delivery_type_id, default_prompt_json) VALUES (?, ?, ?)
          `).run(name, report.id, JSON.stringify(defaultRolePrompt('执行者'))).lastInsertRowid);
        }
        break;
      }
      case 'savePrompt': {
        const { deliveryTypeId, custom } = request;
        if (!deliveries?.some(item => item.id === deliveryTypeId)) throw Error('交付类型已不存在，请重新选择');
        if (!custom || typeof custom !== 'object' || Array.isArray(custom) ||
            Object.entries(custom).some(([key, value]) => !Object.hasOwn(roleSections, key) || typeof value !== 'string')) {
          throw Error('角色提示词包含无效的章节或内容');
        }
        db.prepare('UPDATE team_roles SET delivery_type_id = ?, custom_prompt_json = ? WHERE id = ?')
          .run(deliveryTypeId, JSON.stringify(custom), id);
        break;
      }
      case 'deleteRole':
        if (role?.builtin) throw Error('内置角色不可删除');
        if (db.prepare('SELECT 1 FROM team_members WHERE role_type = ?').get(id)) throw Error('请先为该角色的成员改选其他角色');
        db.prepare('DELETE FROM role_tools WHERE role_id = ?').run(id);
        db.prepare('DELETE FROM team_roles WHERE id = ?').run(id);
        id = undefined;
        break;
      case 'saveTool': {
        const tools = readTools(request.files);
        const { name, yaml, json, scripts } = tools[0];
        const data = JSON.stringify({ yaml, json, scripts });
        const names = new Set(tools.map(tool => tool.name));
        for (const files of filesForRole(id!)) {
          const existing = readTools(files);
          if (existing[0].name === request.original) continue;
          const conflict = existing.find(item => names.has(item.name));
          if (conflict) throw Error('该角色已有同名接口 ' + conflict.name);
        }
        if (request.original) {
          const result = db.prepare('UPDATE role_tools SET name = ?, files = ? WHERE role_id = ? AND name = ?')
            .run(name, data, id, request.original);
          if (!result.changes) throw Error('该工具已被移除');
        } else db.prepare('INSERT INTO role_tools (role_id, name, files) VALUES (?, ?, ?)').run(id, name, data);
        break;
      }
      case 'deleteTool':
        db.prepare('DELETE FROM role_tools WHERE role_id = ? AND name = ?').run(id, request.name);
        break;
      case 'tools': case 'list': break;
      default: throw Error('未知角色操作');
    }
    const members = db.prepare('SELECT nickname FROM team_members WHERE role_type = ? ORDER BY rowid').pluck();
    const rows = db.prepare('SELECT id, name, builtin FROM team_roles ORDER BY id').all() as TeamRole[];
    const roles = rows.map(row => ({
      ...row, builtin: !!row.builtin, members: members.all(row.id) as string[],
      ...(request.action === 'list' && { toolCount: toolsForExecutor(row.id).length }),
    }));
    const selected = request.action === 'list' ? undefined : id ?? roles[0]?.id;
    if (!selected) return { roles, tools: [] };
    return { roles, selected, tools: filesForRole(selected), deliveries, configuration: readRoleConfiguration(selected).configuration };
  })();
}
