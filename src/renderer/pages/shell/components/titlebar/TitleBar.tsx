import { PRODUCT_NAME } from '../../../../../shared/product.ts';

/** 系统窗口控制与拖拽区域。地址栏和应用入口位于各自的工作区栏位。 */
export function TitleBar() {
  return (
    <div className="titlebar flex items-center border-b border-zinc-200 bg-zinc-100 select-none dark:border-zinc-800 dark:bg-[#1a1c1d]">
      <span className="ml-2 text-[12px] font-semibold text-zinc-600 dark:text-zinc-400">
        {PRODUCT_NAME}
      </span>
    </div>
  );
}
