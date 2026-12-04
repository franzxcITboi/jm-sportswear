// ============================================================================
// JM MAKER SPORTSWEAR — MAGIC LINK VERIFICATION SERVICE
// Pure Supabase Magic Link URL authentication & owner verification:
//   - Zero 6-digit OTP inputs or client-generated codes anywhere on the site
//   - Pre-login Gmail Magic Link gate (unlocks Login Page upon clicking link)
//   - Cross-tab Magic Link verification for restricted dashboard actions
//   - 30-second resend cooldown & sliding-window rate limiting
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type { MagicLinkPurpose, Owner2FASettings } from "../types/auth.types";
import type { PageId } from "../types/system.types";
import { buildVerificationRedirectUrl } from "../utils/appUrl";
import { logWarn } from "../utils/logger";
import { maskEmailAddress } from "../utils/phoneValidation";
import {
  fetchAuthLimitStatus,
  formatDurationCompact,
  recordVerificationSent,
  VERIFICATION_RESEND_COOLDOWN_SECONDS,
} from "./authRateLimitService";

const OWNER_2FA_SETTINGS_KEY = "jm_owner_2fa_settings_v1";
const LOGIN_2FA_SESSION_KEY = "jm_owner_2fa_verified_session_v1";
const MAGIC_LINK_COOLDOWN_KEY = "jm_owner_magiclink_cooldown_v1";
const MAGIC_LINK_RATE_LIMIT_KEY = "jm_owner_magiclink_ratelimit_v1";
export const MAGIC_LINK_ACTION_VERIFIED_KEY =
  "jm_owner_magiclink_action_verified_v1";
export const MAGIC_LINK_LOGIN_VERIFIED_KEY =
  "jm_owner_magiclink_login_verified_v1";
export const VERIFICATION_BROADCAST_CHANNEL = "jm_owner_verification_sync_v1";

export const MAGIC_LINK_RESEND_COOLDOWN_SECONDS =
  VERIFICATION_RESEND_COOLDOWN_SECONDS; // 1800s = 30 minutes
const MAGIC_LINK_RESEND_COOLDOWN_MS = MAGIC_LINK_RESEND_COOLDOWN_SECONDS * 1000;
const MAGIC_LINK_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour sliding window
const MAGIC_LINK_MAX_REQUESTS_PER_WINDOW = 5;
const MAGIC_LINK_ACTION_VALID_MS = 15 * 60 * 1000; // 15 minutes
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface RequestMagicLinkResult {
  success: boolean;
  maskedEmail?: string;
  cooldownRemainingSeconds?: number;
  lockedRemainingSeconds?: number;
  resendAvailableAt?: string;
  notice?: string;
  error?: string;
}

function readCooldownMap(): Record<string, number> {
  try {
    const raw = sessionStorage.getItem(MAGIC_LINK_COOLDOWN_KEY);
    return raw ? (JSON.parse(raw) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function writeCooldownTimestamp(key: string, now: number): void {
  try {
    const map = readCooldownMap();
    map[key] = now;
    sessionStorage.setItem(MAGIC_LINK_COOLDOWN_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function checkRateLimit(
  rateKey: string,
  now: number
): { allowed: boolean; retryAfterMinutes?: number } {
  try {
    const raw = sessionStorage.getItem(MAGIC_LINK_RATE_LIMIT_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
    const existing = Array.isArray(parsed[rateKey]) ? parsed[rateKey] : [];
    const recent = existing.filter((ts) => now - ts < MAGIC_LINK_RATE_WINDOW_MS);

    if (recent.length >= MAGIC_LINK_MAX_REQUESTS_PER_WINDOW) {
      const oldest = Math.min(...recent);
      const waitMs = Math.max(1000, MAGIC_LINK_RATE_WINDOW_MS - (now - oldest));
      return {
        allowed: false,
        retryAfterMinutes: Math.ceil(waitMs / 60_000),
      };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

function recordRateLimitHit(rateKey: string, now: number): void {
  try {
    const raw = sessionStorage.getItem(MAGIC_LINK_RATE_LIMIT_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
    const existing = Array.isArray(parsed[rateKey]) ? parsed[rateKey] : [];
    const recent = existing.filter((ts) => now - ts < MAGIC_LINK_RATE_WINDOW_MS);
    recent.push(now);
    parsed[rateKey] = recent;
    sessionStorage.setItem(MAGIC_LINK_RATE_LIMIT_KEY, JSON.stringify(parsed));
  } catch {
    // ignore
  }
}

function mapSupabaseMagicLinkError(rawMessage: string): string {
  const msg = String(rawMessage || "");
  if (
    /otp_disabled|magic\s*link|email\s+logins?\s+are\s+disabled|signups?\s+not\s+allowed\s+for\s+otp/i.test(
      msg
    )
  ) {
    return "Email Magic Link is currently disabled in Supabase. Please sign in directly using your Owner Email and Password.";
  }
  if (/signups?\s+not\s+allowed/i.test(msg)) {
    return "This Gmail address is not registered as an authorized owner account.";
  }
  if (
    /rate\s*limit|security\s*purposes|only\s+request\s+this\s+after|429|too\s+many/i.test(
      msg
    )
  ) {
    return "Too many verification link requests. Please wait a bit before requesting another email.";
  }
  if (/invalid\s+email/i.test(msg)) {
    return "Please enter a valid Gmail address (e.g., owner@gmail.com).";
  }
  return (
    msg ||
    "Unable to send the verification link right now. Please try again."
  );
}

/** Loads persisted Owner Magic Link / Contact preferences. */
export function getOwner2FASettings(): Owner2FASettings {
  try {
    const raw = localStorage.getItem(OWNER_2FA_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Owner2FASettings>;
      return {
        preferredMethod: "gmail",
        gmailAddress:
          typeof parsed.gmailAddress === "string" ? parsed.gmailAddress : "",
        mobileNumber:
          typeof parsed.mobileNumber === "string" ? parsed.mobileNumber : "",
        enabled: parsed.enabled !== false,
      };
    }
  } catch {
    // fall through
  }
  return {
    preferredMethod: "gmail",
    gmailAddress: "",
    mobileNumber: "",
    enabled: true,
  };
}

/** Saves Owner Magic Link / Contact preferences locally. */
export function saveOwner2FASettings(
  settings: Partial<Owner2FASettings>
): Owner2FASettings {
  const current = getOwner2FASettings();
  const next: Owner2FASettings = {
    preferredMethod: "gmail",
    gmailAddress:
      typeof settings.gmailAddress === "string"
        ? settings.gmailAddress.trim().toLowerCase()
        : current.gmailAddress,
    mobileNumber:
      typeof settings.mobileNumber === "string"
        ? settings.mobileNumber.trim()
        : current.mobileNumber,
    enabled:
      typeof settings.enabled === "boolean" ? settings.enabled : current.enabled,
  };
  try {
    localStorage.setItem(OWNER_2FA_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

/** Returns true if the current browser tab has passed Pre-Login Magic Link verification. */
export function isLogin2FAVerified(): boolean {
  try {
    const raw = sessionStorage.getItem(LOGIN_2FA_SESSION_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      identifier?: string;
      verifiedAt?: number;
    };
    return Boolean(parsed.verifiedAt);
  } catch {
    return false;
  }
}

export function markLogin2FAVerified(identifier: string): void {
  try {
    sessionStorage.setItem(
      LOGIN_2FA_SESSION_KEY,
      JSON.stringify({
        identifier: identifier.trim().toLowerCase(),
        channel: "gmail",
        verifiedAt: Date.now(),
      })
    );
  } catch {
    // ignore
  }
}

export function clearLogin2FAVerified(): void {
  try {
    sessionStorage.removeItem(LOGIN_2FA_SESSION_KEY);
  } catch {
    // ignore
  }
}

function broadcastVerificationEvent(
  type: "login_verified" | "action_verified",
  email: string
): void {
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(VERIFICATION_BROADCAST_CHANNEL);
      ch.postMessage({
        type,
        email: email.trim().toLowerCase(),
        verifiedAt: Date.now(),
      });
      ch.close();
    }
  } catch {
    // Fallback to localStorage storage events
  }
}

/** Records a verified restricted-action email link click across browser tabs. */
export function recordMagicLinkActionVerified(email: string): void {
  try {
    localStorage.setItem(
      MAGIC_LINK_ACTION_VERIFIED_KEY,
      JSON.stringify({
        email: email.trim().toLowerCase(),
        verifiedAt: Date.now(),
      })
    );
  } catch {
    // ignore
  }
  broadcastVerificationEvent("action_verified", email);
}

/** Checks whether the owner recently clicked a restricted-action Magic Link. */
export function hasRecentMagicLinkActionVerification(
  expectedEmail: string,
  sinceTimestamp = 0
): boolean {
  try {
    const raw = localStorage.getItem(MAGIC_LINK_ACTION_VERIFIED_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { email?: string; verifiedAt?: number };
    const ts = Number(parsed.verifiedAt) || 0;
    if (!ts || ts < sinceTimestamp) return false;
    if (Date.now() - ts > MAGIC_LINK_ACTION_VALID_MS) return false;
    const target = expectedEmail.trim().toLowerCase();
    if (target && parsed.email && parsed.email !== target) return false;
    return true;
  } catch {
    return false;
  }
}

export function clearMagicLinkActionVerified(): void {
  try {
    localStorage.removeItem(MAGIC_LINK_ACTION_VERIFIED_KEY);
  } catch {
    // ignore
  }
}

/** Broadcasts a verified pre-login email link click so an already-open login tab auto-unlocks. */
export function recordMagicLinkLoginVerified(email: string): void {
  try {
    localStorage.setItem(
      MAGIC_LINK_LOGIN_VERIFIED_KEY,
      JSON.stringify({
        email: email.trim().toLowerCase(),
        verifiedAt: Date.now(),
      })
    );
  } catch {
    // ignore
  }
  broadcastVerificationEvent("login_verified", email);
}

/** Reads a recent cross-tab pre-login Magic Link verification (since the given timestamp). */
export function getRecentMagicLinkLoginVerification(
  sinceTimestamp = 0
): string | null {
  try {
    const raw = localStorage.getItem(MAGIC_LINK_LOGIN_VERIFIED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { email?: string; verifiedAt?: number };
    const ts = Number(parsed.verifiedAt) || 0;
    if (!ts || ts < sinceTimestamp) return null;
    if (Date.now() - ts > MAGIC_LINK_ACTION_VALID_MS) return null;
    return parsed.email ? parsed.email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Sends a real Supabase Email Verification Link to the owner's Gmail address.
 * Supports:
 *   - `login_gate`: Pre-login email verification before unlocking Login Page
 *   - `restricted_action`: Dashboard owner verification for sensitive actions
 *   - `password_reset`: Native Supabase password recovery link
 */
export async function requestMagicLink(params: {
  email: string;
  purpose: MagicLinkPurpose;
  bypassCooldown?: boolean;
  originPath?: string;
  returnPage?: PageId;
  handoffId?: string;
}): Promise<RequestMagicLinkResult> {
  const email = String(params.email || "").trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    return {
      success: false,
      error: "Please enter a valid Gmail address (e.g., owner@gmail.com).",
    };
  }

  const now = Date.now();
  const cooldownKey = `${params.purpose}:${email}`;
  const rateKey = `magic:${email}`;

  if (!params.bypassCooldown) {
    // 1. Check authoritative server-side lockout & 30-minute resend cooldown FIRST
    const serverLimits = await fetchAuthLimitStatus(email, params.purpose);
    const activeLockSec = Math.max(
      serverLimits.signinLockedSeconds,
      serverLimits.verifyLockedSeconds
    );
    if (activeLockSec > 0) {
      return {
        success: false,
        lockedRemainingSeconds: activeLockSec,
        error: `Too many authentication attempts. Please wait ${formatDurationCompact(
          activeLockSec
        )} before trying again.`,
      };
    }

    const lastSent = readCooldownMap()[cooldownKey] || 0;
    const localWaitSec =
      lastSent && now - lastSent < MAGIC_LINK_RESEND_COOLDOWN_MS
        ? Math.ceil((MAGIC_LINK_RESEND_COOLDOWN_MS - (now - lastSent)) / 1000)
        : 0;
    const effectiveWaitSec = Math.max(
      serverLimits.cooldownRemainingSeconds,
      localWaitSec
    );

    if (effectiveWaitSec > 0) {
      return {
        success: false,
        cooldownRemainingSeconds: effectiveWaitSec,
        resendAvailableAt: serverLimits.resendAvailableAt || undefined,
        error: `A verification link was already sent. Please wait ${formatDurationCompact(
          effectiveWaitSec
        )} before requesting another link (you can still complete verification using the email already sent).`,
      };
    }

    const rateCheck = checkRateLimit(rateKey, now);
    if (!rateCheck.allowed) {
      return {
        success: false,
        error: `Too many verification link requests. Please try again in ${
          rateCheck.retryAfterMinutes || 1
        } minute(s).`,
      };
    }
  }

  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error:
        "Email verification link delivery requires Supabase Auth configuration (VITE_SUPABASE_URL & VITE_SUPABASE_ANON_KEY).",
    };
  }

  const maskedEmail = maskEmailAddress(email);

  try {
    const redirectUrl = buildVerificationRedirectUrl({
      originPath: params.originPath,
      returnPage: params.returnPage,
      purpose: params.purpose,
      handoffId: params.handoffId,
    });

    if (params.purpose === "password_reset") {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: redirectUrl,
      });
      if (error) {
        // Delivery failed -> NEVER record a false resend cooldown!
        logWarn("EmailVerify", "Password reset link request failed.", error.message);
        return {
          success: false,
          error: mapSupabaseMagicLinkError(error.message),
        };
      }
      recordRateLimitHit(rateKey, now);
      writeCooldownTimestamp(cooldownKey, now);
      const sentMeta = await recordVerificationSent(email, params.purpose);
      return {
        success: true,
        maskedEmail,
        cooldownRemainingSeconds: sentMeta.cooldownSeconds,
        resendAvailableAt: sentMeta.resendAvailableAt,
        notice: `Password reset link sent to ${maskedEmail}. Open your Gmail inbox (or spam folder) and click the reset link to set a new password. Next resend available in 30 minutes.`,
      };
    }

    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        shouldCreateUser: params.purpose === "owner_register",
        emailRedirectTo: redirectUrl,
      },
    });

    if (error) {
      // Delivery failed -> NEVER record a false resend cooldown!
      logWarn("EmailVerify", "Supabase verification link request failed.", error.message);
      return {
        success: false,
        error: mapSupabaseMagicLinkError(error.message),
      };
    }

    recordRateLimitHit(rateKey, now);
    writeCooldownTimestamp(cooldownKey, now);
    const sentMeta = await recordVerificationSent(email, params.purpose);
    return {
      success: true,
      maskedEmail,
      cooldownRemainingSeconds: sentMeta.cooldownSeconds,
      resendAvailableAt: sentMeta.resendAvailableAt,
      notice:
        params.purpose === "restricted_action"
          ? `Verification link sent to ${maskedEmail}. Open Gmail and click the verification link — next resend available in 30 minutes.`
          : `Verification link sent to ${maskedEmail}. Open Gmail on this PC or on your mobile phone to verify — next resend available in 30 minutes.`,
    };
  } catch (err) {
    logWarn("EmailVerify", "Verification link network request failed.", err);
    return {
      success: false,
      error:
        "Could not connect to the email verification service. No email was sent — please check your connection and try again.",
    };
  }
}
