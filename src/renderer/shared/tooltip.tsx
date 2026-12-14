import {
  FloatingPortal,
  autoUpdate,
  flip,
  offset,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import {
  cloneElement,
  useState,
  type HTMLProps,
  type ReactElement,
  type ReactNode,
} from 'react';

type TooltipProps = {
  /** 提示内容，为空时不显示提示 */
  content: ReactNode;
  /** 触发元素，须为原生 DOM 元素；元素自身的 title 由提示取代 */
  children: ReactElement<HTMLProps<Element>>;
  /** 首选弹出方向，空间不足时自动翻转 */
  side?: 'top' | 'bottom' | 'left' | 'right';
};

export function Tooltip({ content, children, side = 'top' }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: side,
    strategy: 'fixed',
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useHover(context, { delay: { open: 120, close: 0 } }),
    useFocus(context, { visibleOnly: true }),
    useDismiss(context),
    useRole(context, { role: 'tooltip' }),
  ]);

  if (
    content === null ||
    content === undefined ||
    content === false ||
    content === ''
  ) {
    return children;
  }

  const { title: _title, ...childProps } = children.props;
  return (
    <>
      {cloneElement(children, {
        ...getReferenceProps(childProps),
        ref: refs.setReference,
      })}
      {open ? (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            {...getFloatingProps()}
            className="pointer-events-none z-[100] max-w-72 rounded-md bg-zinc-900 px-2 py-1 text-[11px] leading-snug break-words whitespace-pre-line text-white shadow-md dark:bg-zinc-700"
          >
            {content}
          </div>
        </FloatingPortal>
      ) : null}
    </>
  );
}
