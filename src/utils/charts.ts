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
  const safe = Math.max(0, amount);
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return `\u20B1${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    const digits = safe >= 10_000 || Number.isInteger(k) ? 0 : 1;
    return `\u20B1${k.toFixed(digits)}k`;
  }
  return `\u20B1${Math.round(safe)}`;
}

/**
 * Computes a clean, human-readable Philippine Peso Y-axis ceiling divisible into
 * 4 equal grid intervals (0%, 25%, 50%, 75%, 100%).
 */
function computeNiceAxisMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1000;
  const roughStep = rawMax / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, roughStep))));
  const residual = roughStep / magnitude;
  let niceStep = magnitude;
  if (residual > 5) niceStep = 10 * magnitude;
  else if (residual > 2.5) niceStep = 5 * magnitude;
  else if (residual > 2) niceStep = 2.5 * magnitude;
  else if (residual > 1) niceStep = 2 * magnitude;
  return Math.max(4, niceStep * 4);
}

/**
 * Renders a responsive SVG vertical bar chart with thin proportional bars,
 * clean Philippine Peso gridlines, chronological X-axis labels, and hover tooltips.
 */
export function renderBarChartSvg(
  data: ChartDatum[],
  options?: {
    width?: number;
    height?: number;
    emptyMessage?: string;
    accentColor?: string;
  }
): string {
  const height = options?.height ?? 205;
  const accent = options?.accentColor || "var(--brand-red)";

  if (!data || data.length === 0 || data.every((d) => d.value <= 0)) {
    return `<div class="chart-empty-state">${escapeXml(
      options?.emptyMessage || "No verified sales recorded in this period."
    )}</div>`;
  }

  const baseWidth = options?.width ?? 720;
  const minPerSlot = data.length > 20 ? 24 : 38;
  const width = Math.max(baseWidth, data.length * minPerSlot + 76);
  const padTop = 24;
  const padRight = 20;
  const padBottom = 34;
  const padLeft = 58;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const rawMax = Math.max(1, ...data.map((d) => Math.max(0, Number(d.value) || 0)));
  const maxVal = computeNiceAxisMax(rawMax);
  const yTicks = [0, 0.25, 0.5, 0.75, 1];

  const gridLines = yTicks
    .map((ratio) => {
      const y = padTop + plotH * (1 - ratio);
      const val = maxVal * ratio;
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="svg-grid-line" />
        <text x="${padLeft - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="svg-axis-label">${escapeXml(
        formatCompactPeso(val)
      )}</text>
      `;
    })
    .join("");

  const slotW = plotW / Math.max(1, data.length);
  // Thin, proportional bars with generous spacing — never thick or bulky
  const barW = Math.min(18, Math.max(6.5, slotW * 0.32));
  const labelStep = data.length > 24 ? 3 : data.length > 14 ? 2 : 1;

  const bars = data
    .map((d, idx) => {
      const safeVal = Math.max(0, Number(d.value) || 0);
      const barH = Math.max(safeVal > 0 ? 3 : 0, (safeVal / maxVal) * plotH);
      const x = padLeft + idx * slotW + (slotW - barW) / 2;
      const y = padTop + plotH - barH;
      const cx = x + barW / 2;
      const tip = `${d.label}: ${formatPeso(safeVal, true)}${
        d.sublabel ? ` (${d.sublabel})` : ""
      }`;
      const showAxisLabel =
        labelStep === 1 || idx % labelStep === 0 || idx === data.length - 1;
      const showValLabel =
        safeVal > 0 && (data.length <= 12 || (data.length <= 31 && safeVal === rawMax));

      return `
        <g class="svg-bar-group">
          <title>${escapeXml(tip)}</title>
          <rect x="${padLeft + idx * slotW}" y="${padTop}" width="${slotW.toFixed(
        1
      )}" height="${plotH.toFixed(1)}" fill="transparent" />
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(
        1
      )}" height="${barH.toFixed(1)}" rx="3.5" fill="${accent}" class="svg-bar-rect" />
          ${
            showValLabel
              ? `<text x="${cx.toFixed(1)}" y="${Math.max(13, y - 5).toFixed(
                  1
                )}" text-anchor="middle" class="svg-val-label">${escapeXml(
                  formatCompactPeso(safeVal)
                )}</text>`
              : ""
          }
          ${
            showAxisLabel
              ? `<text x="${cx.toFixed(1)}" y="${height - 10}" text-anchor="middle" class="svg-axis-label">${escapeXml(
                  d.label
                )}</text>`
              : ""
          }
        </g>
      `;
    })
    .join("");

  return `
    <div class="svg-chart-scroll">
      <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" class="svg-chart" role="img" aria-label="Bar chart">
        ${gridLines}
        ${bars}
      </svg>
    </div>
  `;
}

let chartGradientSeq = 0;

/**
 * Renders a responsive SVG area/line trend chart showing chronological revenue trajectory.
 */
export function renderTrendLineChartSvg(
  data: ChartDatum[],
  options?: {
    width?: number;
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

  const baseWidth = options?.width ?? 720;
  const width = Math.max(baseWidth, data.length * 42 + 76);
  const padTop = 24;
  const padRight = 22;
  const padBottom = 34;
  const padLeft = 58;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const rawMax = Math.max(1, ...data.map((d) => Math.max(0, Number(d.value) || 0)));
  const maxVal = computeNiceAxisMax(rawMax);

  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const gridLines = yTicks
    .map((ratio) => {
      const y = padTop + plotH * (1 - ratio);
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="svg-grid-line" />
        <text x="${padLeft - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="svg-axis-label">${escapeXml(
        formatCompactPeso(maxVal * ratio)
      )}</text>
      `;
    })
    .join("");

  const stepX = data.length > 1 ? plotW / (data.length - 1) : 0;
  const points = data.map((d, idx) => {
    const safeVal = Math.max(0, Number(d.value) || 0);
    const x =
      data.length === 1 ? padLeft + plotW / 2 : padLeft + idx * stepX;
    const y = padTop + plotH - (safeVal / maxVal) * plotH;
    return { x, y, safeVal, datum: d };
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

  const labelStep = data.length > 24 ? 3 : data.length > 14 ? 2 : 1;
  const dots = points
    .map((p, idx) => {
      const tip = `${p.datum.label}: ${formatPeso(p.safeVal, true)}${
        p.datum.sublabel ? ` (${p.datum.sublabel})` : ""
      }`;
      const showAxisLabel =
        labelStep === 1 || idx % labelStep === 0 || idx === points.length - 1;
      return `
        <g>
          <title>${escapeXml(tip)}</title>
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="10" fill="transparent" />
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.8" class="svg-trend-dot" />
          ${
            showAxisLabel
              ? `<text x="${p.x.toFixed(1)}" y="${height - 10}" text-anchor="middle" class="svg-axis-label">${escapeXml(
                  p.datum.label
                )}</text>`
              : ""
          }
        </g>
      `;
    })
    .join("");

  return `
    <div class="svg-chart-scroll">
      <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" class="svg-chart" role="img" aria-label="Sales trend chart">
        <defs>
          <linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#c62828" stop-opacity="0.20" />
            <stop offset="100%" stop-color="#c62828" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${gridLines}
        <path d="${areaPath}" fill="url(#${gradientId})" />
        <path d="${linePath}" fill="none" stroke="var(--brand-red)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
        ${dots}
      </svg>
    </div>
  `;
}
