/**
 * 插件注册表的两个官方渠道：腾讯云 COS 镜像与 GitHub raw。
 *
 * 主进程用它决定默认地址，插件面板用它渲染来源切换；两边只认这一份常量。
 */

/** 国内镜像根：与安装包更新共用同一个 COS 存储桶，走全球加速域名。 */
export const DOMESTIC_BASE_URL =
  'https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/';

export const PLUGIN_CATALOG_SOURCES = {
  cos: `${DOMESTIC_BASE_URL}plugins/index.json`,
  github:
    'https://raw.githubusercontent.com/Work-Agent/PluginRegistry/main/index.json',
} as const;

export type PluginSource = keyof typeof PLUGIN_CATALOG_SOURCES;

/** 默认渠道：国内镜像，海外或有代理的用户可切 GitHub。 */
export const DEFAULT_PLUGIN_SOURCE: PluginSource = 'cos';

/** 当前地址属于哪个渠道；自定义地址返回 null。 */
export function catalogSourceOf(
  url: string | null | undefined,
): PluginSource | null {
  if (!url) return null;
  for (const [source, value] of Object.entries(PLUGIN_CATALOG_SOURCES)) {
    if (value === url) return source as PluginSource;
  }
  return null;
}
