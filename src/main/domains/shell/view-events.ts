/**
 * 标签生命周期事件：壳层收尾处产生的唯一出口。
 *
 * 壳层持有标签真相；插件引擎与助手从这里拿受限投影，不各自维护状态。
 */

import type { PluginViewEvent } from '@work-studio/sdk';
import { createLog } from '../../log.ts';

const log = createLog('shell');

export interface ViewEvents {
  /** 一次投递一批事件：批量关闭在同一次投递里发完。 */
  emit(events: readonly PluginViewEvent[]): void;
  on(listener: (events: readonly PluginViewEvent[]) => void): () => void;
}

export function createViewEvents(): ViewEvents {
  const listeners = new Set<(events: readonly PluginViewEvent[]) => void>();
  return {
    emit(events) {
      if (events.length === 0) return;
      // 订阅者是插件代码：一个处理器抛错不能挡住其余订阅者。
      for (const listener of listeners) {
        try {
          listener(events);
        } catch (error) {
          log.warn(`标签事件处理器抛错：${String(error)}`);
        }
      }
    },
    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
