import { defineCase } from '../runner/contract.ts';

interface LayoutRecord {
  windowId: string;
  scene?: { sidebarCollapsed?: boolean; aiOpen?: boolean };
  snapshot?: {
    window?: { width: number; height: number };
    globalNav?: { width: number };
    sidebar?: { width: number };
    assistantDock?: { x: number; width: number };
    resourcePane?: { x: number; width: number };
    tabbar?: { y: number; height: number };
    resourceToolbar?: { y: number; height: number };
    resourceContent?: { y: number };
    assistantVisible?: boolean;
  };
}

export default defineCase({
  id: 'window.defaults',
  title: '主窗口默认尺寸、标题与四列布局',
  tags: ['ci', 'playwright-only'],
  async run(ctx) {
    const view = await ctx.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      title: document.title,
      sidebarWidth: getComputedStyle(document.documentElement).getPropertyValue(
        '--wb-sidebar-w',
      ),
      resourceWidth: getComputedStyle(
        document.documentElement,
      ).getPropertyValue('--wb-resource-w'),
    }));
    // 屏幕工作区可能限制原生窗口高度，布局快照需跟随实际高度。
    if (view.width !== 1440 || view.height < 600 || view.height > 900) {
      throw new Error(`默认窗口尺寸错误：${view.width}×${view.height}`);
    }
    if (view.title !== 'Titan') {
      throw new Error(`默认窗口标题错误：${view.title}`);
    }
    if (view.sidebarWidth.trim() !== '225px') {
      throw new Error(`默认侧栏宽度错误：${view.sidebarWidth}`);
    }
    if (view.resourceWidth.trim() !== '762px') {
      throw new Error(`默认资源宽度错误：${view.resourceWidth}`);
    }
    const urls = await ctx.windowUrls();
    for (const suffix of ['/shell', '/assistant', '/overlay']) {
      if (!urls.some((url) => url.endsWith(suffix))) {
        throw new Error(`缺少系统视图：${suffix}`);
      }
    }
    await ctx.expect.poll(async () => {
      const record = await ctx.evaluate(async () => {
        const id = window.workStudio.workspaceId;
        if (!id) return null;
        return (await window.workStudio.subscribe(
          'shell',
          `${id}/layout`,
        )) as LayoutRecord | null;
      });
      return (
        record?.snapshot?.assistantVisible === true &&
        record.snapshot.window?.width === 1440 &&
        record.snapshot.window?.height === view.height &&
        record.snapshot.globalNav?.width === 61 &&
        record.snapshot.sidebar?.width === 225 &&
        record.snapshot.assistantDock?.x === 286 &&
        record.snapshot.assistantDock?.width === 392 &&
        record.snapshot.resourcePane?.x === 678 &&
        record.snapshot.tabbar?.y === 50 &&
        record.snapshot.tabbar.height === 43 &&
        record.snapshot.resourceToolbar?.y === 93 &&
        record.snapshot.resourceToolbar.height === 0 &&
        record.snapshot.resourceContent?.y === 93
      );
    }, '默认布局快照不正确');
  },
});
