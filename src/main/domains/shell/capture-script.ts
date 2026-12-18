/**
 * 等页面稳定：首屏完成且已经有标题或足够的正文（客户端渲染常在 load 之后）。
 * 同源 iframe 一起看：壳页面本身可能什么都没有，正文与登录表单在子帧里。
 * 超时也返回，采集继续。
 */
export function waitForPageReady(): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const docs = (): Document[] => {
      const out: Document[] = [];
      const seen = new Set<Document>();
      const collect = (doc: Document, depth: number): void => {
        if (!doc || seen.has(doc) || depth > 5) return;
        seen.add(doc);
        out.push(doc);
        let frames: Element[] = [];
        try {
          frames = Array.from(doc.querySelectorAll('iframe,frame'));
        } catch {
          frames = [];
        }
        for (const frame of frames) {
          try {
            const child = (frame as HTMLIFrameElement).contentDocument;
            if (child) collect(child, depth + 1);
          } catch {
            /* 跨域子帧不可读 */
          }
        }
      };
      collect(document, 0);
      return out;
    };
    const done = (): boolean => {
      const list = docs();
      if (list.some((doc) => doc.readyState !== 'complete')) return false;
      const title = list
        .map((doc) => (doc.title || '').trim())
        .find((value) => value.length > 0);
      const text = list
        .map((doc) => doc.body?.innerText || '')
        .join('\n')
        .trim();
      return Boolean(title) || text.length > 120;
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
 * 同源 iframe 一起看：壳页面正文在子帧里，子帧还在长就不能算稳定。
 */
export function waitForContentSettled(
  quietMs = 400,
  capMs = 2500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    let mark = '';
    let markAt = started;
    const docs = (): Document[] => {
      const out: Document[] = [];
      const seen = new Set<Document>();
      const collect = (doc: Document, depth: number): void => {
        if (!doc || seen.has(doc) || depth > 5) return;
        seen.add(doc);
        out.push(doc);
        let frames: Element[] = [];
        try {
          frames = Array.from(doc.querySelectorAll('iframe,frame'));
        } catch {
          frames = [];
        }
        for (const frame of frames) {
          try {
            const child = (frame as HTMLIFrameElement).contentDocument;
            if (child) collect(child, depth + 1);
          } catch {
            /* 跨域子帧不可读 */
          }
        }
      };
      collect(document, 0);
      return out;
    };
    const shape = (list: Document[]): string =>
      list
        .map((doc) => {
          const body = doc.body;
          return `${doc.readyState}:${body?.innerText.length ?? 0}|${
            body?.querySelectorAll('*').length ?? 0
          }`;
        })
        .join(';');
    const tick = (): void => {
      const now = Date.now();
      const list = docs();
      const current = `${list.length}:${shape(list)}`;
      const complete = list.every((doc) => doc.readyState === 'complete');
      if (current !== mark) {
        mark = current;
        markAt = now;
      }
      const ready = complete && now - markAt >= quietMs;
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
 *
 * 同源 iframe 递归合并：壳页面（aspx 后台常见）的正文、登录密码框都在子帧里；
 * 跨域 frame 读不到 contentDocument，按不可见处理。
 */
export function capturePage(): {
  url: string;
  title: string;
  excerpt: string;
  html: string;
  text: string;
  markdown: string;
  icon: string;
  /** 任一可读子帧里有可见的密码输入框：登录页判据。 */
  login: boolean;
  /** 同源子帧（不含主文档）的地址与 HTML：链接发现用各自 base 解析。 */
  frames: Array<{ url: string; html: string }>;
} {
  const allDocs: Document[] = [];
  const collect = (doc: Document, depth: number): void => {
    if (!doc || allDocs.includes(doc) || depth > 5) return;
    allDocs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);
  const urlOf = (doc: Document): string => {
    try {
      return doc.location?.href || doc.URL || location.href;
    } catch {
      return doc.URL || location.href;
    }
  };
  const styleOf = (element: Element): CSSStyleDeclaration | null => {
    const win = element.ownerDocument?.defaultView;
    return win ? win.getComputedStyle(element) : null;
  };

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
  const hidden = (element: Element): boolean => {
    try {
      const check = (element as HTMLElement).checkVisibility;
      if (typeof check !== 'function') return false;
      return !check.call(element, {
        visibilityProperty: true,
        opacityProperty: true,
      });
    } catch {
      return false;
    }
  };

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

  /** 一份文档的正文 Markdown；链接用该文档自己的地址解析。 */
  const markdownOf = (doc: Document): string => {
    const base = urlOf(doc);
    const absolute = (value: string | null): string => {
      if (!value) return '';
      try {
        return new URL(value, base).href;
      } catch {
        return '';
      }
    };
    const inline = (node: Node): string => {
      if (node.nodeType === 3) return squash(node.nodeValue ?? '');
      if (node.nodeType !== 1) return '';
      const element = node as Element;
      const tag = element.tagName;
      if (SKIP.has(tag) || hidden(element)) return '';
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
          // 超长动态参数链接（金蝶 _cnneptstate_ 等）会把正文挤成 URL 噪声，
          // 只保留可读文本；短链接仍按 Markdown 输出。
          if (!href || href.length > 240) return text;
          return `[${text}](${href})`;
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
      if (SKIP.has(tag) || hidden(element)) return;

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
      doc.querySelector('article') ?? doc.querySelector('main') ?? doc.body;
    if (!root) return '';
    walk(root, 0, blocks);
    return blocks
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const bodies = allDocs.map((doc) => markdownOf(doc)).filter(Boolean);
  const body = bodies.join('\n\n').trim();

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
  for (const doc of allDocs) {
    for (const element of Array.from(
      doc.querySelectorAll(
        'main, nav, header, footer, aside, form, article, section[aria-label], [role]',
      ),
    )) {
      push(element);
    }
    for (const element of Array.from(
      doc.querySelectorAll('h1, h2, h3, h4, h5, h6'),
    )) {
      push(element);
    }
    for (const element of Array.from(
      doc.querySelectorAll(
        'a[href], button, input, select, textarea, [role="button"]',
      ),
    )) {
      push(element);
    }
  }

  const withStructure = structure.length
    ? `${body}\n\n## 可访问性结构\n\n\`\`\`text\n${structure.join('\n')}\n\`\`\``
    : body;

  // 概述：页面声明的 description 优先，否则取正文第一段。
  const described =
    allDocs
      .map(
        (doc) =>
          doc
            .querySelector('meta[name="description"]')
            ?.getAttribute('content') ||
          doc
            .querySelector('meta[property="og:description"]')
            ?.getAttribute('content') ||
          '',
      )
      .find((value) => value.trim()) ||
    body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !/^(#|```|>|[-*+]\s|\d+[.)]\s)/.test(line)) ||
    '';
  const excerpt = squash(described).slice(0, 160);

  // 站点图标：页面声明的 icon 优先，缺省回落到站点根 favicon。
  const iconOf = (): string => {
    for (const doc of allDocs) {
      const link = doc.querySelector(
        'link[rel~="icon"], link[rel="apple-touch-icon"]',
      );
      const href = link?.getAttribute('href');
      if (!href) continue;
      try {
        return new URL(href, urlOf(doc)).href;
      } catch {
        /* 坏地址换下一个 */
      }
    }
    try {
      return new URL('/favicon.ico', location.href).href;
    } catch {
      return '';
    }
  };

  // 标题兜底：SPA 常常没有 document.title，用 og / 首个 h1 补上。
  const title = (() => {
    for (const doc of allDocs) {
      const direct = (doc.title || '').trim();
      if (direct) return direct;
      const meta =
        doc
          .querySelector('meta[property="og:title"]')
          ?.getAttribute('content') ||
        doc
          .querySelector('meta[name="twitter:title"]')
          ?.getAttribute('content') ||
        '';
      if (meta.trim()) return meta.trim();
      const h1 = (doc.querySelector('h1')?.textContent || '').trim();
      if (h1) return h1;
    }
    return '';
  })();

  // 登录判据：任一可读文档里有「真正可见」的密码输入框。
  // 隐藏的改密弹窗、浏览器自动填充诱饵框（金蝶页里 7x7、opacity 0.1 的
  // 密码框）都不算：尺寸太小或任一祖先透明 / 隐藏的跳过。
  const visiblePassword = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 16) return false;
    let node: Element | null = element;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 20) {
      guard += 1;
      const style = styleOf(node);
      if (!style) return false;
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      if (Number(style.opacity || '1') < 0.5) return false;
      node = node.parentElement;
    }
    return true;
  };
  const login = allDocs.some((doc) => {
    try {
      return Array.from(doc.querySelectorAll('input[type="password"]')).some(
        visiblePassword,
      );
    } catch {
      return false;
    }
  });

  const text = allDocs
    .map((doc) => (doc.body?.innerText || '').trim())
    .filter(Boolean)
    .join('\n\n');

  return {
    url: location.href,
    title,
    excerpt,
    html: document.documentElement?.outerHTML ?? '',
    text,
    markdown: withStructure,
    icon: iconOf(),
    login,
    frames: allDocs.slice(1).map((doc) => ({
      url: urlOf(doc),
      html: doc.documentElement?.outerHTML ?? '',
    })),
  };
}

/**
 * 页面上「可以点的导航类元素」：菜单项 / 树节点 / 标签页 / 导航区按钮。
 *
 * 采集整个站点时，SPA 后台往往没有可爬的 <a href>，只有菜单和按钮；
 * 这里给出一份可点的清单，采集循环按条目依次点击、抓页面、返回。
 * 只收菜单 / 导航区：正文里的按钮（表格行操作、详情、提交）点了会把采集
 * 带进同一张详情页的不同 id，那不是站点的信息架构。
 * 同源 iframe 一起收：壳页面里的菜单常常在子帧里。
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
  const docs: Document[] = [];
  const seenDocs = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seenDocs.has(doc) || depth > 5) return;
    seenDocs.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);
  const styleOf = (node: HTMLElement): CSSStyleDeclaration | null =>
    node.ownerDocument?.defaultView?.getComputedStyle(node) ?? null;
  // 离屏副本（侧栏抽屉常见）靠 right/bottom <= 0 挡掉；折叠在下面的项
  // 允许存在，定位时会 scrollIntoView 再取坐标。
  const visible = (rect: DOMRect): boolean =>
    rect.width >= 4 && rect.height >= 4 && rect.right > 0 && rect.bottom > 0;
  const labelOf = (node: HTMLElement): string =>
    (node.innerText || node.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
  const frameUrlOf = (doc: Document): string | undefined => {
    if (doc === document) return undefined;
    try {
      return doc.location?.href || undefined;
    } catch {
      return undefined;
    }
  };
  // 元素在自身文档内的唯一 CSS 选择器（id 优先，其次 nth-of-type 路径）。
  const selectorOf = (node: HTMLElement): string => {
    const doc = node.ownerDocument ?? document;
    const unique = (candidate: string): boolean => {
      try {
        return doc.querySelectorAll(candidate).length === 1;
      } catch {
        return false;
      }
    };
    const id = node.getAttribute('id');
    if (id) {
      const candidate = `[id="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      if (unique(candidate)) return candidate;
    }
    const parts: string[] = [];
    let current: Element | null = node;
    while (
      current &&
      current.nodeType === 1 &&
      current !== doc.documentElement
    ) {
      const tag = current.tagName.toLowerCase();
      let index = 1;
      let previous = current.previousElementSibling;
      while (previous) {
        if (previous.tagName === current.tagName) index += 1;
        previous = previous.previousElementSibling;
      }
      parts.unshift(`${tag}:nth-of-type(${index})`);
      const candidate = parts.join(' > ');
      if (unique(candidate)) return candidate;
      current = current.parentElement;
    }
    return parts.join(' > ');
  };
  const out: Array<{
    label: string;
    role: string;
    key: string;
    submenu: boolean;
    selector: string;
    frameUrl?: string;
  }> = [];
  const seen = new Set<string>();
  const push = (
    node: HTMLElement,
    role: string,
    submenu: boolean,
    doc: Document,
  ): void => {
    const label = labelOf(node);
    if (!label || label.length > 24) return;
    if (DANGER.test(label)) return;
    const key = `${role}\u0000${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    const frameUrl = frameUrlOf(doc);
    out.push({
      label,
      role,
      key,
      submenu,
      selector: selectorOf(node),
      ...(frameUrl ? { frameUrl } : {}),
    });
  };
  // ① 带语义的菜单 / 标签 / 按钮（Ant / Element 的 role=menuitem 等）。
  for (const doc of docs) {
    for (const element of Array.from(doc.querySelectorAll(selector))) {
      const node = element as HTMLElement;
      // <a href> 交给链接采集，这里只负责「点了才知道」的菜单 / 标签 / 按钮。
      if (node.tagName === 'A') continue;
      if (node.closest('[data-ws-skip-explore]')) continue;
      const role = node.getAttribute('role') || node.tagName.toLowerCase();
      if (!INTRINSIC.has(role) && !node.closest(NAV)) continue;
      if (!visible(node.getBoundingClientRect())) continue;
      const style = styleOf(node);
      if (!style || style.visibility === 'hidden' || style.display === 'none') {
        continue;
      }
      push(
        node,
        role,
        node.hasAttribute('aria-expanded') ||
          node.hasAttribute('aria-haspopup'),
        doc,
      );
      if (out.length >= 200) return out;
    }
  }
  // ② 没有语义标记的自定义菜单：导航区里 cursor:pointer 的短文本行。
  //    很多后台把侧栏菜单渲染成普通 div（只有点击事件），只能按样式认。
  const scoped = NAV.split(',')
    .map((part) => `${part.trim()} *`)
    .join(',');
  for (const doc of docs) {
    for (const element of Array.from(doc.querySelectorAll(scoped))) {
      const node = element as HTMLElement;
      if (node.closest('a[href]')) continue;
      if (node.closest('[data-ws-skip-explore]')) continue;
      if (!visible(node.getBoundingClientRect())) continue;
      const style = styleOf(node);
      if (!style || style.cursor !== 'pointer') continue;
      push(node, 'item', false, doc);
      if (out.length >= 200) return out;
    }
  }
  return out;
}

/**
 * 按「角色 + 标签」定位一个可交互元素，返回视口坐标（元素中心）。
 *
 * 探索不再合成事件：命中、hover、焦点都交给宿主的真实鼠标输入，
 * 这样 hover 展开类菜单、依赖 :hover / 命中测试的组件都能正常响应。
 * 元素在 iframe 里时把各层 frame 的视口偏移累加到顶层坐标上。
 */
export function locateInteractive(
  label: string,
  role: string,
  frameUrl?: string,
): { x: number; y: number } | null {
  const NAV =
    'nav, aside, [role="navigation"], [role="menu"], [role="menubar"], [role="tablist"], [role="tree"], [role="treegrid"]';
  const INTRINSIC = new Set(['menuitem', 'treeitem', 'tab']);
  const selector =
    'a[href],[role="menuitem"],[role="treeitem"],[role="tab"],[role="button"],button';
  const docs: Document[] = [];
  const seenDocs = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seenDocs.has(doc) || depth > 5) return;
    seenDocs.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);
  const styleOf = (node: HTMLElement): CSSStyleDeclaration | null =>
    node.ownerDocument?.defaultView?.getComputedStyle(node) ?? null;
  const labelOf = (node: HTMLElement): string =>
    (node.innerText || node.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
  const frameParent = (doc: Document): HTMLElement | null => {
    try {
      return (doc.defaultView?.frameElement as HTMLElement | null) ?? null;
    } catch {
      return null;
    }
  };
  /** 元素所在文档在顶层视口里的偏移（各层 frame 的 rect + client 累加）。 */
  const offsetOf = (doc: Document): { x: number; y: number } | null => {
    let x = 0;
    let y = 0;
    let current: Document | null = doc;
    let guard = 0;
    while (current && current !== document) {
      guard += 1;
      if (guard > 8) return null;
      const frame = frameParent(current);
      if (!frame) return null;
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      current = frame.ownerDocument;
    }
    return current === document ? { x, y } : null;
  };
  /** 先滚进自己文档的可见区，再把各层 frame 滚进父文档可见区。 */
  const reveal = (node: HTMLElement): void => {
    node.scrollIntoView({ block: 'center', inline: 'center' });
    let frame = frameParent(node.ownerDocument ?? document);
    let guard = 0;
    while (frame && guard < 8) {
      guard += 1;
      frame.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      frame = frameParent(frame.ownerDocument);
    }
  };
  const pointOf = (node: HTMLElement): { x: number; y: number } | null => {
    // 侧栏 / 菜单常带滚动：先滚到可见位置再取坐标。
    reveal(node);
    const offset = offsetOf(node.ownerDocument ?? document);
    if (!offset) return null;
    const rect = node.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    const x = offset.x + rect.left + rect.width / 2;
    const y = offset.y + rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      // 滚不动（不在滚动容器里）：点不到就不要。
      return null;
    }
    return { x, y };
  };
  if (role === 'item') {
    // 与 listInteractive 同一套：导航区里 cursor:pointer 的短文本行。
    const scoped = NAV.split(',')
      .map((part) => `${part.trim()} *`)
      .join(',');
    for (const doc of docs) {
      if (frameUrl && doc.location.href !== frameUrl) continue;
      for (const element of Array.from(doc.querySelectorAll(scoped))) {
        const node = element as HTMLElement;
        if (node.closest('a[href]')) continue;
        if (node.closest('[data-ws-skip-explore]')) continue;
        if (labelOf(node) !== label) continue;
        const style = styleOf(node);
        if (!style || style.cursor !== 'pointer') continue;
        const point = pointOf(node);
        if (point) return point;
      }
    }
    return null;
  }
  for (const doc of docs) {
    if (frameUrl && doc.location.href !== frameUrl) continue;
    for (const element of Array.from(doc.querySelectorAll(selector))) {
      const node = element as HTMLElement;
      if (node.closest('[data-ws-skip-explore]')) continue;
      if (labelOf(node) !== label) continue;
      const current = node.getAttribute('role') || node.tagName.toLowerCase();
      if (current !== role) continue;
      if (!INTRINSIC.has(role) && !node.closest(NAV)) continue;
      const point = pointOf(node);
      if (point) return point;
    }
  }
  return null;
}

/**
 * 记录当前自定义 tabs 里处于激活态的 tab：给它的节点/子节点一个可恢复选择器。
 *
 * 同 URL 的 SPA 点开菜单后，初始屏（主控台）通常还留在 tab strip 里；
 * 恢复菜单只要用真实鼠标点回这个 tab，不能重载任何文档（会掉登录）。
 */
export function markActiveTab(): {
  selector: string;
  label: string;
  role: string;
} | null {
  const docs: Document[] = [];
  const seen = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seen.has(doc) || depth > 5) return;
    seen.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);
  const selectors = [
    '.k-tabstrip-items > li.k-state-active',
    '[role="tab"][aria-selected="true"]',
    '.k-tabstrip-items > li.k-tab-on-top',
    '.k-tabstrip > ul > li.k-state-active',
  ];
  for (const doc of docs) {
    for (const selector of selectors) {
      let element: Element | null = null;
      try {
        element = doc.querySelector(selector);
      } catch {
        element = null;
      }
      if (!element) continue;
      // 标为「恢复入口」：菜单探索不能再把它当菜单项点（否则会误触/提前恢复）。
      element.setAttribute('data-ws-skip-explore', '1');
      const rawLabel = (
        (element as HTMLElement).innerText ||
        element.getAttribute('aria-label') ||
        element.getAttribute('title') ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      // 图标字体的 tab 文本可能是 "_" / 单字符符号：没有语义时留空，
      // 重放仍优先使用 selector（图标 tab 子节点可见）。
      const label = /^[\s_\-·•.,，。\\/]+$/.test(rawLabel)
        ? ''
        : rawLabel.slice(0, 24);
      const role = element.getAttribute('role') || 'tab';
      const id = element.getAttribute('id');
      if (id) {
        return {
          selector: `[id="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
          label,
          role,
        };
      }
      element.setAttribute('data-ws-restore-tab', '1');
      return { selector: '[data-ws-restore-tab="1"]', label, role };
    }
  }
  return null;
}

/**
 * 算出「激活 tab」可点击子节点的顶层视口坐标：
 * tab 本身可能宽度为 0（只有图标/内部 span 可见），优先取第一个可见子节点。
 */
export function tabClickPoint(
  selector: string,
): { x: number; y: number } | null {
  const docs: Document[] = [];
  const seen = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seen.has(doc) || depth > 5) return;
    seen.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);
  const frameParent = (doc: Document): HTMLElement | null => {
    try {
      return (doc.defaultView?.frameElement as HTMLElement | null) ?? null;
    } catch {
      return null;
    }
  };
  const offsetOf = (doc: Document): { x: number; y: number } | null => {
    let x = 0;
    let y = 0;
    let current: Document | null = doc;
    let guard = 0;
    while (current && current !== document) {
      guard += 1;
      if (guard > 8) return null;
      const frame = frameParent(current);
      if (!frame) return null;
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      current = frame.ownerDocument;
    }
    return current === document ? { x, y } : null;
  };
  for (const doc of docs) {
    let element: Element | null = null;
    try {
      element = doc.querySelector(selector);
    } catch {
      continue;
    }
    if (!element) continue;
    const nodes: Element[] = [
      ...Array.from(element.querySelectorAll('*')),
      element,
    ];
    let picked: Element | null = null;
    for (const node of nodes) {
      const win = node.ownerDocument?.defaultView;
      const style = win?.getComputedStyle(node);
      if (!style || style.display === 'none' || style.visibility === 'hidden') {
        continue;
      }
      const rect = node.getBoundingClientRect();
      if (rect.width >= 4 && rect.height >= 4) {
        picked = node;
        break;
      }
    }
    if (!picked) continue;
    const offset = offsetOf(doc);
    if (!offset) return null;
    const rect = picked.getBoundingClientRect();
    const x = offset.x + rect.left + rect.width / 2;
    const y = offset.y + rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return null;
    }
    return { x, y };
  }
  return null;
}

/**
 * 解析页面交互目标：CSS 选择器（默认）、`text=…` 或 `xpath=…`，
 * 在同源子帧里一起查找并优先选可见目标；返回顶层视口坐标或焦点结果。
 *
 * 后台若把业务内容放在同源 iframe（金蝶等），选择器只查顶层文档会永远找不到，
 * 所以所有 browser_* 操作统一经过这里。
 */
export function interactTarget(
  selector: string,
  mode: 'point' | 'focus' | 'focused',
):
  | { x: number; y: number; occluded?: string }
  | { ok: boolean; error?: string }
  | { focused: boolean } {
  const docs: Document[] = [];
  const seen = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seen.has(doc) || depth > 5) return;
    seen.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* 跨域子帧不可读 */
      }
    }
  };
  collect(document, 0);

  const raw = selector.trim();
  const parseText = (value: string): string => {
    let text = value.trim();
    if (
      text.length >= 2 &&
      ((text.startsWith('"') && text.endsWith('"')) ||
        (text.startsWith("'") && text.endsWith("'")))
    ) {
      text = text.slice(1, -1);
    }
    return text.replace(/\s+/g, ' ').trim();
  };
  const normalizeText = (value: string): string =>
    value.replace(/\s+/g, ' ').trim();
  type Kind = 'css' | 'text' | 'xpath';
  let kind: Kind = 'css';
  let query = raw;
  const lower = raw.toLowerCase();
  if (lower.startsWith('text=')) {
    kind = 'text';
    query = parseText(raw.slice(5));
  } else if (lower.startsWith('xpath=')) {
    kind = 'xpath';
    query = raw.slice(6).trim();
  } else if (lower.startsWith('css=')) {
    kind = 'css';
    query = raw.slice(4).trim();
  }
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'HEAD',
    'META',
    'LINK',
    'TITLE',
  ]);
  const matchesIn = (doc: Document): Element[] => {
    if (kind === 'css') {
      if (!query) return [];
      try {
        return Array.from(doc.querySelectorAll(query));
      } catch {
        return [];
      }
    }
    if (kind === 'xpath') {
      if (!query) return [];
      try {
        const result = doc.evaluate(
          query,
          doc,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null,
        );
        const out: Element[] = [];
        for (let i = 0; i < Math.min(result.snapshotLength, 300); i += 1) {
          const node = result.snapshotItem(i);
          if (!node) continue;
          const element =
            node.nodeType === 1
              ? (node as Element)
              : (node.parentElement ?? null);
          if (element) out.push(element);
        }
        return out;
      } catch {
        return [];
      }
    }
    // text=：先找精确文本节点，再退回包含匹配；叶子元素优先（点它会冒泡到链接/菜单）。
    if (!query) return [];
    const exact: Element[] = [];
    const partial: Element[] = [];
    let elements: Element[] = [];
    try {
      elements = Array.from(doc.querySelectorAll('body *'));
    } catch {
      elements = [];
    }
    for (const element of elements) {
      if (SKIP_TAGS.has(element.tagName)) continue;
      const text = normalizeText(
        (element as HTMLElement).innerText || element.textContent || '',
      );
      if (!text) continue;
      if (text === query) exact.push(element);
      else if (text.includes(query)) partial.push(element);
      if (exact.length + partial.length >= 500) break;
    }
    const score = (element: Element): number => {
      const style =
        element.ownerDocument?.defaultView?.getComputedStyle(element);
      const interactive =
        element.matches(
          'a,button,input,select,textarea,[role="menuitem"],[role="tab"],[role="treeitem"],[role="button"],[role="link"]',
        ) ||
        style?.cursor === 'pointer' ||
        Boolean(
          element.closest(
            'a,button,[role="menuitem"],[role="tab"],[role="treeitem"],[role="button"]',
          ),
        );
      const leaf = !Array.from(element.children).some(
        (child) =>
          normalizeText(
            (child as HTMLElement).innerText || child.textContent || '',
          ) === query,
      );
      let area = 0;
      try {
        const rect = element.getBoundingClientRect();
        area = rect.width * rect.height;
      } catch {
        area = 0;
      }
      return (
        (leaf ? 0 : 1000000) +
        (interactive ? 0 : 100000) +
        Math.min(area, 99999)
      );
    };
    exact.sort((a, b) => score(a) - score(b));
    partial.sort((a, b) => score(a) - score(b));
    // 只要存在精确文本候选，就不能退而选包含该文本的祖先容器（否则会点到容器中心）。
    return exact.length > 0 ? exact : partial;
  };
  const visibleBox = (
    element: Element,
  ): { visual: Element; rect: DOMRect } | null => {
    const visible = (candidate: Element): DOMRect | null => {
      const style =
        candidate.ownerDocument?.defaultView?.getComputedStyle(candidate);
      if (!style) return null;
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity) === 0
      ) {
        return null;
      }
      try {
        const check = (candidate as HTMLElement).checkVisibility;
        if (
          typeof check === 'function' &&
          !check.call(candidate, {
            visibilityProperty: true,
            opacityProperty: true,
          })
        ) {
          return null;
        }
      } catch {
        /* 老环境没有 checkVisibility 时退回 rect 判断 */
      }
      const rect = candidate.getBoundingClientRect();
      return rect.width >= 2 && rect.height >= 2 ? rect : null;
    };
    const own = visible(element);
    if (own) return { visual: element, rect: own };
    // 零宽度的 tab li（只有图标子节点可见）：点击子节点。
    let children: Element[] = [];
    try {
      children = Array.from(element.querySelectorAll('*'));
    } catch {
      children = [];
    }
    for (const child of children) {
      const rect = visible(child);
      if (rect) return { visual: child, rect };
    }
    return null;
  };
  const frameParent = (doc: Document): HTMLElement | null => {
    try {
      return (doc.defaultView?.frameElement as HTMLElement | null) ?? null;
    } catch {
      return null;
    }
  };
  const offsetOf = (doc: Document): { x: number; y: number } | null => {
    let x = 0;
    let y = 0;
    let current: Document | null = doc;
    let guard = 0;
    while (current && current !== document) {
      guard += 1;
      if (guard > 8) return null;
      const frame = frameParent(current);
      if (!frame) return null;
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      current = frame.ownerDocument;
    }
    return current === document ? { x, y } : null;
  };
  const reveal = (element: Element): void => {
    try {
      element.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* ignore */
    }
    let frame = frameParent(element.ownerDocument ?? document);
    let guard = 0;
    while (frame && guard < 8) {
      guard += 1;
      try {
        frame.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {
        /* ignore */
      }
      frame = frameParent(frame.ownerDocument);
    }
  };
  const hitAt = (doc: Document, x: number, y: number): Element | null => {
    let element: Element | null = null;
    try {
      element = doc.elementFromPoint(x, y);
    } catch {
      return null;
    }
    if (!element) return null;
    if (element.tagName === 'IFRAME' || element.tagName === 'FRAME') {
      try {
        const child = (element as HTMLIFrameElement).contentDocument;
        if (child) {
          const rect = element.getBoundingClientRect();
          const nested = hitAt(
            child,
            x - rect.left - (element as HTMLIFrameElement).clientLeft,
            y - rect.top - (element as HTMLIFrameElement).clientTop,
          );
          if (nested) return nested;
        }
      } catch {
        /* 跨域子帧按命中 iframe 本身处理 */
      }
    }
    return element;
  };

  const hitMatches = (
    hit: Element | null,
    element: Element,
    visual: Element,
  ): boolean => {
    if (!hit) return false;
    // 命中 body/html 说明目标没有可接收指针事件的可视层（被遮罩或 pointer-events:none 穿透）。
    if (hit === document.body || hit === document.documentElement) return false;
    if (hit === element || hit === visual) return true;
    if (element.contains(hit) || visual.contains(hit)) return true;
    // 只有可交互祖先（按钮/label 等）被命中时才允许点它的子目标；
    // 列表容器/滚动容器命中说明目标被裁剪或遮挡，不能算真实可点击。
    if (!hit.contains(element) && !hit.contains(visual)) return false;
    return hit.matches(
      'button,a,label,input,select,textarea,[role="button"],[role="tab"],[role="menuitem"],[role="treeitem"],[role="option"]',
    );
  };
  const describeHit = (hit: Element | null): string => {
    if (!hit) return '未知元素';
    const tag = hit.tagName.toLowerCase();
    const text = (hit.textContent || hit.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    return tag + (text ? '「' + text + '」' : '');
  };
  const editableOf = (element: Element): boolean => {
    if (element instanceof HTMLInputElement) {
      return (
        [
          'text',
          'number',
          'search',
          'email',
          'password',
          'tel',
          'url',
          'date',
          'datetime-local',
          'month',
          'week',
          'time',
        ].includes(element.type) &&
        !element.disabled &&
        !element.readOnly
      );
    }
    if (element instanceof HTMLTextAreaElement) {
      return !element.disabled && !element.readOnly;
    }
    return element instanceof HTMLElement && element.isContentEditable;
  };
  type Candidate = {
    element: Element;
    doc: Document;
    visual: Element;
    x?: number;
    y?: number;
    hit?: Element | null;
    hitTestable?: boolean;
  };
  const pointOf = (candidate: Candidate): Candidate => {
    let box = visibleBox(candidate.element);
    if (!box) return candidate;
    let offset = offsetOf(candidate.doc);
    if (!offset) return candidate;
    let rect = box.visual.getBoundingClientRect();
    let x = offset.x + rect.left + rect.width / 2;
    let y = offset.y + rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      reveal(box.visual);
      offset = offsetOf(candidate.doc);
      box = visibleBox(candidate.element);
      if (!offset || !box) return candidate;
      rect = box.visual.getBoundingClientRect();
      x = offset.x + rect.left + rect.width / 2;
      y = offset.y + rect.top + rect.height / 2;
    }
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return candidate;
    }
    candidate.visual = box.visual;
    candidate.x = x;
    candidate.y = y;
    candidate.hit = hitAt(document, x, y);
    candidate.hitTestable = hitMatches(
      candidate.hit,
      candidate.element,
      box.visual,
    );
    return candidate;
  };
  const associatedEditable = (element: Element): Element | null => {
    if (editableOf(element)) return element;
    let scope: Element | null = element;
    for (let depth = 0; scope && depth < 4; depth += 1) {
      let found: Element | null = null;
      try {
        found = scope.querySelector(
          'input,textarea,[contenteditable="true"],[contenteditable=""]',
        );
      } catch {
        found = null;
      }
      if (found && editableOf(found)) return found;
      scope = scope.parentElement;
    }
    return null;
  };
  const isFocusMode = mode === 'focus' || mode === 'focused';
  let chosen: Candidate | null = null;
  let fallback: Candidate | null = null;
  let invisibleEditable: Candidate | null = null;
  outer: for (const doc of docs) {
    for (const candidate of matchesIn(doc)) {
      const box = visibleBox(candidate);
      if (!box) {
        if (isFocusMode && !invisibleEditable && editableOf(candidate)) {
          invisibleEditable = {
            element: candidate,
            doc,
            visual: candidate,
          };
        }
        continue;
      }
      const scored = pointOf({
        element: candidate,
        doc,
        visual: box.visual,
      });
      if (scored.x === undefined || scored.y === undefined) continue;
      if (!fallback) fallback = scored;
      // 背景同名元素/输入框会先出现在 DOM 里，但真实命中点落在弹窗/遮罩上；
      // 优先挑真实可命中的候选（弹窗顶层），避免误选被盖住的页面元素。
      if (scored.hitTestable) {
        chosen = scored;
        break outer;
      }
    }
  }
  if (!chosen) {
    if (isFocusMode && invisibleEditable) chosen = invisibleEditable;
    else chosen = fallback;
  }
  if (!chosen) {
    const message =
      kind === 'css' && !query
        ? `找不到元素：${selector}`
        : `找不到元素：${selector}（已搜索当前页面及同源子帧）`;
    return mode === 'focused'
      ? { focused: false }
      : { ok: false, error: message };
  }
  const focusElement = associatedEditable(chosen.element) ?? chosen.element;
  if (mode === 'focus') {
    const activeDoc = focusElement.ownerDocument ?? chosen.doc;
    try {
      (focusElement as HTMLElement).focus({ preventScroll: true });
    } catch {
      return { ok: false, error: `元素无法聚焦：${selector}` };
    }
    const active = activeDoc.activeElement;
    const focused =
      active === focusElement ||
      (active ? focusElement.contains(active) : false);
    return focused
      ? { ok: true }
      : { ok: false, error: `输入框未获得焦点，已取消输入` };
  }
  if (mode === 'focused') {
    const owner = focusElement.ownerDocument ?? chosen.doc;
    const active = owner.activeElement;
    return {
      focused:
        active === focusElement ||
        (active ? focusElement.contains(active) : false),
    };
  }
  if (chosen.x === undefined || chosen.y === undefined) {
    return { ok: false, error: `元素滚不进可见区域：${selector}` };
  }
  if (chosen.hitTestable) return { x: chosen.x, y: chosen.y };
  return {
    x: chosen.x,
    y: chosen.y,
    occluded: describeHit(chosen.hit ?? null),
  };
}

/**
 * 定位/步进滚动弹层里的可滚动容器（下拉框、虚拟列表、菜单、弹出层）。
 *
 * `overlay-point` 返回最上层可滚动弹层的中心点（找不到时退回页面中心）；
 * `overlay-step` 把最上层弹层向下滚一屏，供点击前自动寻找尚未渲染的选项。
 */
export function scrollControl(
  mode: 'overlay-point' | 'overlay-step',
):
  | { x: number; y: number; label: string }
  | { moved: boolean; label?: string } {
  const docs: Document[] = [];
  const seen = new Set<Document>();
  const collect = (doc: Document, depth: number): void => {
    if (!doc || seen.has(doc) || depth > 5) return;
    seen.add(doc);
    docs.push(doc);
    let frames: Element[] = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) collect(child, depth + 1);
      } catch {
        /* cross-origin frame */
      }
    }
  };
  collect(document, 0);
  const frameParent = (doc: Document): HTMLElement | null => {
    try {
      return (doc.defaultView?.frameElement as HTMLElement | null) ?? null;
    } catch {
      return null;
    }
  };
  const offsetOf = (doc: Document): { x: number; y: number } => {
    let x = 0;
    let y = 0;
    let current: Document | null = doc;
    let guard = 0;
    while (current && current !== document) {
      guard += 1;
      if (guard > 8) break;
      const frame = frameParent(current);
      if (!frame) break;
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      current = frame.ownerDocument;
    }
    return { x, y };
  };
  const OVERLAY_HINT =
    /dropdown|select|popup|popper|listbox|options|virtual-list|menu|tree|picker|combobox/i;
  const isVisible = (el: Element): boolean => {
    const win = el.ownerDocument?.defaultView;
    const style = win?.getComputedStyle(el);
    if (!style) return false;
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    if (rect.bottom <= 0 || rect.right <= 0) return false;
    if (rect.top >= innerHeight || rect.left >= innerWidth) return false;
    return true;
  };
  let best: { el: HTMLElement; doc: Document; score: number } | null = null;
  for (const doc of docs) {
    let elements: Element[] = [];
    try {
      elements = Array.from(doc.querySelectorAll('*'));
    } catch {
      elements = [];
    }
    for (const element of elements) {
      if (element === doc.body || element === doc.documentElement) continue;
      const el = element as HTMLElement;
      const style = doc.defaultView?.getComputedStyle(el);
      if (!style) continue;
      if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
      if (el.scrollHeight <= el.clientHeight + 4) continue;
      if (!isVisible(el)) continue;
      let score = 0;
      const role = (el.getAttribute('role') || '').toLowerCase();
      const cls = `${String(el.className || '')} ${el.id || ''}`;
      if (/listbox|menu|tree|treegrid/.test(role)) score += 40;
      if (OVERLAY_HINT.test(cls)) score += 25;
      let node: HTMLElement | null = el;
      for (let depth = 0; node && depth < 6; depth += 1) {
        const parentStyle =
          node.ownerDocument?.defaultView?.getComputedStyle(node);
        if (parentStyle && parentStyle.position === 'fixed') score += 15;
        if (parentStyle && parentStyle.position === 'absolute') score += 8;
        if (node !== el) {
          const parentHint = `${node.getAttribute('role') || ''} ${String(
            node.className || '',
          )} ${node.id || ''}`;
          if (OVERLAY_HINT.test(parentHint)) score += 20;
        }
        node = node.parentElement;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < innerWidth * 0.95 || rect.height < innerHeight * 0.95) {
        score += 10;
      }
      // 同分时偏好 DOM 里靠后的弹层（portal 一般追加在 body 末尾）。
      if (!best || score >= best.score) best = { el, doc, score };
    }
  }
  if (!best) {
    if (mode === 'overlay-step') return { moved: false };
    return {
      x: Math.round(innerWidth / 2),
      y: Math.round(innerHeight / 2),
      label: 'page',
    };
  }
  if (mode === 'overlay-step') {
    const before = best.el.scrollTop;
    best.el.scrollBy(0, Math.max(60, Math.floor(best.el.clientHeight * 0.8)));
    const label = `${String(best.el.className || best.el.id || best.el.tagName).slice(0, 40)}`;
    return { moved: best.el.scrollTop !== before, label };
  }
  const rect = best.el.getBoundingClientRect();
  const offset = offsetOf(best.doc);
  const left = Math.max(0, offset.x + rect.left);
  const top = Math.max(0, offset.y + rect.top);
  const right = Math.min(innerWidth, offset.x + rect.right);
  const bottom = Math.min(innerHeight, offset.y + rect.bottom);
  return {
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2),
    label: `${String(best.el.className || best.el.id || best.el.tagName).slice(0, 40)}`,
  };
}
