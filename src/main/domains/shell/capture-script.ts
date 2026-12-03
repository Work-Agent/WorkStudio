/**
 * 等页面稳定：首屏完成且已经有标题或足够的正文（客户端渲染常在 load 之后）。
 * 超时也返回，采集继续。
 */
export function waitForPageReady(): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const done = (): boolean => {
      if (document.readyState !== 'complete') return false;
      const title = (document.title || '').trim();
      const text = (document.body?.innerText || '').trim();
      return title.length > 0 || text.length > 120;
    };
    const tick = (): void => {
      if (done() || Date.now() - started > 2500) {
        resolve(true);
        return;
      }
      setTimeout(tick, 120);
    };
    tick();
  });
}

/**
 * 等页面内容落定：DOM 的生长停下来再交回控制权。
 *
 * `waitForPageReady` 看到标题就收工，但客户端渲染的页面（尤其登录表单）常常
 * 在那之后才出现。采集逐页进行、不怕慢一点，所以多等一个安静窗口。
 */
export function waitForContentSettled(
  quietMs = 400,
  capMs = 2500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    let mark = '';
    let markAt = started;
    const shape = (): string =>
      `${document.body?.innerText.length ?? 0}|${
        document.body?.querySelectorAll('*').length ?? 0
      }`;
    const tick = (): void => {
      const now = Date.now();
      const current = shape();
      if (current !== mark) {
        mark = current;
        markAt = now;
      }
      const ready =
        document.readyState === 'complete' && now - markAt >= quietMs;
      if (ready || now - started >= capMs) {
        resolve(true);
        return;
      }
      setTimeout(tick, 120);
    };
    tick();
  });
}

/**
 * 采集脚本：在页面内把 DOM 读成 Markdown，和标题 / 地址一次取回。
 *
 * 只能在页面里运行（没有 Node、没有外部依赖），宿主用
 * `(${capturePage.toString()})()` 注入，所以函数体内不能引用任何外部变量。
 * 提取规则是保守的：跳过导航 / 页脚 / 表单，正文按块输出，
 * 行内只保留强调、代码、链接与图片。
 */
export function capturePage(): {
  url: string;
  title: string;
  excerpt: string;
  html: string;
  text: string;
  markdown: string;
  icon: string;
} {
  const SKIP = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'CANVAS',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'FORM',
    'BUTTON',
    'INPUT',
    'SELECT',
    'TEXTAREA',
    'NAV',
    'FOOTER',
    'HEADER',
    'ASIDE',
  ]);

  const squash = (value: string): string => value.replace(/\s+/g, ' ').trim();

  const absolute = (value: string | null): string => {
    if (!value) return '';
    try {
      return new URL(value, location.href).href;
    } catch {
      return '';
    }
  };

  const inline = (node: Node): string => {
    if (node.nodeType === 3) return squash(node.nodeValue ?? '');
    if (node.nodeType !== 1) return '';
    const element = node as Element;
    const tag = element.tagName;
    if (SKIP.has(tag)) return '';
    if (tag === 'BR') return '\n';
    const inner = Array.from(element.childNodes).map(inline).join(' ');
    const text = squash(inner);
    if (!text) return '';
    switch (tag) {
      case 'STRONG':
      case 'B':
        return `**${text}**`;
      case 'EM':
      case 'I':
        return `*${text}*`;
      case 'DEL':
      case 'S':
        return `~~${text}~~`;
      case 'CODE':
        return `\`${text}\``;
      case 'A': {
        const href = absolute(element.getAttribute('href'));
        return href ? `[${text}](${href})` : text;
      }
      case 'IMG': {
        const src = absolute(element.getAttribute('src'));
        if (!src) return '';
        return `![${element.getAttribute('alt') ?? ''}](${src})`;
      }
      default:
        return inner;
    }
  };

  const blocks: string[] = [];

  const BLOCK = new Set([
    'P',
    'DIV',
    'SECTION',
    'ARTICLE',
    'UL',
    'OL',
    'PRE',
    'BLOCKQUOTE',
    'TABLE',
    'FIGURE',
    'DL',
  ]);

  const listItem = (li: Element, depth: number): string[] => {
    const parts: string[] = [];
    const nested: Element[] = [];
    const inlineParts: string[] = [];
    for (const child of Array.from(li.childNodes)) {
      if (child.nodeType === 1) {
        const tag = (child as Element).tagName;
        if (tag === 'UL' || tag === 'OL') {
          nested.push(child as Element);
          continue;
        }
        if (BLOCK.has(tag)) {
          walk(child, depth + 1, parts);
          continue;
        }
      }
      const text = squash(inline(child));
      if (text) inlineParts.push(text);
    }
    if (inlineParts.length) parts.unshift(squash(inlineParts.join(' ')));
    const lines = parts.length ? parts : [''];
    const out: string[] = [];
    for (const element of nested) walk(element, depth + 1, out);
    return [...lines, ...out];
  };

  function walk(node: Node, depth: number, out: string[]): void {
    if (node.nodeType === 3) {
      const text = squash(node.nodeValue ?? '');
      if (text) out.push(text);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.tagName;
    if (SKIP.has(tag)) return;

    const heading = /^H([1-6])$/.exec(tag);
    if (heading) {
      const text = squash(inline(element));
      if (text) out.push(`${'#'.repeat(Number(heading[1]))} ${text}`);
      return;
    }
    if (tag === 'P') {
      const text = squash(inline(element));
      if (text) out.push(text);
      return;
    }
    if (tag === 'PRE') {
      const code = (element.textContent ?? '').replace(/^\n+|\s+$/g, '');
      if (code) out.push(['```', code, '```'].join('\n'));
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      const inner: string[] = [];
      for (const child of Array.from(element.childNodes)) {
        walk(child, depth + 1, inner);
      }
      if (inner.length) {
        out.push(
          inner
            .join('\n\n')
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        );
      }
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      let index = 1;
      for (const item of Array.from(element.children)) {
        if (item.tagName !== 'LI') continue;
        const marker = tag === 'OL' ? `${index++}. ` : '- ';
        const lines = listItem(item, depth);
        out.push(
          lines
            .join('\n')
            .split('\n')
            .map((line, position) =>
              position === 0 ? marker + line : `  ${line}`,
            )
            .join('\n'),
        );
      }
      return;
    }
    if (tag === 'HR') {
      out.push('---');
      return;
    }
    if (tag === 'TABLE') {
      const rows: string[][] = [];
      for (const row of Array.from(element.querySelectorAll('tr'))) {
        const cells = Array.from(row.querySelectorAll('th,td')).map((cell) =>
          squash(inline(cell)).replace(/\|/g, '\\|'),
        );
        if (cells.length) rows.push(cells);
      }
      if (rows.length) {
        const width = Math.max(...rows.map((row) => row.length));
        const line = (row: string[]): string =>
          `| ${row.concat(Array(width - row.length).fill('')).join(' | ')} |`;
        out.push(
          [line(rows[0]!), `| ${Array(width).fill('---').join(' | ')} |`]
            .concat(rows.slice(1).map(line))
            .join('\n'),
        );
      }
      return;
    }
    for (const child of Array.from(element.childNodes)) {
      walk(child, depth, out);
    }
  }

  const root =
    document.querySelector('article') ??
    document.querySelector('main') ??
    document.body;
  walk(root, 0, blocks);
  const body = blocks
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const visible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  // 结构索引用的选择器：id 优先，否则最多向上三代（带 class / nth-of-type）。
  const selectorOf = (element: Element): string => {
    const parts: string[] = [];
    let node: Element | null = element;
    for (let depth = 0; node && depth < 3; depth += 1) {
      if (node.id) {
        parts.unshift(`#${node.id}`);
        break;
      }
      const tag = node.tagName;
      let part = tag.toLowerCase();
      const first = node.classList.item(0);
      if (first) part += `.${first}`;
      const parent: Element | null = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter(
          (child: Element) => child.tagName === tag,
        );
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  };

  // 可访问性结构：landmark → 标题层级 → 交互元素，只做索引，不复制正文。
  const structure: string[] = [];
  const seen = new Set<Element>();
  const push = (element: Element): void => {
    if (structure.length >= 40 || seen.has(element) || !visible(element))
      return;
    seen.add(element);
    const role = (
      element.getAttribute('role') || element.tagName.toLowerCase()
    ).trim();
    const interactive = element.matches(
      'a, button, input, select, textarea, [role="button"]',
    );
    const heading = element.querySelector('h1, h2, h3, h4, h5, h6');
    const raw =
      element.getAttribute('aria-label') ||
      element.getAttribute('alt') ||
      (/^H[1-6]$/.test(element.tagName) ? element.textContent : '') ||
      (heading ? heading.textContent : '') ||
      (interactive ? element.textContent : '') ||
      element.getAttribute('placeholder') ||
      element.getAttribute('title') ||
      '';
    const name = squash(raw).slice(0, 60);
    structure.push(`${role}  "${name}"  ${selectorOf(element)}`);
  };
  for (const element of Array.from(
    document.querySelectorAll(
      'main, nav, header, footer, aside, form, article, section[aria-label], [role]',
    ),
  )) {
    push(element);
  }
  for (const element of Array.from(
    document.querySelectorAll('h1, h2, h3, h4, h5, h6'),
  )) {
    push(element);
  }
  for (const element of Array.from(
    document.querySelectorAll(
      'a[href], button, input, select, textarea, [role="button"]',
    ),
  )) {
    push(element);
  }

  const withStructure = structure.length
    ? `${body}\n\n## 可访问性结构\n\n\`\`\`text\n${structure.join('\n')}\n\`\`\``
    : body;

  // 概述：页面声明的 description 优先，否则取正文第一段。
  const described =
    document
      .querySelector('meta[name="description"]')
      ?.getAttribute('content') ||
    document
      .querySelector('meta[property="og:description"]')
      ?.getAttribute('content') ||
    body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !/^(#|```|>|[-*+]\s|\d+[.)]\s)/.test(line)) ||
    '';
  const excerpt = squash(described).slice(0, 160);

  // 站点图标：页面声明的 icon 优先，缺省回落到站点根 favicon。
  const iconOf = (): string => {
    const link = document.querySelector(
      'link[rel~="icon"], link[rel="apple-touch-icon"]',
    );
    const href = link?.getAttribute('href');
    try {
      if (href) return new URL(href, location.href).href;
      return new URL('/favicon.ico', location.href).href;
    } catch {
      return '';
    }
  };

  // 标题兜底：SPA 常常没有 document.title，用 og / 首个 h1 补上。
  const title = (() => {
    const direct = (document.title || '').trim();
    if (direct) return direct;
    const meta =
      document
        .querySelector('meta[property="og:title"]')
        ?.getAttribute('content') ||
      document
        .querySelector('meta[name="twitter:title"]')
        ?.getAttribute('content') ||
      '';
    if (meta.trim()) return meta.trim();
    return (document.querySelector('h1')?.textContent || '').trim();
  })();

  return {
    url: location.href,
    title,
    excerpt,
    html: document.documentElement?.outerHTML ?? '',
    text: document.body?.innerText ?? '',
    markdown: withStructure,
    icon: iconOf(),
  };
}

/**
 * 页面上「可以点的导航类元素」：菜单项 / 树节点 / 标签页 / 导航区按钮。
 *
 * 采集整个站点时，SPA 后台往往没有可爬的 <a href>，只有菜单和按钮；
 * 这里给出一份可点的清单，采集循环按条目依次点击、抓页面、返回。
 * 只收菜单 / 导航区：正文里的按钮（表格行操作、详情、提交）点了会把采集
 * 带进同一张详情页的不同 id，那不是站点的信息架构。
 * 与 capturePage 一样只能自包含（宿主用 toString 注入）。
 */
export function listInteractive(): Array<{
  label: string;
  role: string;
  /** 稳定身份：同一菜单项在不同页面出现时只点一次。 */
  key: string;
  /** 子菜单项：hover 展开，本身不换地址。 */
  submenu: boolean;
}> {
  const DANGER =
    /(删除|移除|退出|登出|注销|清空|重置|delete|remove|logout|log out|sign out|reset)/i;
  // 只认菜单 / 导航区：header 里的「返回、语言、租户」是页级动作，点了会跑偏。
  const NAV =
    'nav, aside, [role="navigation"], [role="menu"], [role="menubar"], [role="tablist"], [role="tree"], [role="treegrid"]';
  const INTRINSIC = new Set(['menuitem', 'treeitem', 'tab']);
  const selector =
    'a[href],[role="menuitem"],[role="treeitem"],[role="tab"],[role="button"],button';
  // 离屏副本（侧栏抽屉常见）靠 right/bottom <= 0 挡掉；折叠在下面的项
  // 允许存在，定位时会 scrollIntoView 再取坐标。
  const visible = (rect: DOMRect): boolean =>
    rect.width >= 4 && rect.height >= 4 && rect.right > 0 && rect.bottom > 0;
  const labelOf = (node: HTMLElement): string =>
    (node.innerText || node.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
  const out: Array<{
    label: string;
    role: string;
    key: string;
    submenu: boolean;
  }> = [];
  const seen = new Set<string>();
  const push = (node: HTMLElement, role: string, submenu: boolean): void => {
    const label = labelOf(node);
    if (!label || label.length > 24) return;
    if (DANGER.test(label)) return;
    const key = `${role}\u0000${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label, role, key, submenu });
  };
  // ① 带语义的菜单 / 标签 / 按钮（Ant / Element 的 role=menuitem 等）。
  for (const element of Array.from(document.querySelectorAll(selector))) {
    const node = element as HTMLElement;
    // <a href> 交给链接采集，这里只负责「点了才知道」的菜单 / 标签 / 按钮。
    if (node.tagName === 'A') continue;
    const role = node.getAttribute('role') || node.tagName.toLowerCase();
    if (!INTRINSIC.has(role) && !node.closest(NAV)) continue;
    if (!visible(node.getBoundingClientRect())) continue;
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    push(
      node,
      role,
      node.hasAttribute('aria-expanded') || node.hasAttribute('aria-haspopup'),
    );
    if (out.length >= 200) return out;
  }
  // ② 没有语义标记的自定义菜单：导航区里 cursor:pointer 的短文本行。
  //    很多后台把侧栏菜单渲染成普通 div（只有点击事件），只能按样式认。
  const scoped = NAV.split(',')
    .map((part) => `${part.trim()} *`)
    .join(',');
  for (const element of Array.from(document.querySelectorAll(scoped))) {
    const node = element as HTMLElement;
    if (node.closest('a[href]')) continue;
    if (!visible(node.getBoundingClientRect())) continue;
    if (getComputedStyle(node).cursor !== 'pointer') continue;
    push(node, 'item', false);
    if (out.length >= 200) return out;
  }
  return out;
}

/**
 * 按「角色 + 标签」定位一个可交互元素，返回视口坐标（元素中心）。
 *
 * 探索不再合成事件：命中、hover、焦点都交给宿主的真实鼠标输入，
 * 这样 hover 展开类菜单、依赖 :hover / 命中测试的组件都能正常响应。
 */
export function locateInteractive(
  label: string,
  role: string,
): { x: number; y: number } | null {
  const NAV =
    'nav, aside, [role="navigation"], [role="menu"], [role="menubar"], [role="tablist"], [role="tree"], [role="treegrid"]';
  const INTRINSIC = new Set(['menuitem', 'treeitem', 'tab']);
  const selector =
    'a[href],[role="menuitem"],[role="treeitem"],[role="tab"],[role="button"],button';
  const labelOf = (node: HTMLElement): string =>
    (node.innerText || node.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
  const pointOf = (node: HTMLElement): { x: number; y: number } | null => {
    // 侧栏 / 菜单常带滚动：先滚到可见位置再取坐标。
    node.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = node.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    if (rect.right <= 0 || rect.bottom <= 0) return null;
    if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
      // 滚不动（不在滚动容器里）：点不到就不要。
      return null;
    }
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  if (role === 'item') {
    // 与 listInteractive 同一套：导航区里 cursor:pointer 的短文本行。
    const scoped = NAV.split(',')
      .map((part) => `${part.trim()} *`)
      .join(',');
    for (const element of Array.from(document.querySelectorAll(scoped))) {
      const node = element as HTMLElement;
      if (node.closest('a[href]')) continue;
      if (labelOf(node) !== label) continue;
      if (getComputedStyle(node).cursor !== 'pointer') continue;
      const point = pointOf(node);
      if (point) return point;
    }
    return null;
  }
  for (const element of Array.from(document.querySelectorAll(selector))) {
    const node = element as HTMLElement;
    if (labelOf(node) !== label) continue;
    const current = node.getAttribute('role') || node.tagName.toLowerCase();
    if (current !== role) continue;
    if (!INTRINSIC.has(role) && !node.closest(NAV)) continue;
    const point = pointOf(node);
    if (point) return point;
  }
  return null;
}
