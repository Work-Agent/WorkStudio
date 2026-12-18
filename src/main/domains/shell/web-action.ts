import type { WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Action = 'click' | 'type' | 'upload' | 'highlight';
export type WebActionReview = {
  signal?: AbortSignal;
  submit?: boolean;
  verifyTarget?: (url: string) => void;
  verifyScreen?: () => Promise<void>;
  target: (label: string) => void;
  confirm: (info: {
    origin: string;
    label: string;
    destination?: string;
  }) => Promise<void>;
};

// 仅在隔离世界中运行。标记层不接收事件，不读取输入值，不改动业务元素。
function webMarker(
  mode: 'show' | 'check' | 'release' | 'clear',
  token: string,
  selector: string,
  action: Action,
) {
  type Marker = {
    token: string;
    action: Action;
    element: Element;
    clear: () => void;
    release: () => void;
  };
  const scope = window as Window & { titanMarker?: Marker };
  const previous = scope.titanMarker;
  if (mode === 'clear' || mode === 'release') {
    if (
      previous &&
      (token ? previous.token === token : previous.action === 'highlight')
    ) {
      if (mode === 'clear') previous.clear();
      else previous.release();
    }
    return null;
  }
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
  const lower = raw.toLowerCase();
  type Kind = 'css' | 'text' | 'xpath';
  let kind: Kind = 'css';
  let query = raw;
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
  const normalizeText = (value: string): string =>
    value.replace(/\s+/g, ' ').trim();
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
          const item = result.snapshotItem(i);
          if (!item) continue;
          const element =
            item.nodeType === 1
              ? (item as Element)
              : (item.parentElement ?? null);
          if (element) out.push(element);
        }
        return out;
      } catch {
        return [];
      }
    }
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
  const visibleStyle = (element: Element): boolean => {
    const style = element.ownerDocument?.defaultView?.getComputedStyle(element);
    if (!style) return false;
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    try {
      const check = (element as HTMLElement).checkVisibility;
      if (
        typeof check === 'function' &&
        !check.call(element, {
          visibilityProperty: true,
          opacityProperty: true,
        })
      ) {
        return false;
      }
    } catch {
      /* fallback */
    }
    return true;
  };
  const visualOf = (element: Element): Element | null => {
    if (visibleStyle(element)) {
      const rect = element.getBoundingClientRect();
      if (rect.width >= 2 && rect.height >= 2) return element;
    }
    let children: Element[] = [];
    try {
      children = Array.from(element.querySelectorAll('*'));
    } catch {
      children = [];
    }
    for (const child of children) {
      if (!visibleStyle(child)) continue;
      const rect = child.getBoundingClientRect();
      if (rect.width >= 2 && rect.height >= 2) return child;
    }
    if (element instanceof HTMLInputElement && element.type === 'file') {
      const label = element.labels?.[0] ?? null;
      if (label && visibleStyle(label)) return label;
    }
    return null;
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
  const frameParent = (owner: Document): HTMLElement | null => {
    try {
      return (owner.defaultView?.frameElement as HTMLElement | null) ?? null;
    } catch {
      return null;
    }
  };
  const offsetOf = (owner: Document): { x: number; y: number } => {
    let x = 0;
    let y = 0;
    let current: Document | null = owner;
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
  const hitAt = (owner: Document, x: number, y: number): Element | null => {
    let element: Element | null = null;
    try {
      element = owner.elementFromPoint(x, y);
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
        /* cross-origin iframe */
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
  type Resolved = {
    element: Element;
    doc: Document;
    visual: Element;
  };
  const resolve = (): Resolved | null => {
    let fallback: Resolved | null = null;
    let invisible: Resolved | null = null;
    for (const doc of docs) {
      for (const candidate of matchesIn(doc)) {
        const element =
          action === 'type'
            ? (associatedEditable(candidate) ?? candidate)
            : candidate;
        const visual = visualOf(element);
        if (!visual) {
          if (
            !invisible &&
            ((action === 'type' && editableOf(element)) ||
              (action === 'upload' &&
                element instanceof HTMLInputElement &&
                element.type === 'file'))
          ) {
            invisible = { element, doc, visual: element };
          }
          continue;
        }
        const resolved = { element, doc, visual };
        if (!fallback) fallback = resolved;
        const rect = visual.getBoundingClientRect();
        const offset = offsetOf(doc);
        const x = offset.x + rect.left + rect.width / 2;
        const y = offset.y + rect.top + rect.height / 2;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
        const hit = hitAt(document, x, y);
        if (hitMatches(hit, element, visual)) return resolved;
      }
    }
    // 弹窗/下拉里被背景同名元素先命中的情况已优先挑真实可命中的候选；
    // 隐藏输入框（AntD Select 的透明搜索框、文件输入框）保留回退。
    return action === 'type' || action === 'upload'
      ? (invisible ?? fallback)
      : fallback;
  };
  const resolved = resolve();
  if (!resolved) return null;
  const { element: node, doc, visual } = resolved;
  if (
    mode === 'check' &&
    (previous?.token !== token || previous.element !== node)
  )
    return null;
  const button = node.closest('button,a,input,[role=button],label') ?? node;
  const input = button instanceof HTMLInputElement;
  const form =
    input || button instanceof HTMLButtonElement ? button.form : null;
  const submit =
    !!form &&
    (button instanceof HTMLButtonElement || input) &&
    ['submit', 'image'].includes(button.type);
  const label =
    action === 'highlight' || (action === 'type' && !input)
      ? ''
      : (
          button.getAttribute('aria-label') ||
          button.getAttribute('title') ||
          (input
            ? button.labels?.[0]?.innerText ||
              button.placeholder ||
              (['button', 'submit', 'reset'].includes(button.type)
                ? button.value
                : '')
            : button.textContent) ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80);
  const info = {
    label,
    submit,
    formAction: form ? button.getAttribute('formaction') || form.action : '',
    method: form
      ? (button.getAttribute('formmethod') || form.method).toLowerCase()
      : '',
    href: button.getAttribute('href') || '',
    type: button.getAttribute('type'),
  };
  if (
    action === 'upload' &&
    (!(node instanceof HTMLInputElement) || node.type !== 'file')
  )
    return null;
  if (
    action === 'type' &&
    !(
      (node instanceof HTMLInputElement &&
        [
          'text',
          'number',
          'search',
          'email',
          'password',
          'tel',
          'url',
        ].includes(node.type) &&
        !node.disabled &&
        !node.readOnly) ||
      (node instanceof HTMLTextAreaElement &&
        !node.disabled &&
        !node.readOnly) ||
      (node instanceof HTMLElement && node.isContentEditable)
    )
  )
    return null;
  if (mode === 'check') return info;
  previous?.clear();
  if (action === 'highlight' && !visibleStyle(visual)) return null;
  const reveal = () => {
    try {
      visual.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'instant',
      });
    } catch {
      /* ignore */
    }
    let frame = frameParent(visual.ownerDocument ?? document);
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
  reveal();
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-titan-marker', action);
  host.style.cssText =
    'position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;overflow:hidden!important;';
  const root = host.attachShadow({ mode: 'closed' });
  const rim = document.createElement('div');
  rim.style.cssText =
    'position:absolute;inset:0;box-shadow:inset 0 0 0 2px #5975f1';
  if (action !== 'highlight') root.append(rim);
  const halo = document.createElement('div');
  halo.style.cssText =
    'position:absolute;border-radius:6px;outline:2px solid #5364ed;box-shadow:0 0 0 6px #5364ed26;box-sizing:border-box';
  if (action === 'highlight') halo.style.background = '#5774f51a';
  root.append(halo);
  const cursor = document.createElement('div');
  cursor.style.cssText =
    'position:absolute;filter:drop-shadow(0 2px 2px #2035ad55);width:86px;height:47px';
  const tip = document.createElement('div');
  tip.style.cssText =
    'position:absolute;inset:0 auto auto 0;width:23px;height:28px;background:#4b57ef;clip-path:polygon(0 0,100% 54%,61% 58%,82% 91%,64% 100%,44% 68%,13% 93%)';
  const tag = document.createElement('div');
  tag.style.cssText =
    'position:absolute;top:18px;left:14px;background:#4b57ef;color:white;border-radius:3px 9px 9px 9px;font:600 12px/24px system-ui;padding:0 9px;white-space:nowrap';
  tag.textContent = '✦ Titan';
  cursor.append(tip, tag);
  if (action !== 'highlight') root.append(cursor);
  const topRect = () => {
    const r = visual.getBoundingClientRect();
    const offset = offsetOf(visual.ownerDocument ?? doc);
    return {
      left: offset.x + r.left,
      top: offset.y + r.top,
      right: offset.x + r.right,
      bottom: offset.y + r.bottom,
      width: r.width,
      height: r.height,
    };
  };
  function position() {
    const r = topRect();
    halo.hidden = cursor.hidden =
      !r.width ||
      !r.height ||
      r.top >= innerHeight ||
      r.bottom <= 0 ||
      r.left >= innerWidth ||
      r.right <= 0;
    Object.assign(halo.style, {
      left: r.left - 3 + 'px',
      top: r.top - 3 + 'px',
      width: r.width + 6 + 'px',
      height: r.height + 6 + 'px',
    });
    const x = Math.max(
      0,
      Math.min(innerWidth - 81, r.right - Math.min(16, r.width / 2)),
    );
    const y = Math.max(
      0,
      Math.min(innerHeight - 43, r.bottom - Math.min(9, r.height / 2)),
    );
    cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  }
  function reposition() {
    // 分栏缩放会让表单换行，保持先前可见的操作目标在视口内。手动滚动不抢焦点。
    if (!halo.hidden && action !== 'highlight' && visual.isConnected) reveal();
    position();
  }
  let timeout: number;
  const innerWindow = visual.ownerDocument?.defaultView ?? window;
  function clear() {
    clearTimeout(timeout);
    window.removeEventListener('scroll', position, true);
    window.removeEventListener('resize', reposition);
    window.removeEventListener('pagehide', clear);
    if (innerWindow !== window) {
      innerWindow.removeEventListener('scroll', position, true);
    }
    observer.disconnect();
    host.remove();
    if (scope.titanMarker?.token === token) delete scope.titanMarker;
  }
  const observer = new ResizeObserver(position);
  function release() {
    clearTimeout(timeout);
    timeout = window.setTimeout(clear, 700);
  }
  scope.titanMarker = { token, action, element: node, clear, release };
  window.addEventListener('scroll', position, true);
  window.addEventListener('resize', reposition);
  window.addEventListener('pagehide', clear);
  if (innerWindow !== window) {
    innerWindow.addEventListener('scroll', position, true);
  }
  observer.observe(visual);
  document.documentElement.append(host);
  position();
  if (action !== 'highlight') {
    timeout = window.setTimeout(clear, 610000);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cursor.animate(
        [
          { translate: '-14px -9px', opacity: 0.3 },
          { translate: '0 0', opacity: 1 },
        ],
        { duration: 200, easing: 'ease-out' },
      );
    }
  }
  return info;
}

function marker(
  wc: WebContents,
  mode: Parameters<typeof webMarker>[0],
  token = '',
  selector = '',
  action: Action = 'highlight',
): Promise<ReturnType<typeof webMarker>> {
  const args = [mode, token, selector, action]
    .map((v) => JSON.stringify(v))
    .join(',');
  return wc.executeJavaScriptInIsolatedWorld(1024, [
    { code: '(' + webMarker.toString() + ')(' + args + ')' },
  ]);
}

export async function clearWebMarker(wc: WebContents) {
  await marker(wc, 'clear');
}

/** 在预览与实际输入两端都核对主文档，授权只允许本次目标。 */
export function verifyWebTarget(wc: WebContents, review?: WebActionReview) {
  review?.signal?.throwIfAborted();
  if (!review?.verifyTarget) return;
  if (wc.isDestroyed() || wc.isLoadingMainFrame())
    throw new Error('网页目标已变化，请等待加载完成后重新核对');
  review.verifyTarget(wc.getURL());
}

export async function previewAction(
  wc: WebContents,
  selector: string,
  action: Action,
  review: WebActionReview,
) {
  verifyWebTarget(wc, review);
  await review.verifyScreen?.();
  const token = randomUUID();
  const url = wc.getURL();
  const origin = new URL(url).origin;
  const clear = () => marker(wc, 'clear', token).catch(() => undefined);
  try {
    const info = await marker(wc, 'show', token, selector, action);
    if (!info)
      throw new Error(
        action === 'type'
          ? '请选择可编辑的输入框'
          : action === 'upload'
            ? '请选择网页的文件输入框'
            : '无法定位网页目标',
      );
    const label = info.label.slice(0, 32);
    verifyWebTarget(wc, review);
    review.target(label);
    const destination = info.formAction
      ? new URL(info.formAction, url).origin
      : origin;
    const commit =
      /提交|确认|删除|支付|下单|付款|购买|发送|发布|导入|上传|保存|授权|同意|审批|通过|拒绝|撤销|移除|注销|转账|登录|\b(submit|confirm|send|delete|remove|save|pay|order|buy|publish|import|upload|approve|sign in)\b/i.test(
        info.label,
      );
    const lookup = /^(搜索|查询|筛选|查找|检索|search|filter|find)$/i.test(
      info.label,
    );
    if (
      action === 'upload' ||
      (action === 'click' &&
        (review.submit ||
          commit ||
          (info.submit &&
            (!lookup || info.method !== 'get' || destination !== origin))))
    ) {
      review.signal?.throwIfAborted();
      await review.confirm({
        origin,
        label,
        ...(destination !== origin ? { destination } : {}),
      });
    } else if (action !== 'highlight') {
      await delay(270, undefined, { signal: review.signal });
    }
    const validate = async () => {
      verifyWebTarget(wc, review);
      await review.verifyScreen?.();
      if (
        wc.isDestroyed() ||
        wc.getURL() !== url ||
        JSON.stringify(await marker(wc, 'check', token, selector, action)) !==
          JSON.stringify(info)
      ) {
        throw new Error('页面或操作目标已变化，请重新核对');
      }
      verifyWebTarget(wc, review);
    };
    await validate();
    if (action !== 'highlight')
      void marker(wc, 'release', token).catch(() => undefined);
    return validate;
  } catch (error) {
    await clear();
    throw error;
  }
}
