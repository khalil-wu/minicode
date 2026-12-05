import type { ArtifactChartType } from "../desktop/runtime";

export interface ChartDatum {
  label: string;
  value: number;
  x?: number;
  y?: number;
  color?: string;
}

const PALETTE = [
  "#2563eb",
  "#16a34a",
  "#d97706",
  "#9333ea",
  "#dc2626",
  "#0891b2",
  "#db2777",
  "#65a30d",
];

const DEFAULT_DATA: ChartDatum[] = [
  { label: "Q1", value: 24 },
  { label: "Q2", value: 38 },
  { label: "Q3", value: 31 },
  { label: "Q4", value: 49 },
];

export function normalizeChartData(
  series: Array<{ name?: string; label?: string; value?: number; values?: number[]; x?: number; y?: number; color?: string }> | undefined,
): ChartDatum[] {
  if (!Array.isArray(series) || series.length === 0) return DEFAULT_DATA;
  const rows: ChartDatum[] = [];
  series.forEach((entry, idx) => {
    if (typeof entry.value === "number" && Number.isFinite(entry.value)) {
      rows.push({
        label: entry.label || entry.name || `S${idx + 1}`,
        value: entry.value,
        x: entry.x,
        y: entry.y,
        color: entry.color || PALETTE[idx % PALETTE.length],
      });
    } else if (Array.isArray(entry.values) && entry.values.length > 0) {
      entry.values.forEach((v, vIdx) => {
        if (typeof v === "number" && Number.isFinite(v)) {
          rows.push({
            label: `${entry.name || entry.label || "S"}${vIdx + 1}`,
            value: v,
            color: entry.color || PALETTE[(idx + vIdx) % PALETTE.length],
          });
        }
      });
    }
  });
  return rows.length > 0 ? rows : DEFAULT_DATA;
}

export function ArtifactChartSvg({
  type,
  title,
  series,
  width = 360,
  height = 190,
}: {
  type: ArtifactChartType;
  title?: string;
  series?: Array<{ name?: string; label?: string; value?: number; values?: number[]; x?: number; y?: number; color?: string }>;
  width?: number;
  height?: number;
}) {
  const data = normalizeChartData(series);
  const padL = 28;
  const padR = 14;
  const padT = title ? 26 : 14;
  const padB = 24;
  const plotW = Math.max(80, width - padL - padR);
  const plotH = Math.max(60, height - padT - padB);
  const maxVal = Math.max(1, ...data.map((d) => Math.abs(d.value)));
  const minVal = Math.min(0, ...data.map((d) => d.value));
  const span = Math.max(1, maxVal - minVal);
  const yFor = (val: number) => padT + plotH - ((val - minVal) / span) * plotH;
  const baselineY = yFor(0);

  const renderBody = () => {
    switch (type) {
      case "bar":
      case "histogram": {
        const gap = type === "histogram" ? 1 : 8;
        const barW = Math.max(8, (plotW - gap * Math.max(0, data.length - 1)) / Math.max(1, data.length));
        return (
          <g>
            <line x1={padL} y1={baselineY} x2={padL + plotW} y2={baselineY} stroke="currentColor" strokeOpacity={0.2} />
            {data.map((d, idx) => {
              const x = padL + idx * (barW + gap);
              const y = d.value >= 0 ? yFor(d.value) : baselineY;
              const h = Math.max(2, Math.abs(yFor(d.value) - baselineY));
              return (
                <g key={`${d.label}-${idx}`}>
                  <rect x={x} y={y} width={barW} height={h} rx={type === "histogram" ? 1 : 3} fill={d.color || PALETTE[idx % PALETTE.length]} />
                  <text x={x + barW / 2} y={height - 6} fontSize={9} textAnchor="middle" fill="currentColor" fillOpacity={0.7}>
                    {d.label.slice(0, 8)}
                  </text>
                </g>
              );
            })}
          </g>
        );
      }

      case "line":
      case "area": {
        const stepX = data.length > 1 ? plotW / (data.length - 1) : plotW / 2;
        const pts = data.map((d, idx) => ({
          x: data.length > 1 ? padL + idx * stepX : padL + plotW / 2,
          y: yFor(d.value),
          label: d.label,
        }));
        const linePath = pts.map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        const areaPath = `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${baselineY.toFixed(1)} L${pts[0].x.toFixed(1)},${baselineY.toFixed(1)} Z`;
        return (
          <g>
            <line x1={padL} y1={baselineY} x2={padL + plotW} y2={baselineY} stroke="currentColor" strokeOpacity={0.2} />
            {type === "area" && <path d={areaPath} fill={PALETTE[0]} fillOpacity={0.18} />}
            <path d={linePath} fill="none" stroke={PALETTE[0]} strokeWidth={2} />
            {pts.map((p, idx) => (
              <g key={`${p.label}-${idx}`}>
                <circle cx={p.x} cy={p.y} r={3.5} fill={PALETTE[0]} />
                <text x={p.x} y={height - 6} fontSize={9} textAnchor="middle" fill="currentColor" fillOpacity={0.7}>
                  {p.label.slice(0, 8)}
                </text>
              </g>
            ))}
          </g>
        );
      }

      case "pie": {
        const total = Math.max(1, data.reduce((sum, d) => sum + Math.max(0, d.value), 0));
        const cx = width * 0.42;
        const cy = padT + plotH / 2;
        const r = Math.min(plotW * 0.34, plotH * 0.46);
        let acc = -Math.PI / 2;
        return (
          <g>
            {data.map((d, idx) => {
              const frac = Math.max(0, d.value) / total;
              const start = acc;
              const end = acc + frac * Math.PI * 2;
              acc = end;
              const x1 = cx + r * Math.cos(start);
              const y1 = cy + r * Math.sin(start);
              const x2 = cx + r * Math.cos(end);
              const y2 = cy + r * Math.sin(end);
              const largeArc = frac > 0.5 ? 1 : 0;
              const path = frac >= 0.999
                ? `M${cx},${cy - r} A${r},${r} 0 1,1 ${cx - 0.01},${cy - r} Z`
                : `M${cx},${cy} L${x1.toFixed(1)},${y1.toFixed(1)} A${r},${r} 0 ${largeArc},1 ${x2.toFixed(1)},${y2.toFixed(1)} Z`;
              return (
                <g key={`${d.label}-${idx}`}>
                  <path d={path} fill={d.color || PALETTE[idx % PALETTE.length]} />
                  <rect x={width * 0.72} y={padT + idx * 16} width={8} height={8} rx={2} fill={d.color || PALETTE[idx % PALETTE.length]} />
                  <text x={width * 0.72 + 12} y={padT + idx * 16 + 7} fontSize={9} fill="currentColor" fillOpacity={0.8}>
                    {d.label.slice(0, 9)}
                  </text>
                </g>
              );
            })}
          </g>
        );
      }

      case "scatter": {
        const xs = data.map((d, i) => (typeof d.x === "number" ? d.x : i + 1));
        const ys = data.map((d) => (typeof d.y === "number" ? d.y : d.value));
        const maxX = Math.max(1, ...xs);
        const maxY = Math.max(1, ...ys);
        return (
          <g>
            <line x1={padL} y1={padT + plotH} x2={padL + plotW} y2={padT + plotH} stroke="currentColor" strokeOpacity={0.2} />
            <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="currentColor" strokeOpacity={0.2} />
            {data.map((d, idx) => {
              const cx = padL + (xs[idx] / maxX) * plotW;
              const cy = padT + plotH - (ys[idx] / maxY) * plotH;
              return <circle key={`${d.label}-${idx}`} cx={cx} cy={cy} r={4.5} fill={d.color || PALETTE[idx % PALETTE.length]} fillOpacity={0.85} />;
            })}
          </g>
        );
      }

      case "waterfall": {
        let running = 0;
        const points = data.map((d) => {
          const start = running;
          running += d.value;
          return { ...d, start, end: running };
        });
        const allVals = [0, ...points.flatMap((p) => [p.start, p.end])];
        const wMin = Math.min(...allVals);
        const wMax = Math.max(1, ...allVals);
        const wSpan = Math.max(1, wMax - wMin);
        const wy = (v: number) => padT + plotH - ((v - wMin) / wSpan) * plotH;
        const barW = Math.max(10, (plotW - 8 * Math.max(0, points.length - 1)) / Math.max(1, points.length));
        return (
          <g>
            {points.map((p, idx) => {
              const x = padL + idx * (barW + 8);
              const y1 = wy(p.start);
              const y2 = wy(p.end);
              const top = Math.min(y1, y2);
              const h = Math.max(3, Math.abs(y2 - y1));
              return (
                <g key={`${p.label}-${idx}`}>
                  <rect x={x} y={top} width={barW} height={h} rx={2} fill={p.value >= 0 ? "#16a34a" : "#dc2626"} />
                  <text x={x + barW / 2} y={height - 6} fontSize={9} textAnchor="middle" fill="currentColor" fillOpacity={0.7}>
                    {p.label.slice(0, 7)}
                  </text>
                </g>
              );
            })}
          </g>
        );
      }

      case "funnel": {
        const sorted = [...data].sort((a, b) => b.value - a.value);
        const topVal = Math.max(1, sorted[0]?.value ?? 1);
        const rowH = Math.max(12, (plotH - 4 * Math.max(0, sorted.length - 1)) / Math.max(1, sorted.length));
        return (
          <g>
            {sorted.map((d, idx) => {
              const w = Math.max(24, (Math.max(0, d.value) / topVal) * plotW);
              const x = padL + (plotW - w) / 2;
              const y = padT + idx * (rowH + 4);
              return (
                <g key={`${d.label}-${idx}`}>
                  <rect x={x} y={y} width={w} height={rowH} rx={4} fill={d.color || PALETTE[idx % PALETTE.length]} />
                  <text x={padL + plotW / 2} y={y + rowH / 2 + 3} fontSize={9} textAnchor="middle" fill="#ffffff">
                    {d.label}: {d.value}
                  </text>
                </g>
              );
            })}
          </g>
        );
      }

      case "treemap": {
        const total = Math.max(1, data.reduce((s, d) => s + Math.max(1, Math.abs(d.value)), 0));
        let curX = padL;
        return (
          <g>
            {data.map((d, idx) => {
              const frac = Math.max(1, Math.abs(d.value)) / total;
              const w = Math.max(12, frac * plotW - 2);
              const x = curX;
              curX += frac * plotW;
              return (
                <g key={`${d.label}-${idx}`}>
                  <rect x={x} y={padT} width={w} height={plotH} rx={4} fill={d.color || PALETTE[idx % PALETTE.length]} />
                  {w > 28 && (
                    <text x={x + 6} y={padT + 14} fontSize={9} fill="#ffffff">
                      {d.label.slice(0, 8)}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        );
      }

      case "combo": {
        const gap = 8;
        const barW = Math.max(8, (plotW - gap * Math.max(0, data.length - 1)) / Math.max(1, data.length));
        const pts = data.map((d, idx) => ({
          x: padL + idx * (barW + gap) + barW / 2,
          y: yFor(d.value * 0.85),
        }));
        const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        return (
          <g>
            {data.map((d, idx) => {
              const x = padL + idx * (barW + gap);
              const y = yFor(d.value);
              return (
                <rect
                  key={`${d.label}-${idx}`}
                  x={x}
                  y={y}
                  width={barW}
                  height={Math.max(2, baselineY - y)}
                  rx={3}
                  fill={PALETTE[0]}
                  fillOpacity={0.45}
                />
              );
            })}
            <path d={path} fill="none" stroke={PALETTE[2]} strokeWidth={2} />
            {pts.map((p, idx) => (
              <circle key={idx} cx={p.x} cy={p.y} r={3} fill={PALETTE[2]} />
            ))}
          </g>
        );
      }
    }
  };

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={title || `${type} chart`}
      data-artifact-chart-type={type}
      style={{ display: "block", maxWidth: "100%", height: "auto" }}
    >
      {title && (
        <text x={padL} y={16} fontSize={11} fontWeight={600} fill="currentColor">
          {title}
        </text>
      )}
      {renderBody()}
    </svg>
  );
}
