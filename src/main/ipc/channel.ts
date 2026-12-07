/**
 * IPC channel：把 bridge 的 subscribe / command / notify 接到 Dispatcher。
 *
 * 这里只做通道注册与 sender 映射；origin 判定、路由与日志
 * 都在 Dispatcher 中完成。preload 只暴露 window.workStudio。
 */

import { app, ipcMain, webContents, type WebContents } from 'electron';
import type { DomainUpdate } from '../contract.ts';
import { BRIDGE_CHANNELS } from '../../shared/channels.ts';
import type { PluginFiles } from '../plugin/files.ts';
import type { Dispatcher } from './dispatcher.ts';
import type { Origins } from './origins.ts';

export class IpcChannel {
  private attached = false;
  private offContentsCreated: (() => void) | null = null;

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly origins: Origins,
    private readonly files: PluginFiles,
  ) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    ipcMain.handle(
      BRIDGE_CHANNELS.subscribe,
      (event, domain: string, resource: string) => {
        const result = this.dispatcher.watch(
          String(event.sender.id),
          `${domain}/${resource}`,
        );
        return result.ok ? result.data : null;
      },
    );
    ipcMain.on(
      BRIDGE_CHANNELS.unsubscribe,
      (event, domain: string, resource: string) => {
        this.dispatcher.unwatch(
          String(event.sender.id),
          `${domain}/${resource}`,
        );
      },
    );
    ipcMain.handle(
      BRIDGE_CHANNELS.command,
      (
        event,
        domain: string,
        resource: string,
        action: string,
        input?: unknown,
      ) =>
        this.dispatcher.call(
          String(event.sender.id),
          `${domain}/${resource}`,
          action,
          input,
        ),
    );
    ipcMain.on(
      BRIDGE_CHANNELS.notify,
      (
        event,
        domain: string,
        resource: string,
        action: string,
        value?: unknown,
      ) => {
        this.dispatcher.send(
          String(event.sender.id),
          `${domain}/${resource}`,
          action,
          value,
        );
      },
    );
    ipcMain.handle(
      BRIDGE_CHANNELS.fileToken,
      (event, path: unknown, name?: unknown) => {
        // 只有宿主登记过的插件视图能导入文件；导入件留在插件临时区。
        const senderId = String(event.sender.id);
        const origin = this.origins.of(senderId);
        const pluginId = origin?.type === 'view' ? origin.pluginId : undefined;
        if (!pluginId) throw new Error('当前页面不能导入文件');
        if (typeof path !== 'string' || !path)
          throw new Error('文件路径不可用');
        return this.files.importFile(
          pluginId,
          path,
          typeof name === 'string' ? name : undefined,
        );
      },
    );

    // 页面销毁后它的订阅还留在资源里：不摘掉的话，资源每次发布都要白算一遍
    // 快照并投递给一个不存在的连接。
    const track = (contents: WebContents): void => {
      contents.once('destroyed', () => {
        this.dispatcher.releaseSender(String(contents.id));
      });
    };
    for (const contents of webContents.getAllWebContents()) track(contents);
    const onCreated = (_event: unknown, contents: WebContents): void =>
      track(contents);
    app.on('web-contents-created', onCreated);
    this.offContentsCreated = () => {
      app.removeListener('web-contents-created', onCreated);
    };
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.offContentsCreated?.();
    this.offContentsCreated = null;
    ipcMain.removeHandler(BRIDGE_CHANNELS.subscribe);
    ipcMain.removeAllListeners(BRIDGE_CHANNELS.unsubscribe);
    ipcMain.removeHandler(BRIDGE_CHANNELS.command);
    ipcMain.removeAllListeners(BRIDGE_CHANNELS.notify);
    ipcMain.removeHandler(BRIDGE_CHANNELS.fileToken);
  }

  /** Dispatcher 的投递出口：viewId → 对应的 webContents。 */
  sendUpdate(viewId: string, update: DomainUpdate): void {
    const senderId = this.origins.senderOfView(viewId);
    if (!senderId) return;
    const target = webContents.fromId(Number(senderId));
    if (!target || !deliverable(target)) return;
    target.send(BRIDGE_CHANNELS.update, update);
  }
}

/**
 * 页面是否还能收消息。
 *
 * 窗口关闭、页面重载、渲染进程崩溃的间隙里 webContents 还活着，但主框架已经
 * 丢弃；这时 send 只会在控制台打一行「Render frame was disposed」然后什么也不做。
 */
function deliverable(target: WebContents): boolean {
  if (target.isDestroyed()) return false;
  try {
    // 帧已丢弃时读 mainFrame 本身就会抛，所以整段兜住。
    return !target.mainFrame.detached;
  } catch {
    return false;
  }
}
