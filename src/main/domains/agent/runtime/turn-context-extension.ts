/**
 * 回合上下文扩展：把插件在回合开始前检索到的系统上下文放进本轮请求。
 *
 * 与标签快照一样只作用于请求级系统消息：不写会话记录、不触发回合；
 * tool-loop 的每一轮请求都会带上，回合结束后清空。
 */

import type { InlineExtension } from '@earendil-works/pi-coding-agent';

export function createTurnContextExtension(
  turnContext: () => string | null,
): InlineExtension {
  return (pi) => {
    pi.on('context_with_system', (event) => {
      const content = turnContext()?.trim();
      if (!content) return;
      return {
        messages: [
          ...event.messages,
          {
            role: 'system' as const,
            content,
            timestamp: Date.now(),
          },
        ],
      };
    });
  };
}
