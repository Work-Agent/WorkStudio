/**
 * 插件页面能力：只允许插件打开自己的页面入口。
 *
 * 插件不指定插件 id、URL 或窗口；宿主按 scope 归属固定为自身。
 * 参数只表达「打开哪个入口」与「页面需要什么定位参数」，
 * 具体地址、标签身份与窗口选择都由宿主决定。
 */

/** 插件清单声明的两个页面入口。 */
export type PluginPageSurface = 'content' | 'settings';

export interface PluginPageOpenInput {
  /** 入口；缺省时按插件首页规则选择（有设置页用 settings，否则 content）。 */
  surface?: PluginPageSurface;
  /** content 入口承载的资源引用；必须是本插件认领的 ref。 */
  ref?: string;
  /**
   * 页面参数，写入 URL query，页面用 URLSearchParams 读取。
   * 只放小型定位参数，不要塞正文或大段内容。
   */
  query?: Record<string, string>;
}

export interface PluginPages {
  /**
   * 把插件自己的页面显示到宿主界面。
   *
   * - 页面未打开：新建标签，query 写入 URL。
   * - 页面已打开：只激活标签，不重新加载；新参数由插件用事件通道同步。
   * - 无活动窗口、插件已停用、ref 不属于本插件时抛错。
   */
  open(input?: PluginPageOpenInput): Promise<void>;
}
