/**
 * 会话 Trace 执行图：按 parentId 画成纵向树，支持拖拽平移、滚轮缩放与适应视图。
 *
 * 节点颜色与条目列表共用分类色；搜索 / 类型筛选命中节点保持高亮，其余淡化。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import type { TraceEntry } from '../../../shared/types.ts';
import { CATEGORY_META, CATEGORY_ORDER, categoryOf } from './meta.ts';

const NODE_W = 124;
const NODE_H = 22;
const LANE_W = NODE_W + 18;
const LEVEL_H = NODE_H + 24;
const PADDING = 20;

type GraphNode = {
  index: number;
  entry: TraceEntry;
  x: number;
  y: number;
};

type GraphEdge = {
  from: number;
  to: number;
  synthetic: boolean;
};

type GraphLayout = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  parents: Map<number, number>;
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
};

export type GraphContextInfo = {
  label: string;
  changed: boolean;
  title: string;
};

function computeLayout(
  entries: TraceEntry[],
  contexts?: Map<number, GraphContextInfo>,
): GraphLayout {
  if (entries.length === 0) {
    return {
      nodes: [],
      edges: [],
      parents: new Map(),
      bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0 },
    };
  }
  const byId = new Map<string, number>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry.index);
  }
  const header = entries.find((entry) => entry.type === 'session');
  const rootKey = header ? header.index : -1;

  const rawParents = new Map<number, number>();
  for (const entry of entries) {
    if (entry.index === rootKey) continue;
    const candidate = entry.parentId ? byId.get(entry.parentId) : undefined;
    rawParents.set(
      entry.index,
      candidate !== undefined && candidate !== entry.index
        ? candidate
        : rootKey,
    );
  }

  // 落盘数据被手工改坏时可能出现环：检测到环就把该节点挂回根。
  const parents = new Map<number, number>();
  for (const entry of entries) {
    if (entry.index === rootKey) continue;
    let parent = rawParents.get(entry.index) ?? rootKey;
    const chain = new Set<number>([entry.index]);
    let probe = parent;
    while (probe !== rootKey) {
      if (chain.has(probe)) {
        parent = rootKey;
        break;
      }
      chain.add(probe);
      probe = rawParents.get(probe) ?? rootKey;
    }
    parents.set(entry.index, parent);
  }

  const children = new Map<number, number[]>();
  const childList = (key: number): number[] => {
    const existing = children.get(key);
    if (existing) return existing;
    const created: number[] = [];
    children.set(key, created);
    return created;
  };
  childList(rootKey);
  for (const entry of entries) {
    if (entry.index === rootKey) continue;
    childList(parents.get(entry.index) ?? rootKey).push(entry.index);
  }

  const laneX = new Map<number, number>();
  let nextLane = 0;
  const assign = (key: number): number => {
    const kids = children.get(key) ?? [];
    if (kids.length === 0) {
      const lane = nextLane;
      nextLane += 1;
      laneX.set(key, lane);
      return lane;
    }
    const childLanes = kids.map((child) => assign(child));
    const lane = (Math.min(...childLanes) + Math.max(...childLanes)) / 2;
    laneX.set(key, lane);
    return lane;
  };
  if (rootKey >= 0) {
    assign(rootKey);
  } else {
    for (const root of children.get(-1) ?? []) assign(root);
  }

  const depths = new Map<number, number>();
  const walk = (key: number, level: number): void => {
    if (depths.has(key)) return;
    depths.set(key, level);
    for (const child of children.get(key) ?? []) walk(child, level + 1);
  };
  if (rootKey >= 0) {
    walk(rootKey, 0);
  } else {
    for (const root of children.get(-1) ?? []) walk(root, 0);
  }

  const nodes: GraphNode[] = entries.map((entry) => ({
    index: entry.index,
    entry,
    x: (laneX.get(entry.index) ?? 0) * LANE_W,
    y: (depths.get(entry.index) ?? 0) * LEVEL_H,
  }));

  const edges: GraphEdge[] = [];
  for (const [childIndex, parentIndex] of parents) {
    if (parentIndex === -1) continue;
    const entry = entries[childIndex];
    const resolved = entry.parentId ? byId.get(entry.parentId) : undefined;
    edges.push({
      from: parentIndex,
      to: childIndex,
      synthetic: resolved !== parentIndex,
    });
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - NODE_W / 2);
    maxX = Math.max(maxX, node.x + NODE_W / 2);
    minY = Math.min(minY, node.y - NODE_H / 2);
    maxY = Math.max(
      maxY,
      node.y + NODE_H / 2 + (contexts?.has(node.index) ? 18 : 0),
    );
  }
  return {
    nodes,
    edges,
    parents,
    bounds: { minX, maxX, minY, maxY },
  };
}

function graphLabel(entry: TraceEntry): string {
  if (entry.toolName) return entry.toolName;
  if (entry.role === 'assistant') {
    return entry.model ? `助手 · ${entry.model}` : '助手';
  }
  if (entry.role === 'user') return '用户';
  if (entry.role === 'system') return '上下文注入';
  return entry.label;
}

function clipLabel(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

type TraceGraphProps = {
  entries: TraceEntry[];
  matches: boolean[];
  selected: number | null;
  contexts?: Map<number, GraphContextInfo>;
  onSelect: (index: number) => void;
};

export function TraceGraph({
  entries,
  matches,
  selected,
  contexts,
  onSelect,
}: TraceGraphProps) {
  const layout = useMemo(
    () => computeLayout(entries, contexts),
    [contexts, entries],
  );
  const nodeMap = useMemo(
    () => new Map(layout.nodes.map((node) => [node.index, node] as const)),
    [layout],
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const fittedKeyRef = useRef('');

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const measure = (): void => {
      setSize({ width: node.clientWidth, height: node.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const fitView = useCallback(
    (target?: GraphLayout): void => {
      const node = containerRef.current;
      const width = node?.clientWidth ?? size.width;
      const height = node?.clientHeight ?? size.height;
      const active = target ?? layout;
      if (!width || !height || active.nodes.length === 0) return;
      const b = active.bounds;
      const contentWidth = Math.max(1, b.maxX - b.minX + PADDING * 2);
      const contentHeight = Math.max(1, b.maxY - b.minY + PADDING * 2);
      const k = Math.min(
        1.8,
        Math.max(0.12, Math.min(width / contentWidth, height / contentHeight)),
      );
      const cx = (b.minX + b.maxX) / 2;
      const cy = (b.minY + b.maxY) / 2;
      setView({ k, x: width / 2 - cx * k, y: height / 2 - cy * k });
    },
    [layout, size.height, size.width],
  );

  useEffect(() => {
    if (size.width === 0 || size.height === 0 || layout.nodes.length === 0) {
      return;
    }
    const first = entries[0]?.id ?? '';
    const last = entries[entries.length - 1]?.id ?? '';
    const key = `${entries.length}:${first}:${last}`;
    if (fittedKeyRef.current === key) return;
    fittedKeyRef.current = key;
    fitView(layout);
  }, [entries, fitView, layout, size.height, size.width]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = node.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const current = viewRef.current;
      const nextK = Math.min(
        3,
        Math.max(0.08, current.k * Math.exp(-event.deltaY * 0.0015)),
      );
      const ratio = nextK / current.k;
      setView({
        k: nextK,
        x: px - (px - current.x) * ratio,
        y: py - (py - current.y) * ratio,
      });
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);

  const zoomBy = (factor: number): void => {
    const node = containerRef.current;
    const width = node?.clientWidth ?? size.width;
    const height = node?.clientHeight ?? size.height;
    if (!width || !height) return;
    const current = viewRef.current;
    const nextK = Math.min(3, Math.max(0.08, current.k * factor));
    const ratio = nextK / current.k;
    const cx = width / 2;
    const cy = height / 2;
    setView({
      k: nextK,
      x: cx - (cx - current.x) * ratio,
      y: cy - (cy - current.y) * ratio,
    });
  };

  const handlePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest('[data-graph-node], [data-context-node]')) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setView((current) => ({
      ...current,
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    }));
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const activePath = useMemo(() => {
    const path = new Set<number>();
    if (selected === null) return path;
    let current: number | undefined = selected;
    let guard = 0;
    while (
      current !== undefined &&
      !path.has(current) &&
      guard < layout.nodes.length + 2
    ) {
      path.add(current);
      const parent = layout.parents.get(current);
      current = parent !== undefined && parent >= 0 ? parent : undefined;
      guard += 1;
    }
    return path;
  }, [layout.nodes.length, layout.parents, selected]);

  return (
    <div
      ref={containerRef}
      data-testid="trace-graph"
      className="relative min-h-0 flex-1 cursor-grab touch-none select-none overflow-hidden bg-zinc-50 active:cursor-grabbing dark:bg-[#161819]"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <svg className="h-full w-full" role="img" aria-label="会话执行图">
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {layout.edges.map((edge) => {
            const fromNode = nodeMap.get(edge.from);
            const toNode = nodeMap.get(edge.to);
            if (!fromNode || !toNode) return null;
            const fromMatch = matches[edge.from] ?? true;
            const toMatch = matches[edge.to] ?? true;
            const onPath = activePath.has(edge.from) && activePath.has(edge.to);
            const dim = !(fromMatch && toMatch);
            const x1 = fromNode.x;
            const y1 = fromNode.y + NODE_H / 2;
            const x2 = toNode.x;
            const y2 = toNode.y - NODE_H / 2;
            const midY = (y1 + y2) / 2;
            return (
              <path
                key={`${edge.from}-${edge.to}`}
                d={`M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`}
                fill="none"
                strokeWidth={onPath ? 2 : 1}
                {...(edge.synthetic ? { strokeDasharray: '4 3' } : {})}
                className={
                  onPath
                    ? 'stroke-[#4F6BED] dark:stroke-[#8ea3f5]'
                    : 'stroke-zinc-300 dark:stroke-zinc-600'
                }
                opacity={dim ? 0.2 : 0.9}
              />
            );
          })}
          {layout.nodes.map((node) => {
            const meta = CATEGORY_META[categoryOf(node.entry)];
            const isSelected = selected === node.index;
            const match = matches[node.index] ?? true;
            const onPath = activePath.has(node.index);
            return (
              <g
                key={node.index}
                data-graph-node={node.index}
                data-testid="trace-graph-node"
                transform={`translate(${node.x} ${node.y})`}
                opacity={match ? 1 : 0.2}
                className="cursor-pointer"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(node.index);
                }}
              >
                <title>{`#${node.index} ${node.entry.label}：${node.entry.summary}`}</title>
                <rect
                  x={-NODE_W / 2}
                  y={-NODE_H / 2}
                  width={NODE_W}
                  height={NODE_H}
                  rx={5}
                  fill={meta.color}
                  fillOpacity={isSelected ? 0.28 : 0.13}
                  stroke={meta.color}
                  strokeWidth={isSelected ? 2.4 : onPath ? 1.6 : 1}
                />
                {isSelected && (
                  <rect
                    x={-NODE_W / 2 - 3}
                    y={-NODE_H / 2 - 3}
                    width={NODE_W + 6}
                    height={NODE_H + 6}
                    rx={7}
                    fill="none"
                    stroke={meta.color}
                    strokeOpacity={0.35}
                    strokeWidth={1.5}
                  />
                )}
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={9.5}
                  className="pointer-events-none fill-zinc-700 font-medium dark:fill-zinc-200"
                >
                  {clipLabel(graphLabel(node.entry), 10)}
                </text>
                {contexts?.get(node.index) && (
                  <g
                    data-testid="trace-graph-context-node"
                    data-context-node={node.index}
                    data-context-for-entry={node.index}
                    transform={`translate(0 ${NODE_H / 2 + 11})`}
                  >
                    <rect
                      x={-47}
                      y={-6.5}
                      width={94}
                      height={13}
                      rx={6.5}
                      fill={
                        contexts.get(node.index)?.changed
                          ? '#f59e0b'
                          : '#8b5cf6'
                      }
                      fillOpacity={0.14}
                      stroke={
                        contexts.get(node.index)?.changed
                          ? '#f59e0b'
                          : '#8b5cf6'
                      }
                      strokeWidth={1}
                    />
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={7}
                      className="pointer-events-none fill-zinc-600 dark:fill-zinc-300"
                    >
                      {contexts.get(node.index)?.label}
                    </text>
                    <title>{contexts.get(node.index)?.title}</title>
                  </g>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      <div
        className="absolute right-2 top-2 flex items-center gap-0.5 rounded-md border border-zinc-200 bg-white/90 p-0.5 shadow-sm backdrop-blur dark:border-[#303436] dark:bg-[#1c1e1f]/90"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          title="缩小"
          onClick={() => zoomBy(1 / 1.2)}
          className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-10 text-center font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
          {Math.round(view.k * 100)}%
        </span>
        <button
          type="button"
          title="放大"
          onClick={() => zoomBy(1.2)}
          className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="适应视图"
          onClick={() => fitView()}
          className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="pointer-events-none absolute bottom-2 left-2 flex max-w-[calc(100%-1rem)] flex-wrap gap-x-3 gap-y-1 rounded-md border border-zinc-200/80 bg-white/85 px-2 py-1 text-[10px] text-zinc-500 backdrop-blur dark:border-[#2c3039] dark:bg-[#1c1e1f]/85 dark:text-zinc-400">
        {CATEGORY_ORDER.map((item) => (
          <span key={item} className="inline-flex items-center gap-1">
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: CATEGORY_META[item].color }}
            />
            {CATEGORY_META[item].label}
          </span>
        ))}
      </div>
    </div>
  );
}
