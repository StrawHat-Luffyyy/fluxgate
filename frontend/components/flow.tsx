"use client";

import Link from "next/link";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { formatCompact, formatCount } from "@/lib/format";

/** What became of the requests in one stretch of time. The three add up to all of them. */
export interface FlowPoint {
  time: string;
  /** Answered, with anything short of a 5xx. */
  passed: number;
  /** Stopped by the rate limit. */
  limited: number;
  /** Answered with a 5xx. */
  failed: number;
}

export interface FlowMarker {
  time: string;
  count: number;
}

export type FlowOutcome = "all" | "limited" | "failed";

const AXIS_WIDTH = 36;
const AXIS_HEIGHT = 22;
const PAD_TOP = 14;
const PAD_RIGHT = 8;
/** Room for the marks below the line, so a quiet period and a bad one share a baseline. */
const MIN_BELOW = 22;
/** One failure among thousands would be a fraction of a pixel, and must not vanish. */
const MIN_MARK = 3;
const GAP = 2;
const POST_HEIGHT = 18;
/** Between two times on the axis. */
const LABEL_GAP = 16;

interface Dot {
  x: number;
  y: number;
}

/**
 * Smooth like the line in the mark, but monotone: it passes through every point and never
 * rises above or dips below its neighbours, so it cannot invent a peak.
 */
const curveBetween = (dots: Dot[]): string[] => {
  const slope = dots.slice(1).map((dot, i) => (dot.y - dots[i].y) / (dot.x - dots[i].x));
  const tangent = dots.map((_, i) => {
    if (i === 0) return slope[0] ?? 0;
    if (i === dots.length - 1) return slope[i - 1];
    const [before, after] = [slope[i - 1], slope[i]];
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });
  return dots.slice(1).map((to, i) => {
    const from = dots[i];
    const third = (to.x - from.x) / 3;
    return `C${from.x + third},${from.y + tangent[i] * third} ${to.x - third},${to.y - tangent[i + 1] * third} ${to.x},${to.y}`;
  });
};

const niceStep = (max: number, count: number) => {
  const raw = Math.max(max / count, 1);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find((factor) => factor * power >= raw)! * power;
  return Math.max(1, step);
};

const layOut = (points: FlowPoint[], width: number, height: number) => {
  const plotWidth = width - AXIS_WIDTH - PAD_RIGHT;
  const plotHeight = height - PAD_TOP - AXIS_HEIGHT;
  const above = Math.max(...points.map((p) => p.passed), 0);
  const below = Math.max(...points.map((p) => p.failed + p.limited), 0);
  // One scale for both sides of the line. Two would make a handful of failures look like
  // half the traffic, or the reverse.
  const scale = Math.min(
    (plotHeight - MIN_BELOW) / Math.max(above, 1),
    (plotHeight - 2 * MIN_MARK - 2 * GAP) / Math.max(above + below, 1),
    (plotHeight - MIN_BELOW - 2 * GAP) / Math.max(below, 1),
  );
  const baseline = PAD_TOP + Math.max(above * scale, MIN_BELOW);
  const slot = plotWidth / points.length;
  const xOf = (index: number) => AXIS_WIDTH + slot * (index + 0.5);
  const barWidth = Math.max(2, Math.min(slot * 0.6, 14));
  const step = niceStep(Math.max(above, below), 3);
  const ticksUpTo = (max: number) =>
    Array.from({ length: Math.floor(max / step) }, (_, i) => (i + 1) * step);

  const dots = points.map((p, i) => ({ x: xOf(i), y: baseline - p.passed * scale }));
  const segments = curveBetween(dots);
  const start = `M${dots[0].x},${dots[0].y}`;
  const last = dots.length - 1;
  // The outermost buckets cover less time than the rest. Drawn solid, the end of the line
  // would look like traffic falling away.
  const inner = dots.length > 3 ? { from: 1, to: last - 1 } : { from: 0, to: last };
  const partial =
    dots.length > 3
      ? `${start}${segments[0]}M${dots[last - 1].x},${dots[last - 1].y}${segments[last - 1]}`
      : "";
  const line = `M${dots[inner.from].x},${dots[inner.from].y}${segments.slice(inner.from, inner.to).join("")}`;

  const marks = points.map((p, i) => {
    const size = (count: number) => (count > 0 ? Math.max(count * scale, MIN_MARK) : 0);
    const failed = { y: baseline + GAP, height: size(p.failed) };
    const limited = {
      y: failed.y + (p.failed > 0 ? failed.height + GAP : 0),
      height: size(p.limited),
    };
    return { x: xOf(i) - barWidth / 2, failed, limited };
  });

  return {
    baseline,
    barWidth,
    dots,
    line,
    partial,
    area: `${start}${segments.join("")}L${dots[last].x},${baseline}L${dots[0].x},${baseline}Z`,
    marks,
    slot,
    right: width - PAD_RIGHT,
    valueTicks: [
      ...ticksUpTo(above).map((value) => ({ value, y: baseline - value * scale })),
      ...ticksUpTo(below).map((value) => ({ value, y: baseline + GAP + value * scale })),
    ],
  };
};

let ruler: CanvasRenderingContext2D | null = null;

/** As wide as the text is drawn, which depends on the reader's language and clock. */
const textWidth = (text: string) => {
  ruler ??= document.createElement("canvas").getContext("2d");
  if (!ruler) return text.length * 6;
  ruler.font = `11px ${getComputedStyle(document.body).fontFamily}`;
  return ruler.measureText(text).width;
};

/** Evenly spaced, as close together as fits. Each is centred on its point, or as near as the edges allow. */
const placeLabels = (points: FlowPoint[], { dots, right }: ReturnType<typeof layOut>, format: (iso: string) => string) => {
  const labels = points.map(({ time }, i) => {
    const text = format(time);
    const width = textWidth(text);
    const left = Math.max(AXIS_WIDTH, Math.min(dots[i].x - width / 2, right - width));
    return { time, text, left, end: left + width };
  });
  for (let every = 1; ; every += 1) {
    const shown = labels.filter((_, i) => i % every === 0);
    if (shown.every(({ left }, i) => i === 0 || left >= shown[i - 1].end + LABEL_GAP)) return shown;
  }
};

const useWidth = () => {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
};

const total = (points: FlowPoint[]) =>
  points.reduce(
    (sum, p) => ({
      passed: sum.passed + p.passed,
      limited: sum.limited + p.limited,
      failed: sum.failed + p.failed,
    }),
    { passed: 0, limited: 0, failed: 0 },
  );

const KEY = {
  passed: <span className="h-[3px] w-4 rounded-full bg-flow-passed" />,
  limited: <span className="h-3 w-2 rounded-[2px] bg-flow-limited" />,
  failed: <span className="h-3 w-2 rounded-[2px] bg-flow-failed" />,
  marker: <span className="h-3.5 w-[3px] rounded-full bg-fg" />,
};

function Figure({
  name,
  value,
  mark,
  href,
}: {
  name: string;
  value: number;
  mark: keyof typeof KEY;
  href?: string;
}) {
  const content = (
    <>
      <span aria-hidden className="flex w-4 shrink-0 justify-center">
        {KEY[mark]}
      </span>
      <span className="text-fg-2">{name}</span>
      <span className="font-semibold tabular-nums">{formatCount(value)}</span>
    </>
  );
  const box = "inline-flex min-h-6 items-center gap-1.5 text-sm touch:min-h-11";
  // Nothing to open for a count of zero.
  if (!href || value === 0) return <span className={box}>{content}</span>;
  return (
    <Link
      href={href}
      className={`${box} underline decoration-line-strong decoration-1 hover:decoration-fg`}
    >
      {content}
    </Link>
  );
}

/**
 * Traffic over time, drawn as the mark draws it: a line that passes, and what was turned
 * away or broke hanging below it. Takes plain counts and knows nothing about where they
 * came from.
 *
 * The figures above the chart are its legend and its readout. They show the whole period
 * until a time is chosen with the pointer, a tap or the arrow keys.
 */
export function Flow({
  label,
  period,
  points,
  markers,
  markerName = "Anomalies",
  markerHref,
  height = 260,
  formatTime,
  formatTick = formatTime,
  hrefFor,
}: {
  /** What the chart shows, for someone who cannot see it. */
  label: string;
  /** Names the whole period, as in "Last 24 hours". */
  period: string;
  points: FlowPoint[];
  /** Leave out where they would mean nothing. An empty list says there were none. */
  markers?: FlowMarker[];
  markerName?: string;
  markerHref?: string;
  height?: number;
  formatTime: (iso: string) => string;
  formatTick?: (iso: string) => string;
  /** Where the requests behind a figure can be seen. Null is the whole period. */
  hrefFor?: (outcome: FlowOutcome, point: FlowPoint | null) => string | undefined;
}) {
  const [box, width] = useWidth();
  // By time, not position: a refresh shifts every bucket along.
  const [pinned, setPinned] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const shape = useMemo(
    () => (width > 0 && points.length > 0 ? layOut(points, width, height) : null),
    [points, width, height],
  );
  const labels = useMemo(() => (shape ? placeLabels(points, shape, formatTick) : []), [points, shape, formatTick]);
  const markerCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const marker of markers ?? []) {
      const at = points.findLastIndex((point) => point.time <= marker.time);
      if (at >= 0) counts.set(at, (counts.get(at) ?? 0) + marker.count);
    }
    return counts;
  }, [markers, points]);

  const indexOf = (time: string | null) =>
    time === null ? -1 : points.findIndex((point) => point.time === time);
  const pinnedAt = indexOf(pinned);
  const chosenAt = indexOf(hovered) >= 0 ? indexOf(hovered) : pinnedAt;
  const chosen = chosenAt >= 0 ? points[chosenAt] : null;
  const figures = chosen ?? total(points);
  const markerTotal = [...markerCounts.values()].reduce((sum, count) => sum + count, 0);
  const all = figures.passed + figures.limited + figures.failed;
  const allHref = all > 0 ? hrefFor?.("all", chosen) : undefined;
  const heading = chosen ? formatTime(chosen.time) : period;

  const pointAt = (event: MouseEvent<HTMLElement>) => {
    if (!shape) return null;
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left - AXIS_WIDTH;
    return points[Math.max(0, Math.min(points.length - 1, Math.floor(x / shape.slot)))].time;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const from = pinnedAt >= 0 ? pinnedAt : points.length;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: points.length - 1 }[event.key];
    if (event.key === "Escape" && pinned) setPinned(null);
    else if (to === undefined) return;
    else setPinned(points[Math.max(0, Math.min(points.length - 1, to))].time);
    event.preventDefault();
  };

  const spoken = (point: FlowPoint, at: number) =>
    `${formatTime(point.time)}: ${formatCount(point.passed)} passed, ${formatCount(point.limited)} limited, ${formatCount(point.failed)} failed${
      markers ? `, ${markerCounts.get(at) ?? 0} ${markerName.toLowerCase()}` : ""
    }`;

  return (
    <figure aria-label={label} className="m-0">
      <figcaption className="grid grid-cols-2 items-center gap-x-5 gap-y-1 sm:flex sm:flex-wrap" data-testid="flow-readout">
        <span className="col-span-2 min-h-6 text-sm sm:min-w-52">
          {allHref ? (
            <Link
              href={allHref}
              className="inline-flex min-h-6 items-center font-medium underline decoration-line-strong decoration-1 hover:decoration-fg touch:min-h-11"
            >
              {heading}
            </Link>
          ) : (
            <span className="inline-flex min-h-6 items-center font-medium touch:min-h-11">{heading}</span>
          )}
        </span>
        <Figure name="Passed" value={figures.passed} mark="passed" />
        <Figure name="Limited" value={figures.limited} mark="limited" href={hrefFor?.("limited", chosen)} />
        <Figure name="Failed" value={figures.failed} mark="failed" href={hrefFor?.("failed", chosen)} />
        {markers && (
          <Figure
            name={markerName}
            value={chosen ? (markerCounts.get(chosenAt) ?? 0) : markerTotal}
            mark="marker"
            href={markerHref}
          />
        )}
      </figcaption>

      <div
        ref={box}
        role="slider"
        tabIndex={0}
        aria-label="Choose a time"
        aria-valuemin={0}
        aria-valuemax={Math.max(points.length - 1, 0)}
        aria-valuenow={Math.max(pinnedAt, 0)}
        aria-valuetext={pinnedAt >= 0 ? spoken(points[pinnedAt], pinnedAt) : `${period}, no time chosen`}
        className="mt-2 cursor-crosshair touch-pan-y rounded-md"
        style={{ height }}
        onKeyDown={onKeyDown}
        onPointerMove={(event) => event.pointerType === "mouse" && setHovered(pointAt(event))}
        onPointerLeave={() => setHovered(null)}
        onClick={(event) => {
          const time = pointAt(event);
          setPinned(time === pinned ? null : time);
        }}
      >
        {shape && (
          <svg aria-hidden width={width} height={height} className="block">
            {shape.valueTicks.map(({ value, y }) => (
              <g key={y}>
                <line x1={AXIS_WIDTH} x2={shape.right} y1={y} y2={y} stroke="var(--chart-grid)" />
                <text x={AXIS_WIDTH - 8} y={y} dy="0.32em" textAnchor="end" className="fill-fg-3 text-[11px] tabular-nums">
                  {formatCompact(value)}
                </text>
              </g>
            ))}
            {labels.map(({ time, text, left }) => (
              <text
                key={time}
                data-time-label
                x={left}
                y={height - 6}
                className="fill-fg-3 text-[11px]"
              >
                {text}
              </text>
            ))}

            {chosenAt >= 0 && (
              <rect
                x={shape.dots[chosenAt].x - shape.slot / 2}
                y={0}
                width={shape.slot}
                height={height - AXIS_HEIGHT}
                className="fill-hover"
              />
            )}

            <path d={shape.area} fill="var(--flow-passed)" opacity={0.1} />
            <line x1={AXIS_WIDTH} x2={shape.right} y1={shape.baseline} y2={shape.baseline} stroke="var(--line-strong)" />
            {shape.marks.map(({ x, failed, limited }, i) => (
              <g key={points[i].time}>
                {failed.height > 0 && (
                  <rect x={x} width={shape.barWidth} {...failed} rx={1.5} fill="var(--flow-failed)" data-mark="failed" />
                )}
                {limited.height > 0 && (
                  <rect x={x} width={shape.barWidth} {...limited} rx={1.5} fill="var(--flow-limited)" data-mark="limited" />
                )}
              </g>
            ))}

            <g fill="none" stroke="var(--flow-passed)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
              <path d={shape.line} />
              <path d={shape.partial} strokeDasharray="1 5" />
            </g>
            {[...markerCounts.keys()].map((at) => {
              const { x, y } = shape.dots[at];
              return (
                <g key={points[at].time} data-mark="marker" strokeLinecap="round">
                  <line x1={x} x2={x} y1={y - POST_HEIGHT / 2} y2={y + POST_HEIGHT / 2} stroke="var(--surface)" strokeWidth={7} />
                  <line x1={x} x2={x} y1={y - POST_HEIGHT / 2} y2={y + POST_HEIGHT / 2} stroke="var(--fg)" strokeWidth={3} />
                </g>
              );
            })}
            {chosen && !markerCounts.has(chosenAt) && (
              <circle
                cx={shape.dots[chosenAt].x}
                cy={shape.dots[chosenAt].y}
                r={4.5}
                fill="var(--flow-passed)"
                stroke="var(--surface)"
                strokeWidth={2}
              />
            )}
          </svg>
        )}
      </div>
    </figure>
  );
}

/** The same three outcomes as one bar for a table row. The row must also have the figures. */
export function FlowBar({
  passed,
  limited,
  failed,
  max,
}: Omit<FlowPoint, "time"> & {
  /** The largest total in the table, which fills the width. */
  max: number;
}) {
  const parts = [
    { name: "passed", value: passed, color: "bg-flow-passed" },
    { name: "limited", value: limited, color: "bg-flow-limited" },
    { name: "failed", value: failed, color: "bg-flow-failed" },
  ].filter((part) => part.value > 0);
  return (
    <span
      aria-hidden
      className="flex h-1.5 gap-0.5"
      style={{ width: `${(100 * (passed + limited + failed)) / Math.max(max, 1)}%`, minWidth: 12 }}
    >
      {parts.map(({ name, value, color }) => (
        <span key={name} className={`min-w-[3px] rounded-full ${color}`} style={{ flexGrow: value, flexBasis: 0 }} />
      ))}
    </span>
  );
}
