import { Graph, layout } from '@dagrejs/dagre';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Step } from './mono-model';
import './workflow-graph.css';

const width = 182, height = 84, rankGap = 68;
const edgeColors = ['#85858c', 'var(--accent)'];
type Point = { x: number; y: number };

// 相邻层直接用 S 曲线连接；跨层沿布局器预留的通道绕开中间节点。
function curve(points: Point[], source: Point, target: Point, vertical: boolean) {
  function port(node: Point, end: Point, sign: number) {
    return vertical
      ? { x: node.x + (end.x - node.x) * .65, y: node.y + sign * height / 2 }
      : { x: node.x + sign * width / 2, y: node.y + (end.y - node.y) * .65 };
  }
  let from = port(source, points[0], 1);
  const end = port(target, points[points.length - 1], -1);
  // 箭尖离卡片 5px，最后 9px 保持笔直，避免曲线挤进箭头。
  const to = vertical ? { ...end, y: end.y - 14 } : { ...end, x: end.x - 14 };
  let d = `M${from.x},${from.y}`;
  const stops = points.length > 3 ? points.slice(1, -1) : [];
  for (const next of [...stops, to]) {
    const x = (from.x + next.x) / 2, y = (from.y + next.y) / 2;
    d += vertical ? ` C${from.x},${y} ${next.x},${y} ${next.x},${next.y}`
      : ` C${x},${from.y} ${x},${next.y} ${next.x},${next.y}`;
    from = next;
  }
  return d + (vertical ? ' v9' : ' h9');
}

function arrange(dependencies: number[][], vertical: boolean) {
  const graph = new Graph();
  graph.setGraph({ rankdir: vertical ? 'TB' : 'LR', nodesep: 22, ranksep: rankGap, marginx: 12, marginy: 12 });
  for (const [i, parents] of dependencies.entries()) {
    graph.setNode(String(i), { width, height });
    for (const parent of parents) graph.setEdge(String(parent), String(i), {});
  }
  layout(graph);
  // 跨层连线可能绕到节点包围盒之外，给折点和箭头保留边距。
  let left = 0, top = 0, right = graph.graph().width!, bottom = graph.graph().height!;
  for (const edge of graph.edges()) {
    for (const { x, y } of graph.edge(edge).points) {
      left = Math.min(left, x - 12);
      top = Math.min(top, y - 12);
      right = Math.max(right, x + 12);
      bottom = Math.max(bottom, y + 12);
    }
  }
  return { graph, left, top, w: right - left, h: bottom - top };
}

type GraphProps = { steps: Step[]; selected?: string; select: (id?: string) => void; locate?: (index: number) => void };

export function WorkflowGraph({ steps, selected, select, locate }: GraphProps) {
  const marker = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const active = steps.findIndex(step => step.id === selected);
  // 编辑说明时只更新文字，不重新计算图布局。
  const keys = new Map(steps.map((step, i) => [step.id, i]));
  const topology = JSON.stringify(steps.map(step => step.dependsOn.map(id => keys.get(id))));
  const horizontal = useMemo(() => arrange(JSON.parse(topology), false), [topology]);
  const overflow = available > 0 && horizontal.w > available;
  const portrait = useMemo(() => overflow ? arrange(JSON.parse(topology), true) : null, [topology, overflow]);
  const vertical = portrait !== null && portrait.w < horizontal.w;
  const { graph, left, top, w, h } = vertical ? portrait : horizontal;
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)));
    const container = viewport.current!;
    observer.observe(container.closest('.mo-pane') ?? container);
    return () => observer.disconnect();
  }, []);
  const before = graph.predecessors(String(active)) ?? [];
  const after = graph.successors(String(active)) ?? [];
  const numbers = (keys: string[]) => keys.map(key => Number(key) + 1).join('、') || '无';
  // 正文保持阅读宽度，只有图按实际需要向两侧借用详情栏的留白。
  const halfWidth = Math.min(available, w) / 2;
  return <section className="mo-dag" aria-label="步骤依赖图" style={{ marginInline: `min(0px, 50% - ${halfWidth}px)` }}>
    <div className="mo-dag-caption"><strong>步骤依赖图</strong><span>{steps.length} 个步骤 · {graph.edgeCount()} 条依赖</span></div>
    <div className="mo-dag-scroll" ref={viewport}>
      <div className="mo-dag-canvas" style={{ width: w, height: h }}>
        <svg aria-hidden="true" fill="none" viewBox={`${left} ${top} ${w} ${h}`}>
          <defs>{edgeColors.map((color, i) => <marker key={i} id={marker + i}
            markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="12" refX="7" refY="6" orient="auto">
            <path d="M2 1.5 L7 6 L2 10.5" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </marker>)}</defs>
          {graph.edges().map(edge => {
            const related = +edge.v === active || +edge.w === active;
            const style = related ? 1 : 0;
            return <path key={edge.v + ':' + edge.w} stroke={edgeColors[style]}
              opacity={active < 0 || related ? 1 : .4}
              d={curve(graph.edge(edge).points, graph.node(edge.v), graph.node(edge.w), vertical)}
              markerEnd={`url(#${marker}${style})`} />;
          })}
        </svg>
        {steps.map((step, i) => {
          const key = String(i);
          const { x, y } = graph.node(key);
          const relation = before.includes(key) ? '前置' : after.includes(key) ? '后续' : '';
          return <button type="button" key={step.id} title={step.instruction} aria-pressed={active === i}
            onClick={() => select(active === i ? undefined : step.id)}
            style={{ width, height, left: x - left - width / 2, top: y - top - height / 2 }}>
            <small>{i + 1} · {step.id}</small>{relation && <b>{relation}</b>}
            <span>{step.instruction || '待填写操作说明'}</span>
          </button>;
        })}
      </div>
    </div>
    <div className="mo-dag-caption" aria-live="polite">{active < 0 ? '选择步骤查看' + (locate ? '直接依赖' : '详情与直接依赖') : <>
      <span>步骤 {active + 1}　前置：{numbers(before)}　后续：{numbers(after)}</span>
      {locate ? <button type="button" className="mo-ref" onClick={() => locate(active)}>定位步骤 {active + 1}</button>
        : <button type="button" className="mo-ref" onClick={() => select()}>显示全部步骤</button>}
    </>}</div>
  </section>;
}
