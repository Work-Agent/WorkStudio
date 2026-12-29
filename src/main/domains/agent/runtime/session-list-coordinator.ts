/**
 * 会话列表请求序列协调。
 *
 * 后台刷新、命令刷新和插件列表查询共用同一顺序：每次请求递增 token；
 * 等待方必须一直追到调用时刻的最新请求，避免旧结果覆盖或冒充新结果。
 * 工作区被注销 / 停止（latest 被清理）时返回自身结果，保证等待链有终点。
 */
export interface SessionListRequest<T> {
  token: number;
  items: Promise<T>;
}

export class SessionListCoordinator<T> {
  private readonly tokens = new Map<string, number>();
  private readonly latest = new Map<string, SessionListRequest<T>>();
  private readonly empty: () => T;

  constructor(empty: () => T) {
    this.empty = empty;
  }

  /** 发起一轮请求：递增 token 并登记为最新请求。 */
  request(workspaceId: string, fetch: () => Promise<T>): SessionListRequest<T> {
    const token = (this.tokens.get(workspaceId) ?? 0) + 1;
    this.tokens.set(workspaceId, token);
    const request: SessionListRequest<T> = { token, items: fetch() };
    this.latest.set(workspaceId, request);
    return request;
  }

  /** 当前最新请求的 token；工作区已注销 / 停止时为 undefined。 */
  latestToken(workspaceId: string): number | undefined {
    return this.latest.get(workspaceId)?.token;
  }

  /**
   * 等待请求结果，并跟踪期间出现的更新请求：
   * A 等 B 时 C 又发起 → A 继续等 C，直到结果在返回时仍对应当前最新请求。
   * 请求失败按既有列表语义回退为空结果（与旧实现 listSessions 失败一致）。
   */
  async wait(workspaceId: string, request: SessionListRequest<T>): Promise<T> {
    let current = request;
    while (true) {
      const items = await current.items.catch(() => this.empty());
      const latest = this.latest.get(workspaceId);
      if (!latest || latest.token === current.token) return items;
      current = latest;
    }
  }

  /** 清掉最新请求（等待中的请求返回自身结果）；token 不回收，避免工作区重新登记后 ABA 复用。 */
  forget(workspaceId: string): void {
    this.latest.delete(workspaceId);
  }

  clear(): void {
    // token 同样保留：同一进程内即使 App stop/start 也不得复用旧代次。
    this.latest.clear();
  }
}
