import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

interface ViewInfo {
  id: string;
  title: string;
}

/**
 * 金蝶同类结构：业务界面在顶层页面的同源 iframe 里。
 * browser_click / browser_type / browser_highlight 的选择器必须能穿子帧，
 * 且支持 CSS / text= / xpath=；快照正文要过滤隐藏模板并保留表单里的可见内容。
 */
const TOP = `<!doctype html>
<html><head><meta charset="utf-8"><title>IFRAME-TOP</title></head>
<body>
  <div style="display:none">HIDDEN_TEMPLATE_TEXT</div>
  <form id="outer">
    <h1>顶层可见标题</h1>
    <p>顶层可见正文</p>
  </form>
  <iframe src="/frame" style="width:640px;height:360px;border:0"></iframe>
</body></html>`;

const FRAME = `<!doctype html>
<html><head><meta charset="utf-8"><title>IFRAME-APP</title></head>
<body>
  <div id="screen">初始屏幕</div>
  <div role="menuitem" id="m-a" style="cursor:pointer;padding:8px">单据甲</div>
  <button id="btn" type="button">动作按钮</button>
  <input id="field" />
  <div id="echo"></div>
  <script>
    const screen = document.getElementById('screen');
    document.getElementById('m-a').addEventListener('click', () => {
      screen.textContent = '单据甲已打开';
    });
    document.getElementById('btn').addEventListener('click', () => {
      screen.textContent = '按钮已点击';
    });
    const field = document.getElementById('field');
    field.addEventListener('input', () => {
      document.getElementById('echo').textContent = field.value;
    });
  </script>
</body></html>`;

export default defineCase({
  id: 'browser.iframe',
  title: '同源 iframe 内的点击 / 输入 / 语义选择器与可见正文提取',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(path === '/frame' ? FRAME : TOP);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('no address');
    }
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      const workspace = await ctx.evaluate(async () => {
        const current = await window.workStudio.subscribe(
          'workspace',
          'registry',
        );
        return (current as { current?: { id: string } } | null)?.current?.id;
      });
      if (!workspace) throw new Error('workspace not ready');
      await ctx.legacyBridge.call(`/workspaces/${workspace}/sites/web/open`, {
        url: `${origin}/`,
        title: 'IFRAME-TOP',
      });
      await ctx.waitForPage(new RegExp(String(address.port)));
      const views = await ctx.legacyBridge.peek<ViewInfo[]>('/views');
      const view = views?.find((item) => item.title === 'IFRAME-TOP');
      if (!view) throw new Error('浏览器视图不存在');

      const automation = (action: string, input: Record<string, unknown>) =>
        ctx.evaluate(
          async (raw) => {
            const { action, input } = raw as {
              action: string;
              input: Record<string, unknown>;
            };
            const result = await window.workStudio.command(
              'browser',
              `${String(window.workStudio.workspaceId)}/automation`,
              action,
              input,
            );
            if (!result.ok) throw new Error(result.error.message);
            return result.data;
          },
          { action, input },
        );
      const frameText = (id: string) =>
        automation('execute', {
          id: view.id,
          script: `document.querySelector('iframe').contentDocument.getElementById(${JSON.stringify(id)}).textContent`,
        });

      await automation('attach', { id: view.id });
      await ctx.expect.poll(
        async () =>
          (await automation('execute', {
            id: view.id,
            script:
              "Boolean(document.querySelector('iframe')?.contentDocument?.getElementById('m-a'))",
          })) === true,
        '子帧尚未加载完成',
      );

      // text= 选择器穿过同源子帧点击菜单项。
      await automation('click', {
        id: view.id,
        selector: 'text=单据甲',
      });
      if ((await frameText('screen')) !== '单据甲已打开') {
        throw new Error('text= 选择器没有在子帧内点击成功');
      }

      // xpath= 同样跨子帧。
      await automation('click', {
        id: view.id,
        selector: 'xpath=//button[contains(., "动作按钮")]',
      });
      if ((await frameText('screen')) !== '按钮已点击') {
        throw new Error('xpath= 选择器没有在子帧内点击成功');
      }

      // CSS 选择器 + 真实输入：焦点与输入必须落到子帧输入框。
      await automation('type', {
        id: view.id,
        selector: '#field',
        text: '子帧输入',
      });
      const echo = await automation('execute', {
        id: view.id,
        script:
          "document.querySelector('iframe').contentDocument.getElementById('echo').textContent + '|' + document.querySelector('iframe').contentDocument.getElementById('field').value",
      });
      if (echo !== '子帧输入|子帧输入') {
        throw new Error(`子帧输入失败：${String(echo)}`);
      }

      // 高亮标记也按子帧坐标绘制到顶层覆盖层。
      await automation('highlight', {
        id: view.id,
        selector: 'text=单据甲',
      });
      const marked = await automation('execute', {
        id: view.id,
        script:
          'Boolean(document.querySelector(\'[data-titan-marker="highlight"]\'))',
      });
      if (marked !== true) throw new Error('子帧目标的核对标记没有绘制');
      await automation('clearHighlight', { id: view.id });
      const cleared = await automation('execute', {
        id: view.id,
        script:
          'Boolean(document.querySelector(\'[data-titan-marker="highlight"]\'))',
      });
      if (cleared !== false) throw new Error('核对标记没有清除');

      await automation('detach', { id: view.id });

      // 快照正文：保留表单里的可见内容，过滤 display:none 的隐藏模板。
      const markdown = await ctx.evaluate(async (url) => {
        const captured = await window.workStudio.command(
          'web',
          'web',
          'capture',
          { url },
        );
        if (!captured.ok) throw new Error(captured.error.message);
        const doc = await window.workStudio.command('web', 'web', 'doc', {
          url,
        });
        if (!doc.ok) throw new Error(doc.error.message);
        return (doc.data as { markdown?: string }).markdown ?? '';
      }, `${origin}/`);
      if (
        !markdown.includes('顶层可见标题') ||
        !markdown.includes('顶层可见正文') ||
        !markdown.includes('单据甲')
      ) {
        throw new Error(`快照缺少表单/子帧可见正文：${markdown.slice(0, 300)}`);
      }
      if (markdown.includes('HIDDEN_TEMPLATE_TEXT')) {
        throw new Error('快照混入了隐藏模板内容');
      }
    } finally {
      await ctx
        .evaluate(async (target) => {
          await window.workStudio
            .command('web', 'web', 'removeSite', {
              domain: String(target),
            })
            .catch(() => undefined);
        }, new URL(origin).host)
        .catch(() => undefined);
      server.close();
      const open =
        (await ctx.legacyBridge.peek<Array<{ id: string; url?: string }>>(
          '/views',
        )) ?? [];
      for (const item of open) {
        if (!item.url?.startsWith(origin)) continue;
        await ctx.legacyBridge
          .call(`/views/${item.id}/close`)
          .catch(() => undefined);
      }
    }
  },
});
