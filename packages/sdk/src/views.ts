/**
 * 标签（视图）生命周期契约。
 *
 * 壳层是标签生命周期的唯一裁决者：事件只在壳层收尾处产生，插件与助手
 * 拿到的是受限投影，不各自维护状态。标签可见不等于内容可读——
 * 正文权限沿用各标签自己的授权。
 */

/** 标签种类：网页、插件内容页与宿主页面，与宿主视图类型一一对应。 */
export type PluginViewType =
  | 'shell'
  | 'assistant'
  | 'overlay'
  | 'capture'
  | 'page'
  | 'web';

/** 标签摘要：列表与事件共用的最小投影。 */
export interface PluginView {
  id: string;
  /** 所属窗口 id；窗口与工作区 1:1。 */
  windowId: string;
  viewType: PluginViewType;
  title: string;
  url?: string;
  active: boolean;
  dirty: boolean;
  pinned: boolean;
  loading: boolean;
}

/**
 * 关闭原因：发起关闭的一方。
 *
 * 由收尾入口显式传入，不由请求来源反推——浏览器能力以服务身份代发命令，
 * 标签栏本身也是视图。
 */
export type PluginViewCloseReason =
  | 'user'
  | 'page'
  | 'agent'
  | 'plugin'
  | 'host';

/** 一次 `updated` 事件里发生变化的字段。 */
export type PluginViewChange =
  | 'title'
  | 'address'
  | 'dirty'
  | 'pinned'
  | 'loading';

export type PluginViewEvent =
  | { type: 'opened'; view: PluginView }
  | { type: 'activated'; view: PluginView }
  | { type: 'deactivated'; view: PluginView }
  | { type: 'updated'; view: PluginView; changed: PluginViewChange[] }
  | { type: 'closed'; view: PluginView; reason: PluginViewCloseReason }
  /** 整窗关闭：窗口里的标签随之消失，不逐条发 `closed`。 */
  | { type: 'windowClosed'; windowId: string; views: PluginView[] };

/** 引擎侧标签投影：只看得到本插件自己的页面。 */
export interface PluginViews {
  /** 当前仍打开的本插件标签。 */
  list(): PluginView[];
  /**
   * 订阅本插件标签的生命周期事件。
   *
   * 订阅即给一次全量快照（每页一条 `opened`），之后给增量；返回取消订阅。
   */
  onEvent(handler: (events: PluginViewEvent[]) => void): () => void;
}
