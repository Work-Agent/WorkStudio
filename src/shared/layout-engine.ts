/**
 * 布局引擎（architecture.md §5.1.4）—— bounds 唯一真相源，纯函数无副作用。
 *
 * 输入：窗口尺寸 + UiState + 浮动几何 + 交互预览；
 * 输出：全部 DOM 条带与原生视图共用的 Rect（渲染层从 app:snapshot.layout 读同一份）。
 */
import type {
  InteractionPreview,
  LayoutSnapshot,
  Rect,
  UiState,
} from './types.ts';
import {
  ASSISTANT_DEFAULT_H,
  ASSISTANT_DEFAULT_W,
  ASSISTANT_MARGIN,
  ASSISTANT_MIN_H,
  ASSISTANT_MIN_W,
  COLLAPSE_THRESHOLD_PX,
  DEFAULT_LEFT_PX,
  GLOBAL_NAV_WIDTH,
  LEFT_COLLAPSED_PX,
  LEFT_MAX_RATIO,
  LEFT_MIN_DRAG_PX,
  LEFT_MIN_RATIO,
  RESOURCE_TOOLBAR_HEIGHT,
  DOCUMENT_MIN_W,
  TABBAR_HEIGHT,
  TITLEBAR_HEIGHT,
} from './layout.ts';

export interface LayoutInput {
  windowWidth: number;
  windowHeight: number;
  ui: UiState;
  /** 运行期浮动几何（null = 默认位置）。 */
  floating: Rect | null;
  /** 交互预览（拖拽期间覆盖持久值）。 */
  preview: InteractionPreview | null;
  showResourceToolbar?: boolean;
  fullWidthResource?: boolean;
  /** 页面视口（渲染层上报；docked DevTools 时小于窗口 → 原生视图让位）。 */
  viewport?: { width: number; height: number } | null;
}

const clamp = (v: number, min: number, max: number): number =>
  Math.min(Math.max(v, min), max);

function leftPaneWidth(
  windowWidth: number,
  target: number,
  collapsed: boolean,
  dragging = false,
): number {
  if (collapsed) return LEFT_COLLAPSED_PX;
  return Math.round(
    clamp(
      target,
      dragging ? LEFT_MIN_DRAG_PX : windowWidth * LEFT_MIN_RATIO,
      windowWidth * LEFT_MAX_RATIO,
    ),
  );
}

function rightPaneWidth(available: number, target: number): number {
  const max = Math.max(0, available - ASSISTANT_MIN_W);
  return Math.round(clamp(target, Math.min(max, DOCUMENT_MIN_W), max));
}

function dockWidth(
  ui: UiState,
  available: number,
  preview?: InteractionPreview | null,
): number {
  const mode = ui.splitMode ?? 'business';
  const target =
    preview?.type === 'pane-resize' && preview.side === 'right'
      ? (preview.paneWidths?.right ?? ui.paneWidths.right)
      : mode === 'manual'
        ? ui.paneWidths.right
        : available * (mode === 'assistant' ? 0.46 : 0.66);
  return rightPaneWidth(available, target);
}

export function computeLayout(input: LayoutInput): LayoutSnapshot {
  const rawW = Math.max(0, Math.round(input.windowWidth));
  const rawH = Math.max(0, Math.round(input.windowHeight));
  // 页面视口可能小于窗口（docked DevTools）：原生视图只能占用页面区域。
  const w = input.viewport
    ? Math.min(rawW, Math.max(0, Math.round(input.viewport.width)))
    : rawW;
  const h = input.viewport
    ? Math.min(rawH, Math.max(0, Math.round(input.viewport.height)))
    : rawH;
  const ui = input.ui;
  const preview = input.preview;

  const collapsed = preview?.sidebarCollapsed ?? ui.sidebarCollapsed;
  const leftTarget = preview?.paneWidths?.left ?? ui.paneWidths.left;

  const leftDragging =
    preview?.type === 'pane-resize' && preview.side === 'left';
  const leftWidth = input.fullWidthResource
    ? 0
    : leftPaneWidth(w, leftTarget, collapsed, leftDragging);
  const assistantVisible = ui.aiOpen && !input.fullWidthResource;

  const workbench: Rect = {
    x: 0,
    y: TITLEBAR_HEIGHT,
    width: w,
    height: Math.max(0, h - TITLEBAR_HEIGHT),
  };
  const globalNav: Rect = {
    ...workbench,
    width: Math.min(GLOBAL_NAV_WIDTH, w),
  };
  const sidebar: Rect = {
    x: globalNav.width,
    y: workbench.y,
    width: leftWidth,
    height: workbench.height,
  };
  const mainX = sidebar.x + sidebar.width;
  const mainWidth = Math.max(0, w - mainX);
  const documentWidth =
    assistantVisible && !ui.aiFloating
      ? dockWidth(ui, mainWidth, preview)
      : mainWidth;
  const assistantDock: Rect = {
    x: mainX,
    y: workbench.y,
    width: mainWidth - documentWidth,
    height: workbench.height,
  };
  const resourcePane: Rect = {
    x: mainX + assistantDock.width,
    y: workbench.y,
    width: documentWidth,
    height: workbench.height,
  };
  const resourceToolbar: Rect = {
    ...resourcePane,
    height: input.showResourceToolbar ? RESOURCE_TOOLBAR_HEIGHT : 0,
  };
  const tabbar: Rect = {
    ...resourceToolbar,
    y: resourceToolbar.y + resourceToolbar.height,
    height: TABBAR_HEIGHT,
  };
  const resourceContent: Rect = {
    ...resourcePane,
    y: tabbar.y + tabbar.height,
    height: Math.max(
      0,
      resourcePane.height - resourceToolbar.height - tabbar.height,
    ),
  };
  const floating = preview?.floating ?? input.floating;
  const assistantFloating = clampFloating(
    floating ?? defaultFloating(resourcePane),
    resourcePane,
  );

  return {
    assistantMode: ui.aiFloating ? 'floating' : 'dock',
    assistantVisible,
    window: { width: w, height: h },
    titlebar: { x: 0, y: 0, width: w, height: TITLEBAR_HEIGHT },
    workbench,
    globalNav,
    sidebar,
    resourcePane,
    resourceToolbar,
    tabbar,
    resourceContent,
    assistantDock,
    assistantFloating,
    overlay: workbench,
  };
}

/** 浮动助手：夹取在资源面板内（z-order 规则：不得盖住 DOM 区域）。 */
export function clampFloating(rect: Rect, pane: Rect): Rect {
  const availW = Math.max(200, pane.width - ASSISTANT_MARGIN * 2);
  const availH = Math.max(200, pane.height - ASSISTANT_MARGIN * 2);
  const width = Math.min(
    Math.max(rect.width, Math.min(ASSISTANT_MIN_W, availW)),
    Math.max(200, pane.width),
  );
  const height = Math.min(
    Math.max(rect.height, Math.min(ASSISTANT_MIN_H, availH)),
    Math.max(200, pane.height),
  );
  const x = clamp(
    rect.x,
    pane.x + ASSISTANT_MARGIN,
    pane.x + pane.width - width - ASSISTANT_MARGIN,
  );
  const y = clamp(
    rect.y,
    pane.y + ASSISTANT_MARGIN,
    pane.y + pane.height - height - ASSISTANT_MARGIN,
  );
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** 默认浮动位置：资源面板右下角。 */
export function defaultFloating(pane: Rect): Rect {
  const width = Math.min(
    ASSISTANT_DEFAULT_W,
    Math.max(ASSISTANT_MIN_W, pane.width - ASSISTANT_MARGIN * 2),
  );
  const height = Math.min(
    ASSISTANT_DEFAULT_H,
    Math.max(ASSISTANT_MIN_H, pane.height - ASSISTANT_MARGIN * 2),
  );
  return {
    x: pane.x + pane.width - width - ASSISTANT_MARGIN,
    y: pane.y + pane.height - height - ASSISTANT_MARGIN,
    width,
    height,
  };
}

/** 分栏拖拽：计算预览宽度（左栏 <阈值 → 收起预览）。 */
export function previewPaneResize(
  side: 'left' | 'right',
  startClientX: number,
  cursorX: number,
  ui: UiState,
  windowWidth: number,
): InteractionPreview {
  const dx = cursorX - startClientX;
  if (side === 'left') {
    // 收起态从收起宽度开始跟手；拖动不足阈值松手会收回，避免一按下就跳到展开宽度。
    const raw = ui.sidebarCollapsed ? LEFT_COLLAPSED_PX : ui.paneWidths.left;
    const next = clamp(
      raw + dx,
      LEFT_MIN_DRAG_PX,
      windowWidth * LEFT_MAX_RATIO,
    );
    return {
      type: 'pane-resize',
      side: 'left',
      paneWidths: { left: Math.round(next), right: ui.paneWidths.right },
      sidebarCollapsed: false,
    };
  }
  const available = Math.max(
    0,
    windowWidth -
      GLOBAL_NAV_WIDTH -
      leftPaneWidth(windowWidth, ui.paneWidths.left, ui.sidebarCollapsed),
  );
  const current = dockWidth(ui, available);
  const next = rightPaneWidth(available, current - dx);
  return {
    type: 'pane-resize',
    side: 'right',
    paneWidths: { left: ui.paneWidths.left, right: Math.round(next) },
    sidebarCollapsed: ui.sidebarCollapsed,
  };
}

/** 左栏拖拽松手提交：收起判定 + 夹回合法范围。 */
export function commitPaneResize(
  preview: InteractionPreview,
  ui: UiState,
  windowWidth: number,
): Partial<UiState> {
  if (preview.type !== 'pane-resize') return {};
  const widths = preview.paneWidths ?? ui.paneWidths;
  if (preview.side === 'right') {
    return {
      paneWidths: { left: ui.paneWidths.left, right: Math.round(widths.right) },
    };
  }
  if (widths.left < COLLAPSE_THRESHOLD_PX) {
    return {
      sidebarCollapsed: true,
      paneWidths: { left: DEFAULT_LEFT_PX, right: ui.paneWidths.right },
    };
  }
  return {
    sidebarCollapsed: false,
    paneWidths: {
      left: Math.round(
        clamp(
          widths.left,
          windowWidth * LEFT_MIN_RATIO,
          windowWidth * LEFT_MAX_RATIO,
        ),
      ),
      right: ui.paneWidths.right,
    },
  };
}
