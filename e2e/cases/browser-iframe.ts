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
  <div id="bg-label" style="display:inline-block;padding:6px">生命周期</div>
  <div id="bg-result"></div>
  <iframe src="/frame" style="width:640px;height:360px;border:0"></iframe>
  <div id="vlist" role="listbox" style="position:fixed;left:300px;top:20px;width:180px;height:72px;overflow-y:auto;background:#fff;border:1px solid #ccc;z-index:60;display:none">
    <div id="vlist-inner" style="position:relative;height:960px"></div>
  </div>
  <div id="vlist-picked"></div>
  <div id="modal-root" class="ant-modal-root" style="position:fixed;inset:0;z-index:50;display:none">
    <div id="modal-mask" style="position:absolute;inset:0;background:rgba(0,0,0,.2)"></div>
    <div class="ant-modal" style="position:absolute;left:80px;top:80px;background:#fff;pointer-events:none">
      <div class="ant-modal-content" style="pointer-events:auto;padding:12px">
        <div id="modal-label" style="cursor:pointer;padding:6px">生命周期</div>
        <div id="modal-select" style="position:relative;border:1px solid #ccc">
          <span id="modal-placeholder">请选择租户</span>
          <input id="modal-hidden-input" style="opacity:0;width:120px;height:24px" />
        </div>
        <div id="modal-result"></div>
      </div>
    </div>
  </div>
  <script>
    const vlist = document.getElementById('vlist');
    const vlistInner = document.getElementById('vlist-inner');
    const vitems = Array.from({ length: 40 }, (_, i) => '选项-' + i);
    function renderV() {
      const start = Math.floor(vlist.scrollTop / 24);
      const first = Math.max(0, start - 1);
      const last = Math.min(vitems.length, start + 6);
      vlistInner.innerHTML = '';
      for (let i = first; i < last; i += 1) {
        const item = document.createElement('div');
        item.id = 'vopt-' + i;
        item.dataset.vindex = String(i);
        item.textContent = vitems[i];
        item.style.cssText = 'position:absolute;left:0;right:0;top:' + i * 24 + 'px;height:24px;line-height:24px;cursor:pointer';
        item.addEventListener('click', () => {
          document.getElementById('vlist-picked').textContent = String(i);
        });
        vlistInner.append(item);
      }
    }
    vlist.addEventListener('scroll', renderV);
    document.getElementById('bg-label').addEventListener('click', () => {
      document.getElementById('bg-result').textContent = 'background-clicked';
    });
    document.getElementById('modal-label').addEventListener('click', () => {
      document.getElementById('modal-result').textContent = 'modal-clicked';
    });
  </script>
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

      const userAgent = await automation('execute', {
        id: view.id,
        script: 'navigator.userAgent',
      });
      if (
        typeof userAgent !== 'string' ||
        !/Chrome\/\d+/.test(userAgent) ||
        /Electron|work-studio|WorkStudio/i.test(userAgent)
      ) {
        throw new Error(
          `网页 User-Agent 不是标准 Chrome：${String(userAgent)}`,
        );
      }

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

      // 弹窗打开时背景里也有同名「生命周期」：必须选真实可命中的弹窗候选。
      await automation('execute', {
        id: view.id,
        script: "document.getElementById('modal-root').style.display = 'block'",
      });
      await automation('click', { id: view.id, selector: 'text=生命周期' });
      const modalResult = await automation('execute', {
        id: view.id,
        script: "document.getElementById('modal-result').textContent",
      });
      if (modalResult !== 'modal-clicked') {
        throw new Error(`弹窗同名候选被背景元素抢占：${String(modalResult)}`);
      }
      const bgResult = await automation('execute', {
        id: view.id,
        script: "document.getElementById('bg-result').textContent",
      });
      if (bgResult) throw new Error('点击落到了弹窗背后的同名元素');

      // 弹窗内元素被遮罩盖住时（selector 只指向背景元素），点击结果带 occluded。
      const covered = (await automation('click', {
        id: view.id,
        selector: '#bg-label',
      })) as { occluded?: string };
      if (!covered?.occluded) {
        throw new Error('背景目标被弹窗遮挡时没有报告 occluded');
      }

      // AntD Select 式透明搜索输入框：按占位文本选中容器，焦点落到内部透明输入框。
      await automation('type', {
        id: view.id,
        selector: 'text=请选择租户',
        text: '透明输入',
      });
      const hiddenValue = await automation('execute', {
        id: view.id,
        script: "document.getElementById('modal-hidden-input').value",
      });
      if (hiddenValue !== '透明输入') {
        throw new Error(`透明输入框没有写入：${String(hiddenValue)}`);
      }
      await automation('execute', {
        id: view.id,
        script: "document.getElementById('modal-root').style.display = 'none'",
      });

      // 虚拟滚动下拉：显式滚轮滚动，以及点击未渲染选项时自动滚动查找。
      await automation('execute', {
        id: view.id,
        script:
          "document.getElementById('vlist').style.display = 'block'; renderV();",
      });
      const scrollBefore = await automation('execute', {
        id: view.id,
        script: "document.getElementById('vlist').scrollTop",
      });
      await automation('scroll', {
        id: view.id,
        selector: '#vlist',
        direction: 'down',
        amount: 60,
      });
      const scrollAfter = await automation('execute', {
        id: view.id,
        script: "document.getElementById('vlist').scrollTop",
      });
      if (!(Number(scrollAfter) > Number(scrollBefore))) {
        throw new Error(
          `显式滚动没有改变下拉位置：${String(scrollBefore)} -> ${String(scrollAfter)}`,
        );
      }
      await automation('execute', {
        id: view.id,
        script:
          "const l = document.getElementById('vlist'); l.scrollTop = 0; renderV();",
      });
      const targetRendered = await automation('execute', {
        id: view.id,
        script: "Boolean(document.getElementById('vopt-35'))",
      });
      if (targetRendered !== false) {
        throw new Error('虚拟列表初始不应渲染末尾选项');
      }
      await automation('click', {
        id: view.id,
        selector: 'text=选项-35',
      });
      const picked = await automation('execute', {
        id: view.id,
        script: "document.getElementById('vlist-picked').textContent",
      });
      if (picked !== '35') {
        const debug = await automation('execute', {
          id: view.id,
          script:
            "JSON.stringify({top: document.getElementById('vlist').scrollTop, ids: Array.from(document.querySelectorAll('#vlist-inner > div')).map((el) => el.id), picked: document.getElementById('vlist-picked').textContent})",
        });
        throw new Error(
          `未自动滚动并选中末尾选项：${String(picked)} debug=${String(debug)}`,
        );
      }
      await automation('execute', {
        id: view.id,
        script: "document.getElementById('vlist').style.display = 'none'",
      });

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
