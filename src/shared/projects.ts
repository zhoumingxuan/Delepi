import type { ProjectSsh } from './project-ssh';

// 只包含工作区需要的项目资料。密钥由主进程生成和保管。
export type Project = { id: string; name: string; path: string; isLocal: boolean; ssh?: ProjectSsh };

type Result<T> = Promise<T | { error: string }>;
export interface ProjectsApi {
  load(legacy: string | null): Result<Project[]>;
  save(project: Project): Result<Project>;
  assign(conversationId: string, projectId: string): Result<true>;
  remove(id: string): Result<true>;
}
