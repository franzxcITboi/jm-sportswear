// ============================================================================
// JM MAKER SPORTSWEAR — APPLICATION URL & REDIRECT RESOLVER
// Centralizes origin resolution for local dev (localhost / LAN Wi-Fi IP) and
// the deployed Vercel domain (https://jm-maker-sportswear-ph.vercel.app).
// ============================================================================

export const PRODUCTION_APP_URL = "https://jm-maker-sportswear-ph.vercel.app";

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
 * Resolves the redirect URL for Supabase Auth emails (signup confirmation,
 * password recovery, and Magic Link verification).
 */
export function getAuthRedirectUrl(): string {
  return `${getAppBaseUrl()}/`;
}

/**
 * Builds the shareable tokenized customer payment verification link exposing
 * ONLY the opaque cryptographic token (`buyer.html?token=...`).
 */
export function getPaymentVerificationUrl(token: string): string {
  return `${getAppBaseUrl()}/buyer.html?token=${encodeURIComponent(token)}`;
}
