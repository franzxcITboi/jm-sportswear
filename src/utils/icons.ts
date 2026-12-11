// ============================================================================
// JM MAKER SPORTSWEAR — JERSEY-THEMED SVG ICONS & MINI JERSEY THUMBNAILS
// Clean sportswear icons wrapped in simple rounded badges across Dashboard,
// Sidebar, KPI cards, Recent Orders, Inventory, Staff, Payments, and Alerts.
// Zero shopping-bag or cardboard-box icons.
// ============================================================================

import { escapeHtml } from "./dom";

export type IconBadgeTone = "red" | "green" | "slate" | "amber";

function wrapBadge(
  svg: string,
  tone: IconBadgeTone = "red",
  size: "sm" | "md" = "md"
): string {
  return `<span class="icon-badge icon-badge-${tone} icon-badge-${size}" aria-hidden="true">${svg}</span>`;
}

/** Main Dashboard / Jersey Icon */
export function renderJerseyIcon(
  tone: IconBadgeTone = "red",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="M8.5 3.5L5 5.2 2.5 9.2l3 2 1.8-2.2V20.5h9.4V9l1.8 2.2 3-2L19 5.2l-3.5-1.7a3.6 3.6 0 0 1-7 0z"></path>
    <path d="M9.6 10.5h4.8"></path>
    <path d="M12 10.5v5.5"></path>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Total Sales / Verified Sales — Jersey with Peso (₱) Symbol */
export function renderJerseyPesoIcon(
  tone: IconBadgeTone = "green",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
    <path d="M8.5 3.5L5 5.2 2.5 9l2.8 1.9 1.7-2v11.6h10V8.9l1.7 2L21.5 9 19 5.2l-3.5-1.7a3.6 3.6 0 0 1-7 0z"></path>
    <path d="M10.4 16.4V9.8h2.2a1.75 1.75 0 0 1 0 3.5h-2.2"></path>
    <line x1="9.2" y1="11.2" x2="14.5" y2="11.2"></line>
    <line x1="9.2" y1="12.7" x2="14.5" y2="12.7"></line>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Total Orders / Custom Orders — Jersey Uniform Set (Jersey + Shorts) */
export function renderJerseyOrderIcon(
  tone: IconBadgeTone = "red",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
    <path d="M9 3l-3 1.4-2 3.2 2.3 1.5 1.3-1.4v7.3h8.8V7.7l1.3 1.4 2.3-1.5-2-3.2L15 3a3 3 0 0 1-6 0z"></path>
    <path d="M7.8 16.5h8.4l1 4.5h-3.6l-1.6-2.4-1.6 2.4H6.8l1-4.5z"></path>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Inventory / Units Sold — Stacked Jerseys Icon */
export function renderStackedJerseysIcon(
  tone: IconBadgeTone = "slate",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
    <path d="M8.8 3.2L5.5 4.7 3.2 8.2l2.6 1.7 1.4-1.7v7.3h9.6V8.2l1.4 1.7 2.6-1.7-2.3-3.5-3.3-1.5a3.3 3.3 0 0 1-6.4 0z"></path>
    <path d="M5.5 18.2h13"></path>
    <path d="M7 21h10"></path>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Staff Overview — Simple Staff Profile Icon */
export function renderStaffProfileIcon(
  tone: IconBadgeTone = "slate",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="8" r="4"></circle>
    <path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"></path>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Payment History / Balances — Peso (₱) Payment Icon */
export function renderPesoPaymentIcon(
  tone: IconBadgeTone = "amber",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="9"></circle>
    <path d="M9.5 16.5V7.8h3.1a2.35 2.35 0 0 1 0 4.7H9.5"></path>
    <line x1="8" y1="9.6" x2="15.6" y2="9.6"></line>
    <line x1="8" y1="11.4" x2="15.6" y2="11.4"></line>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Sales Reports — Sales Graph Icon */
export function renderSalesGraphIcon(
  tone: IconBadgeTone = "red",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="M3 3v18h18"></path>
    <path d="M7 15l4-4 3 3 5-6"></path>
    <polyline points="15 8 19 8 19 12"></polyline>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Alerts / Notifications — Notification Bell Icon */
export function renderNotificationBellIcon(
  tone: IconBadgeTone = "red",
  size: "sm" | "md" = "md"
): string {
  const svg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
    <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
  </svg>`;
  return wrapBadge(svg, tone, size);
}

/** Inline search magnifying glass SVG (positioned cleanly inside .search-box-wrap) */
export function renderSearchBoxHtml(opts: {
  id: string;
  value: string;
  placeholder: string;
  extraClass?: string;
}): string {
  return `<div class="search-box-wrap ${opts.extraClass || ""}">
    <svg class="search-box-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7"></circle>
      <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
    </svg>
    <input
      type="search"
      id="${escapeHtml(opts.id)}"
      class="toolbar-input search-box-input"
      placeholder="${escapeHtml(opts.placeholder)}"
      value="${escapeHtml(opts.value)}"
      autocomplete="off"
    />
  </div>`;
}

const MINI_JERSEY_COLORS: Array<{ key: string; fill: string; trim: string }> = [
  { key: "red", fill: "#c62828", trim: "#ffffff" },
  { key: "maroon", fill: "#7f1d1d", trim: "#fde047" },
  { key: "black", fill: "#1f2937", trim: "#ef4444" },
  { key: "navy", fill: "#1e3a8a", trim: "#facc15" },
  { key: "blue", fill: "#2563eb", trim: "#ffffff" },
  { key: "green", fill: "#15803d", trim: "#ffffff" },
  { key: "yellow", fill: "#eab308", trim: "#1f2937" },
  { key: "gold", fill: "#d97706", trim: "#111827" },
  { key: "purple", fill: "#7e22ce", trim: "#fde047" },
  { key: "orange", fill: "#ea580c", trim: "#ffffff" },
  { key: "white", fill: "#f8fafc", trim: "#c62828" },
  { key: "gray", fill: "#64748b", trim: "#ffffff" },
];

function pickJerseyColors(colorway?: string): { fill: string; trim: string } {
  const lower = String(colorway || "").toLowerCase();
  const matched = MINI_JERSEY_COLORS.find((c) => lower.includes(c.key));
  return matched || { fill: "#c62828", trim: "#ffffff" };
}

/**
 * Renders a small jersey thumbnail for Recent Orders & Inventory previews:
 * uses uploaded mockup image if available, otherwise renders a crisp mini-jersey
 * SVG tinted from the order's colorway.
 */
export function renderMiniJerseyThumbHtml(opts: {
  imageUrl?: string;
  colorway?: string;
  label?: string;
}): string {
  if (opts.imageUrl) {
    return `<div class="jersey-mini-thumb has-img" title="${escapeHtml(
      opts.label || "Jersey Design"
    )}">
      <img src="${escapeHtml(opts.imageUrl)}" alt="${escapeHtml(
      opts.label || "Jersey Preview"
    )}" />
    </div>`;
  }
  const palette = pickJerseyColors(opts.colorway);
  return `<div class="jersey-mini-thumb" title="${escapeHtml(
    opts.colorway || opts.label || "Custom Jersey"
  )}" aria-hidden="true">
    <svg viewBox="0 0 32 32" width="26" height="26" fill="none">
      <path d="M11 5L6.5 7.2 3.5 12.2l3.8 2.4 2.2-2.6V27h13V12l2.2 2.6 3.8-2.4-3-5L21 5c-1.1 2-2.7 3-5 3s-3.9-1-5-3z" fill="${palette.fill}" stroke="#1f2937" stroke-width="1.3" stroke-linejoin="round"></path>
      <path d="M12.5 14h7" stroke="${palette.trim}" stroke-width="1.8" stroke-linecap="round"></path>
      <path d="M14 18.5h4" stroke="${palette.trim}" stroke-width="1.6" stroke-linecap="round" opacity="0.85"></path>
    </svg>
  </div>`;
}
