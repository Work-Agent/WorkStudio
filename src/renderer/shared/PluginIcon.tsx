import { useState } from 'react';
import { Package, type LucideIcon } from 'lucide-react';
import type { PluginRegistryEntry } from '@work-studio/sdk';
import { rendererIcon } from '../pages/shell/components/titlebar/icons.ts';
const IMAGE_URL = /^(?:data:image\/|https?:\/\/|plugin:\/\/)/i;
const IMAGE_PATH = /^[A-Za-z0-9._/-]+\.(?:svg|png|webp|gif|jpe?g)$/i;
const MAX_ICON_URL = 256_000;

type ResolvedIcon =
  | { kind: 'img'; src: string }
  | { kind: 'lucide'; Icon: LucideIcon }
  | { kind: 'default' };

/**
 * icon 解析顺序：
 * 1. data:image / https / plugin:// → 直接当图片；
 * 2. 内置 lucide 名字 → 原图标；
 * 3. 已安装插件 + 相对图片路径 → plugin://<id>/<path>；
 * 4. 空 / 未知 / 非法 → 宿主默认 Package。
 */
function resolvePluginIcon(entry: PluginRegistryEntry): ResolvedIcon {
  const raw = entry.icon?.trim();
  if (!raw) return { kind: 'default' };
  if (IMAGE_URL.test(raw)) {
    if (raw.length > MAX_ICON_URL) return { kind: 'default' };
    return { kind: 'img', src: raw };
  }
  const Icon = rendererIcon(raw);
  if (Icon) return { kind: 'lucide', Icon };
  if (
    entry.state !== 'available' &&
    !raw.startsWith('/') &&
    !raw.includes('..') &&
    IMAGE_PATH.test(raw)
  ) {
    return {
      kind: 'img',
      src: `plugin://${entry.id}/${raw.replace(/^\.?\//, '')}`,
    };
  }
  return { kind: 'default' };
}

export function PluginIcon({
  entry,
  className,
}: {
  entry: PluginRegistryEntry;
  className?: string;
}) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const resolved = resolvePluginIcon(entry);
  if (resolved.kind === 'img' && brokenSrc !== resolved.src) {
    return (
      <img
        src={resolved.src}
        alt=""
        draggable={false}
        className={className ?? 'h-5 w-5 shrink-0 rounded-[5px] object-contain'}
        onError={() => setBrokenSrc(resolved.src)}
      />
    );
  }
  const Icon = resolved.kind === 'lucide' ? resolved.Icon : Package;
  return <Icon className={className ?? 'h-3.5 w-3.5'} />;
}
