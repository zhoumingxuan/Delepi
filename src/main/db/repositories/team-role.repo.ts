import { missingFile, readTool, type RoleAction, type RoleView, type TeamRole, type ToolFiles } from '@shared/role-tools';
import { getDb } from '../sqlite-adapter';

function filesForRole(id: number): ToolFiles[] {
  const rows = getDb().prepare('SELECT files FROM role_tools WHERE role_id = ? ORDER BY name').all(id) as { files: string }[];
  return rows.map(row => JSON.parse(row.files));
}

export function toolsForExecutor(role?: number | null) {
  if (!role) return [];
  return filesForRole(role).flatMap(files => {
    try {
      const tool = readTool(files);
      return missingFile(tool) ? [] : [tool];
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
    switch (request.action) {
      case 'saveRole': {
        const name = request.name.trim();
        if (!name || name.length > 32) throw Error('角色名称请填写 1 至 32 个字');
        if (role?.builtin) throw Error('内置角色不可改名');
        if (db.prepare('SELECT 1 FROM team_roles WHERE name = ? AND id != ?').get(name, id ?? 0)) throw Error('已有同名角色');
        if (id) db.prepare('UPDATE team_roles SET name = ? WHERE id = ?').run(name, id);
        else id = Number(db.prepare('INSERT INTO team_roles (name) VALUES (?)').run(name).lastInsertRowid);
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
        const { name, yaml, json, scripts } = readTool(request.files);
        const data = JSON.stringify({ yaml, json, scripts });
        if (name !== request.original && db.prepare('SELECT 1 FROM role_tools WHERE role_id = ? AND name = ?').get(id, name)) {
          throw Error('该角色已有同名工具，请修改接口名或编辑已有工具');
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
    return { roles, selected, tools: selected ? filesForRole(selected) : [] };
  })();
}
