/** 会话列表投影（不持有 AgentHost 状态）。 */
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionMeta } from '../../../../shared/types.ts';
import { readSessionMeta } from './session-index.ts';

export async function listSessions(
  workspacePath: string,
  sessionsDir: string,
): Promise<SessionMeta[]> {
  const infos = await SessionManager.list(workspacePath, sessionsDir);
  return infos
    .map((info) => {
      const meta = readSessionMeta(info.path);
      return {
        path: info.path,
        ...(meta.id ? { id: meta.id } : {}),
        name: info.name ?? meta.name,
        createdAt: info.created.getTime(),
        updatedAt: meta.updatedAt ?? info.created.getTime(),
        ...(meta.preview ? { reply: meta.preview } : {}),
        preview: meta.preview || info.firstMessage,
        ...(meta.tokens ? { tokens: meta.tokens } : {}),
        messageCount: info.messageCount,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
