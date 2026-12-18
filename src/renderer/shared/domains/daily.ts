import { useEffect, useState } from 'react';
import { command, workStudio } from '../api/bridge.ts';
import { openResourceNode } from './resources.ts';

export const dingTalk = 'dingtalk-oa';
export const dailyRef = 'dingtalk-oa://ledger/today';

export function openDaily() {
  return openResourceNode({
    key: dailyRef,
    type: 'item',
    title: '今日日清',
    meta: { ref: dailyRef },
  });
}

export type Card = {
  role: string;
  count: number;
  partial: boolean;
  late: number;
  meetings: number;
  next: string;
  picks: Array<{ title: string; reason: string }>;
};

export function validCard(card: Card | undefined): card is Card {
  return (
    !!card &&
    typeof card.role === 'string' &&
    typeof card.next === 'string' &&
    typeof card.partial === 'boolean' &&
    [card.count, card.late, card.meetings].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    Array.isArray(card.picks) &&
    card.picks.length <= 3 &&
    card.picks.every(
      (p) => typeof p?.title === 'string' && typeof p.reason === 'string',
    )
  );
}

// 一个渲染页只持有一份插件事件订阅。热更新会销毁原资源，即使技能名称不变也要重新订阅。
export function useDingTalkSession() {
  const [session, setSession] = useState(0);
  useEffect(() => {
    const api = workStudio();
    if (!api) return;
    let version: string | undefined;
    let revision = 0;
    function installed(items: unknown) {
      if (!api || !Array.isArray(items)) return;
      const next = items.find(
        (item) => item.id === dingTalk && item.stage === 'ready',
      )?.version;
      if (version === next) return;
      const current = ++revision;
      version = next;
      setSession(0);
      if (!next) {
        api.unsubscribe(dingTalk, 'events');
        return;
      }
      void api
        .subscribe(dingTalk, 'events')
        .then((result) => {
          if (current === revision && result) setSession(current);
        })
        .catch(() => undefined);
    }
    const off = api.onUpdate((update) => {
      if (
        update.type === 'snapshot' &&
        update.domain === 'plugin' &&
        update.resource === 'installed'
      )
        installed(update.data);
    });
    void api
      .subscribe('plugin', 'installed')
      .then((items) => {
        if (revision === 0) installed(items);
      })
      .catch(() => undefined);
    return () => {
      ++revision;
      off();
      api.unsubscribe('plugin', 'installed');
      api.unsubscribe(dingTalk, 'events');
    };
  }, []);
  return session;
}

type Snapshot = Card | 'loading' | 'failed' | null;

// 直接使用插件的排序结果。只保留焦点，不将清单、便签或消息写入会话。
export function useTodaySummary(session: number, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>(null);
  useEffect(() => {
    const api = workStudio();
    if (!api || !session || !enabled) {
      setSnapshot(null);
      return;
    }
    let revision = 0;
    let timer: ReturnType<typeof setTimeout>;
    let local: ReturnType<typeof setTimeout>;
    let loaded = false;
    function clear() {
      ++revision;
      clearTimeout(timer);
      clearTimeout(local);
      loaded = false;
      setSnapshot(null);
    }
    async function refresh() {
      if (document.hidden) return;
      const current = ++revision;
      clearTimeout(timer);
      clearTimeout(local);
      setSnapshot((previous) => previous ?? 'loading');
      // 钉钉响应较慢时，先展示明确标为不完整的本地结果。
      async function read(localOnly: boolean) {
        const { focus } = await command<{ focus?: Card }>(
          dingTalk,
          dingTalk,
          'today',
          { localOnly },
        );
        if (revision !== current) return;
        if (localOnly) {
          if (!loaded && validCard(focus))
            setSnapshot({ ...focus, partial: true });
          return;
        }
        // 旧插件没有焦点字段，仍使用助手原有的首页。
        loaded = true;
        setSnapshot(validCard(focus) ? focus : null);
      }
      if (!loaded)
        local = setTimeout(() => void read(true).catch(() => undefined), 600);
      try {
        await read(false);
      } catch {
        if (revision === current) {
          loaded = false;
          setSnapshot('failed');
        }
      } finally {
        if (revision === current) {
          clearTimeout(local);
          timer = setTimeout(() => void refresh(), 60000);
        }
      }
    }
    const off = api.onUpdate((update) => {
      if (
        update.type !== 'event' ||
        update.domain !== dingTalk ||
        update.resource !== 'events'
      )
        return;
      if (
        [
          'accountChanging',
          'nativeSwitching',
          'nativeReset',
          'accountChanged',
          'nativeConnected',
        ].includes(update.event)
      )
        clear();
      if (
        [
          'accountChanged',
          'nativeConnected',
          'dailyPreferencesChanged',
          'nativeTodosChanged',
          'synced',
          'changed',
        ].includes(update.event)
      ) {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 150);
      }
    });
    function visibility() {
      if (document.hidden) clear();
      else void refresh();
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clear();
      off();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [session, enabled]);
  return enabled && session ? snapshot : null;
}
