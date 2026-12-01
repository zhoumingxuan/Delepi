/**
 * recent-selected-profile — 「最近选择的配置方案 ID」进程内运行期单一来源
 *
 * 唯一用途：新建对话时作为该对话的默认模型配置方案。
 * 写入时机（两处，均为用户显式选择方案且写入成功之后）：
 *   1) PROFILES_SWITCH 会话分支把方案绑定写入会话表成功之后（ipc-handlers.ts）；
 *   2) 新建对话弹框确认后，以所选方案创建对话成功之后（conversation-model-profile.ts）。
 * 读取时机（两处，均在新建对话流程内）：
 *   1) createUnboundConversation（新建对话创建路径，conversation-model-profile.ts）；
 *   2) inspectNewConversationDefault（新建对话前置检查，conversation-model-profile.ts）。
 * 存储形态：主进程模块级内存变量，主进程退出即消失；不落库、不写任何配置文件、
 * 不写 localStorage/sessionStorage；不跨进程暴露（渲染层无读取/写入该变量值的通道，
 * conv:create-precheck 仅返回是否为空的信号）。
 */
let recentSelectedProfileId = '';

/** 写入最近一次成功落库的会话方案 ID（'' = 无） */
export function setRecentSelectedProfileId(profileId: string): void {
  recentSelectedProfileId = profileId;
}

/** 读取最近选择的方案 ID（调用方必须自行校验该 ID 在库中是否仍存在） */
export function getRecentSelectedProfileId(): string {
  return recentSelectedProfileId;
}
