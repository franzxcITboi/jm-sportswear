// ============================================================================
// JM MAKER SPORTSWEAR — APPLICATION URL & REDIRECT RESOLVER
// Centralizes origin resolution and strict allowlisted redirect building for
// local dev (localhost / LAN Wi-Fi IP) and the deployed Vercel domain
// (https://jm-maker-sportswear-ph.vercel.app).
// ============================================================================

import type { MagicLinkPurpose } from "../types/auth.types";
import type { PageId } from "../types/system.types";

export const PRODUCTION_APP_URL = "https://jm-maker-sportswear-ph.vercel.app";

const ALLOWED_INTERNAL_PATHS = new Set<string>([
  "/",
  "/index.html",
  "/dashboard.html",
  "/customer.html",
]);

const ALLOWED_DASHBOARD_PAGES = new Set<PageId>([
  "overview",
  "pos-specs",
  "workflow",
  "inventory",
  "customer-portal",
  "payment-proofs",
  "sales-logbook",
  "analytics",
  "staff-monitoring",
  "notifications",
]);

/**
 * Resolves the active base URL (no trailing slash).
 * Priority:
 *   1. Explicit `VITE_PUBLIC_APP_URL` environment variable (if configured)
 *   2. Active browser origin (works automatically on Vercel, localhost, and LAN IP)
 *   3. Production Vercel URL (`https://jm-maker-sportswear-ph.vercel.app`)
 */
export function getAppBaseUrl(): string {
  const envPublicUrl = (
    (import.meta as unknown as { env?: Record<string, string | undefined> })?.env
      ?.VITE_PUBLIC_APP_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");

  if (envPublicUrl && /^https?:\/\//i.test(envPublicUrl)) {
    return envPublicUrl;
  }

  if (typeof window !== "undefined" && window.location?.origin) {
    const origin = window.location.origin.replace(/\/+$/, "");
    if (/^https?:\/\//i.test(origin)) {
      return origin;
    }
  }

  return PRODUCTION_APP_URL;
}

/**
 * Validates an internal application pathname against a strict allowlist to
 * prevent open-redirect vulnerabilities (blocks external hosts, `//...`, etc.).
 */
export function sanitizeSafeInternalPath(rawPath?: string | null): string {
  const cleaned = String(rawPath || "").trim();
  if (!cleaned || cleaned.includes("://") || cleaned.startsWith("//")) {
    return "/";
  }
  const normalized = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const pathOnly = normalized.split("?")[0].split("#")[0];
  return ALLOWED_INTERNAL_PATHS.has(pathOnly) ? pathOnly : "/";
}

/**
 * Validates an optional dashboard module page ID against the strict PageId allowlist.
 */
export function sanitizeSafeDashboardPage(rawPage?: string | null): PageId | null {
  const cleaned = String(rawPage || "").trim() as PageId;
  return ALLOWED_DASHBOARD_PAGES.has(cleaned) ? cleaned : null;
}

/**
 * Builds a strict, allowlisted Supabase verification redirect URL that returns
 * the owner to the exact originating JM Maker application page without open
 * redirects or unnecessary redirect hops.
 */
export function buildVerificationRedirectUrl(options?: {
  originPath?: string | null;
  returnPage?: PageId | null;
  purpose?: MagicLinkPurpose;
  handoffId?: string | null;
}): string {
  const baseUrl = getAppBaseUrl();
  const purpose = options?.purpose || "login_gate";

  if (purpose === "restricted_action") {
    const safePage = sanitizeSafeDashboardPage(options?.returnPage);
    const params = new URLSearchParams({ verified_action: "1" });
    if (safePage) {
      params.set("return_page", safePage);
    }
    return `${baseUrl}/dashboard.html?${params.toString()}`;
  }

  const currentPath =
    options?.originPath ??
    (typeof window !== "undefined" ? window.location?.pathname : "/");
  const safePath = sanitizeSafeInternalPath(currentPath);
  const targetPath = safePath === "/dashboard.html" ? "/" : safePath;
  const params = new URLSearchParams({ verify_flow: purpose });
  if (options?.handoffId) {
    params.set("handoff", options.handoffId);
  }
  return `${baseUrl}${targetPath}?${params.toString()}`;
}

/**
 * Resolves the default redirect URL for Supabase Auth emails (signup confirmation,
 * password recovery, and email verification).
 */
export function getAuthRedirectUrl(purpose: MagicLinkPurpose = "login_gate"): string {
  return buildVerificationRedirectUrl({ purpose });
}

/**
 * Builds the shareable tokenized customer payment verification link exposing
 * ONLY the opaque cryptographic token (`buyer.html?token=...`).
 */
export function getPaymentVerificationUrl(token: string): string {
  return `${getAppBaseUrl()}/buyer.html?token=${encodeURIComponent(token)}`;
}
