// ============================================================================
// JM MAKER SPORTSWEAR — RESPONSIVE SVG CHART BUILDERS
// Zero-dependency, lightweight, crisp SVG bar & trend-line charts for the
// Dashboard Revenue Graph and Sales Reports (Daily, Weekly, Monthly, Trend).
// ============================================================================

import { formatPeso } from "./formatters";

export interface ChartDatum {
  label: string;
  value: number;
  sublabel?: string;
}

function escapeXml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatCompactPeso(amount: number): string {
  if (amount >= 1_000_000) return `\u20B1${(amount / 1_000_000).toFixed(1)}M`;
  if (amount >= 1_000) return `\u20B1${(amount / 1_000).toFixed(amount >= 10_000 ? 0 : 1)}k`;
  return `\u20B1${Math.round(amount)}`;
}

/**
 * Renders a responsive SVG vertical bar chart with gridlines, hover titles,
 * and readable axis labels.
 */
export function renderBarChartSvg(
  data: ChartDatum[],
  options?: {
    height?: number;
    emptyMessage?: string;
    accentColor?: string;
  }
): string {
  const height = options?.height ?? 210;
  const accent = options?.accentColor || "var(--brand-red)";

  if (!data || data.length === 0 || data.every((d) => d.value <= 0)) {
    return `<div class="chart-empty-state">${escapeXml(
      options?.emptyMessage || "No verified sales recorded in this period."
    )}</div>`;
  }

  const width = Math.max(460, data.length * 56);
  const padTop = 24;
  const padRight = 16;
  const padBottom = 38;
  const padLeft = 56;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxVal = Math.max(1, ...data.map((d) => d.value));
  const yTicks = [0, 0.25, 0.5, 0.75, 1];

  const gridLines = yTicks
    .map((ratio) => {
      const y = padTop + plotH * (1 - ratio);
      const val = maxVal * ratio;
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="svg-grid-line" />
        <text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="svg-axis-label">${escapeXml(
        formatCompactPeso(val)
      )}</text>
      `;
    })
    .join("");

  const slotW = plotW / data.length;
  const barW = Math.min(36, Math.max(12, slotW * 0.56));

  const bars = data
    .map((d, idx) => {
      const barH = Math.max(d.value > 0 ? 3 : 0, (d.value / maxVal) * plotH);
      const x = padLeft + idx * slotW + (slotW - barW) / 2;
      const y = padTop + plotH - barH;
      const cx = x + barW / 2;
      const tip = `${d.label}: ${formatPeso(d.value, true)}${
        d.sublabel ? ` (${d.sublabel})` : ""
      }`;
      return `
        <g class="svg-bar-group">
          <title>${escapeXml(tip)}</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(
        1
      )}" height="${barH.toFixed(1)}" rx="5" fill="${accent}" class="svg-bar-rect" />
          ${
            d.value > 0 && data.length <= 12
              ? `<text x="${cx.toFixed(1)}" y="${Math.max(12, y - 5).toFixed(
                  1
                )}" text-anchor="middle" class="svg-val-label">${escapeXml(
                  formatCompactPeso(d.value)
                )}</text>`
              : ""
          }
          <text x="${cx.toFixed(1)}" y="${height - 12}" text-anchor="middle" class="svg-axis-label">${escapeXml(
        d.label
      )}</text>
        </g>
      `;
    })
    .join("");

  return `
    <div class="svg-chart-scroll">
      <svg viewBox="0 0 ${width} ${height}" class="svg-chart" role="img" aria-label="Sales bar chart">
        ${gridLines}
        ${bars}
      </svg>
    </div>
  `;
}

let chartGradientSeq = 0;

/**
 * Renders a responsive SVG area/line trend chart showing overall sales trajectory.
 */
export function renderTrendLineChartSvg(
  data: ChartDatum[],
  options?: {
    height?: number;
    emptyMessage?: string;
  }
): string {
  const height = options?.height ?? 205;
  const gradientId = `jmTrendFill_${++chartGradientSeq}`;

  if (!data || data.length === 0 || data.every((d) => d.value <= 0)) {
    return `<div class="chart-empty-state">${escapeXml(
      options?.emptyMessage || "No sales trend data yet."
    )}</div>`;
  }

  const width = Math.max(460, data.length * 52);
  const padTop = 22;
  const padRight = 20;
  const padBottom = 34;
  const padLeft = 56;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxVal = Math.max(1, ...data.map((d) => d.value));

  const yTicks = [0, 0.5, 1];
  const gridLines = yTicks
    .map((ratio) => {
      const y = padTop + plotH * (1 - ratio);
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="svg-grid-line" />
        <text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="svg-axis-label">${escapeXml(
        formatCompactPeso(maxVal * ratio)
      )}</text>
      `;
    })
    .join("");

  const stepX = data.length > 1 ? plotW / (data.length - 1) : 0;
  const points = data.map((d, idx) => {
    const x =
      data.length === 1 ? padLeft + plotW / 2 : padLeft + idx * stepX;
    const y = padTop + plotH - (d.value / maxVal) * plotH;
    return { x, y, datum: d };
  });

  const linePath = points
    .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");

  const first = points[0];
  const last = points[points.length - 1];
  const baseY = padTop + plotH;
  const areaPath = `${linePath} L${last.x.toFixed(1)},${baseY.toFixed(
    1
  )} L${first.x.toFixed(1)},${baseY.toFixed(1)} Z`;

  const dots = points
    .map((p) => {
      const tip = `${p.datum.label}: ${formatPeso(p.datum.value, true)}`;
      return `
        <g>
          <title>${escapeXml(tip)}</title>
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" class="svg-trend-dot" />
          <text x="${p.x.toFixed(1)}" y="${height - 10}" text-anchor="middle" class="svg-axis-label">${escapeXml(
        p.datum.label
      )}</text>
        </g>
      `;
    })
    .join("");

  return `
    <div class="svg-chart-scroll">
      <svg viewBox="0 0 ${width} ${height}" class="svg-chart" role="img" aria-label="Sales trend chart">
        <defs>
          <linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#c62828" stop-opacity="0.24" />
            <stop offset="100%" stop-color="#c62828" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${gridLines}
        <path d="${areaPath}" fill="url(#${gradientId})" />
        <path d="${linePath}" fill="none" stroke="var(--brand-red)" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" />
        ${dots}
      </svg>
    </div>
  `;
}
