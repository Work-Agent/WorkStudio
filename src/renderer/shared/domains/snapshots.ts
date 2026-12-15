import {
  snapshotViewUrl,
  type SnapshotEntry,
} from '../../../shared/snapshots.ts';
import { command } from '../api/bridge.ts';

type SnapshotTarget = Pick<SnapshotEntry, 'title' | 'url' | 'ref' | 'route'>;

async function snapshotOf(item: SnapshotTarget | string) {
  return typeof item === 'string'
    ? command<SnapshotTarget>('web', 'web', 'doc', { ref: item })
    : item;
}

/** 对比只准备引用和草稿，交给用户检查后发送。 */
export async function prepareSnapshotComparison(
  workspaceId: string,
  item: SnapshotTarget | string,
) {
  const doc = await snapshotOf(item);
  await command('shell', workspaceId + '/layout', 'scene', {
    patch: { aiOpen: true },
  });
  await command('agent', workspaceId + '/sessions', 'cite', {
    ref: doc.ref,
    name: doc.title || '网页快照',
  });
}

export async function openSnapshotView(
  workspaceId: string,
  item: SnapshotTarget | string,
) {
  const doc = await snapshotOf(item);
  const url = snapshotViewUrl(doc.url, doc.route);
  return command('shell', workspaceId + '/views', 'open', {
    id: url,
    type: 'page',
    title: (doc.title || new URL(doc.url).host) + ' · 快照',
    url,
    activateOnly: true,
  });
}
