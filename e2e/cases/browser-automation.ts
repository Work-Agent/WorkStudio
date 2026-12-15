import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCase } from '../runner/contract.ts';

interface ViewInfo {
  id: string;
  title: string;
}

/**
 * 自动化页：下拉只在 mousedown 展开（Ant Design Select 同款），
 * 输入框带 value tracker（React 受控输入同款）——合成事件与直接赋值都会失效，
 * 只有真实输入管线才能打开 / 写入。
 */
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>AUTOMATION</title>
<style>
  #picker { padding: 8px 12px; border: 1px solid #888; width: 160px; }
  #options { list-style: none; margin: 0; padding: 0; width: 160px; border: 1px solid #888; }
  #options li { padding: 8px 12px; }
</style></head>
<body>
  <h1>AUTOMATION</h1>
  <div id="picker">请选择</div>
  <ul id="options" hidden>
    <li class="option" data-value="A">选项 A</li>
    <li class="option" data-value="B">选项 B</li>
  </ul>
  <div id="picked"></div>
  <input id="name" />
  <div id="echo"></div>
  <input id="upload" type="file" style="display:none" />
  <div id="file-info"></div>
  <script>
    const picker = document.getElementById('picker');
    const options = document.getElementById('options');
    const picked = document.getElementById('picked');
    // 模拟 Ant Design Select：打开弹层靠 mousedown，el.click() 不会触发。
    picker.addEventListener('mousedown', () => { options.hidden = false; });
    for (const option of document.querySelectorAll('.option')) {
      option.addEventListener('click', () => {
        picked.textContent = option.dataset.value;
        options.hidden = true;
      });
    }
    // 模拟 React 受控输入：value 的 JS setter 会同时更新 tracker，
    // 随后的 input 事件发现值没变就被吞掉；只有浏览器原生输入能写进 state。
    const input = document.getElementById('name');
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    let tracked = '';
    Object.defineProperty(input, 'value', {
      get() { return descriptor.get.call(this); },
      set(value) { tracked = String(value); descriptor.set.call(this, value); },
    });
    input.addEventListener('input', () => {
      if (input.value === tracked) return;
      tracked = input.value;
      document.getElementById('echo').textContent = input.value;
    });
    // 隐藏的 file input + 原生 change 事件：Ant Design Upload 同款结构。
    const upload = document.getElementById('upload');
    upload.addEventListener('change', () => {
      const file = upload.files && upload.files[0];
      document.getElementById('file-info').textContent = file
        ? file.name + '|' + file.size
        : 'none';
    });
  </script>
</body></html>`;

export default defineCase({
  id: 'browser.automation',
  title: '浏览器自动化（CDP 真实输入）与网页快照保存',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('no address');
    }
    const url = `http://127.0.0.1:${address.port}/`;
    try {
      const workspace = await ctx.legacyBridge.peek<{ id: string }>(
        '/workspaces/current',
      );
      if (!workspace) throw new Error('workspace not ready');
      await ctx.legacyBridge.call(
        `/workspaces/${workspace.id}/sites/web/open`,
        {
          url,
          title: 'AUTOMATION',
        },
      );
      await ctx.waitForPage(new RegExp(String(address.port)));
      const views = await ctx.legacyBridge.peek<ViewInfo[]>('/views');
      const view = views?.find((item) => item.title === 'AUTOMATION');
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

      const attached = await automation('attach', { id: view.id });
      if (!(attached as { attached?: string[] }).attached?.includes(view.id)) {
        throw new Error('自动化附加失败：调试器没有真的挂上');
      }

      const title = await automation('execute', {
        id: view.id,
        script: 'document.title',
      });
      if (title !== 'AUTOMATION') throw new Error(`脚本结果异常：${title}`);

      // ① 下拉必须被真实 mousedown 打开，再被真实点击选中选项。
      await automation('click', { id: view.id, selector: '#picker' });
      const opened = await automation('execute', {
        id: view.id,
        script: '!document.getElementById("options").hidden',
      });
      if (opened !== true)
        throw new Error('mousedown 没有展开下拉：点击不是真实输入');
      await automation('click', {
        id: view.id,
        selector: '.option[data-value="B"]',
      });
      const picked = await automation('execute', {
        id: view.id,
        script: 'document.getElementById("picked").textContent',
      });
      if (picked !== 'B') throw new Error(`选项没选中：${String(picked)}`);

      // ② 受控输入：只有原生输入管线能更新 state。
      await automation('type', {
        id: view.id,
        selector: '#name',
        text: 'hello 世界',
      });
      const typed = await automation('execute', {
        id: view.id,
        script:
          'document.getElementById("name").value + "|" + document.getElementById("echo").textContent',
      });
      if (typed !== 'hello 世界|hello 世界')
        throw new Error(`输入没有进入受控状态：${String(typed)}`);

      // 复输入要覆盖旧值（全选 + insertText），不是追加。
      await automation('type', {
        id: view.id,
        selector: '#name',
        text: 'second',
      });
      const replaced = await automation('execute', {
        id: view.id,
        script:
          'document.getElementById("name").value + "|" + document.getElementById("echo").textContent',
      });
      if (replaced !== 'second|second')
        throw new Error(`复输入没有覆盖旧值：${String(replaced)}`);

      // ③ 文件上传：隐藏的 file input 由 CDP DOM.setFileInputFiles 交给页面。
      const temp = mkdtempSync(join(tmpdir(), 'workstudio-upload-'));
      try {
        const file = join(temp, 'sim-card.xlsx');
        writeFileSync(file, 'hello');
        await automation('upload', {
          id: view.id,
          selector: '#upload',
          path: file,
        });
        const info = await automation('execute', {
          id: view.id,
          script: 'document.getElementById("file-info").textContent',
        });
        if (info !== 'sim-card.xlsx|5')
          throw new Error(`文件没有写进 file input：${String(info)}`);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }

      const detached = await automation('detach', { id: view.id });
      if ((detached as { attached?: string[] }).attached?.includes(view.id)) {
        throw new Error('自动化断开失败：调试器仍然挂着');
      }

      const saved = await ctx.evaluate(async (target) => {
        const captured = await window.workStudio.command(
          'web',
          'web',
          'capture',
          { url: target },
        );
        if (!captured.ok) throw new Error(captured.error.message);
        const result = await window.workStudio.command('web', 'web', 'save', {
          url: target,
        });
        if (!result.ok) throw new Error(result.error.message);
        return result.data as { ref: string };
      }, url);
      const file = fileURLToPath(saved.ref);
      if (!readFileSync(file, 'utf-8').includes('AUTOMATION')) {
        throw new Error('网页快照未写入工作区');
      }
    } finally {
      server.close();
    }
  },
});
