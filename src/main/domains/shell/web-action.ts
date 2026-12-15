import type { WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Action = 'click' | 'type' | 'upload' | 'highlight';
export type WebActionReview = {
  signal?: AbortSignal;
  submit?: boolean;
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
  const node = document.querySelector(selector);
  if (!node) return null;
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
  const visual =
    node instanceof HTMLInputElement &&
    node.type === 'file' &&
    !node.getClientRects().length
      ? (node.labels?.[0] ?? node)
      : node;
  if (
    action === 'highlight' &&
    !visual.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  )
    return null;
  const reveal = () =>
    visual.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
      behavior: 'instant',
    });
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
  function position() {
    const r = visual.getBoundingClientRect();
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
  function clear() {
    clearTimeout(timeout);
    window.removeEventListener('scroll', position, true);
    window.removeEventListener('resize', reposition);
    window.removeEventListener('pagehide', clear);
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

export async function previewAction(
  wc: WebContents,
  selector: string,
  action: Action,
  review: WebActionReview,
) {
  review.signal?.throwIfAborted();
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
      review.signal?.throwIfAborted();
      if (
        wc.isDestroyed() ||
        wc.getURL() !== url ||
        JSON.stringify(await marker(wc, 'check', token, selector, action)) !==
          JSON.stringify(info)
      ) {
        throw new Error('页面或操作目标已变化，请重新核对');
      }
      review.signal?.throwIfAborted();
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
