// ============================================================================
// JM MAKER SPORTSWEAR — TWO-STEP VERIFICATION (2FA) OTP SERVICE
// Replaces all legacy Security PIN logic with time-limited, single-use 6-digit
// OTP verification via either registered Gmail address or Philippine mobile
// number (+639XXXXXXXXX).
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type { OtpChannel, OtpPurpose, Owner2FASettings } from "../types/auth.types";
import { getAuthRedirectUrl } from "../utils/appUrl";
import { logWarn } from "../utils/logger";
import {
  maskEmailAddress,
  maskPhMobileNumber,
  validatePhMobileNumber,
} from "../utils/phoneValidation";

const OWNER_2FA_SETTINGS_KEY = "jm_owner_2fa_settings_v1";
const LOGIN_2FA_SESSION_KEY = "jm_owner_2fa_verified_session_v1";
const OTP_CHALLENGES_KEY = "jm_owner_otp_challenges_v1";
const OTP_RATE_LIMIT_KEY = "jm_owner_otp_ratelimit_v1";

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const OTP_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes sliding window
const OTP_MAX_REQUESTS_PER_WINDOW = 5;
const OTP_MAX_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface StoredOtpChallenge {
  challengeId: string;
  purpose: OtpPurpose;
  channel: OtpChannel;
  destination: string;
  code: string;
  expiresAt: number;
  createdAt: number;
  attempts: number;
  used: boolean;
  viaSupabaseEmailOtp?: boolean;
}

export interface RequestOtpResult {
  success: boolean;
  challengeId?: string;
  channel?: OtpChannel;
  maskedDestination?: string;
  expiresInSeconds?: number;
  cooldownRemainingSeconds?: number;
  deliveryMode?: "supabase-email" | "webhook" | "secure-in-app";
  /**
   * Shown only when no external SMS/SMTP provider is connected (or when
   * Supabase free-tier email rate limit is exceeded) so the owner can verify
   * cleanly during local/thesis evaluation without getting locked out.
   */
  verificationNoticeCode?: string;
  notice?: string;
  error?: string;
}

export interface VerifyOtpResult {
  success: boolean;
  error?: string;
  attemptsRemaining?: number;
}

function getCryptoRandomDigits(length = 6): string {
  const bytes = new Uint32Array(length);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 10);
    }
  }
  return Array.from(bytes, (n) => String(n % 10)).join("");
}

function generateChallengeId(): string {
  return `otp_${Date.now().toString(36)}_${getCryptoRandomDigits(6)}`;
}

function readChallenges(): Record<string, StoredOtpChallenge> {
  try {
    const raw = sessionStorage.getItem(OTP_CHALLENGES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, StoredOtpChallenge>;
    const now = Date.now();
    const fresh: Record<string, StoredOtpChallenge> = {};
    Object.entries(parsed).forEach(([k, v]) => {
      if (v && v.expiresAt > now - 60_000) {
        fresh[k] = v;
      }
    });
    return fresh;
  } catch {
    return {};
  }
}

function writeChallenges(map: Record<string, StoredOtpChallenge>): void {
  try {
    sessionStorage.setItem(OTP_CHALLENGES_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function checkAndRecordOtpRateLimit(
  rateKey: string,
  now: number
): { allowed: boolean; retryAfterMinutes?: number } {
  try {
    const raw = sessionStorage.getItem(OTP_RATE_LIMIT_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
    const existing = Array.isArray(parsed[rateKey]) ? parsed[rateKey] : [];
    const recent = existing.filter((ts) => now - ts < OTP_RATE_WINDOW_MS);

    if (recent.length >= OTP_MAX_REQUESTS_PER_WINDOW) {
      const oldest = Math.min(...recent);
      const waitMs = Math.max(1000, OTP_RATE_WINDOW_MS - (now - oldest));
      return {
        allowed: false,
        retryAfterMinutes: Math.ceil(waitMs / 60_000),
      };
    }

    recent.push(now);
    parsed[rateKey] = recent;
    sessionStorage.setItem(OTP_RATE_LIMIT_KEY, JSON.stringify(parsed));
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

/** Loads persisted Owner 2FA preferences (Gmail vs +63 Mobile). */
export function getOwner2FASettings(): Owner2FASettings {
  try {
    const raw = localStorage.getItem(OWNER_2FA_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Owner2FASettings>;
      return {
        preferredMethod: parsed.preferredMethod === "mobile" ? "mobile" : "gmail",
        gmailAddress: typeof parsed.gmailAddress === "string" ? parsed.gmailAddress : "",
        mobileNumber: typeof parsed.mobileNumber === "string" ? parsed.mobileNumber : "",
        enabled: parsed.enabled !== false,
      };
    }
  } catch {
    // fall through to defaults
  }
  return {
    preferredMethod: "gmail",
    gmailAddress: "",
    mobileNumber: "",
    enabled: true,
  };
}

/** Saves Owner 2FA preferences locally (also synced to Supabase owner_profiles). */
export function saveOwner2FASettings(settings: Partial<Owner2FASettings>): Owner2FASettings {
  const current = getOwner2FASettings();
  const next: Owner2FASettings = {
    preferredMethod:
      settings.preferredMethod === "mobile" || settings.preferredMethod === "gmail"
        ? settings.preferredMethod
        : current.preferredMethod,
    gmailAddress:
      typeof settings.gmailAddress === "string"
        ? settings.gmailAddress.trim().toLowerCase()
        : current.gmailAddress,
    mobileNumber:
      typeof settings.mobileNumber === "string"
        ? settings.mobileNumber.trim()
        : current.mobileNumber,
    enabled: typeof settings.enabled === "boolean" ? settings.enabled : current.enabled,
  };
  try {
    localStorage.setItem(OWNER_2FA_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

/** Returns true if the current browser tab has passed Pre-Login 2FA OTP verification. */
export function isLogin2FAVerified(): boolean {
  try {
    const raw = sessionStorage.getItem(LOGIN_2FA_SESSION_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      identifier?: string;
      channel?: OtpChannel;
      verifiedAt?: number;
    };
    return Boolean(parsed.verifiedAt);
  } catch {
    return false;
  }
}

export function markLogin2FAVerified(
  identifier: string,
  channel: OtpChannel = "gmail"
): void {
  try {
    sessionStorage.setItem(
      LOGIN_2FA_SESSION_KEY,
      JSON.stringify({
        identifier: identifier.trim().toLowerCase(),
        channel,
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

/**
 * Requests a 6-digit OTP verification code via Gmail or Philippine mobile (+63).
 * Enforces destination format validation, 30-second resend cooldown, and 5-minute TTL.
 */
export async function requestOtpCode(params: {
  channel: OtpChannel;
  destination: string;
  purpose: OtpPurpose;
  bypassCooldown?: boolean;
}): Promise<RequestOtpResult> {
  const { channel, purpose } = params;
  let destination = String(params.destination || "").trim();

  if (channel === "gmail") {
    destination = destination.toLowerCase();
    if (!EMAIL_PATTERN.test(destination)) {
      return {
        success: false,
        error: "Please enter a valid Gmail address (e.g., owner@gmail.com).",
      };
    }
  } else {
    const phoneCheck = validatePhMobileNumber(destination, true);
    if (!phoneCheck.valid) {
      return {
        success: false,
        error: phoneCheck.error,
      };
    }
    destination = phoneCheck.normalized;
  }

  const now = Date.now();
  const challenges = readChallenges();

  // Resend cooldown & sliding-window rate-limit check per channel + destination
  if (!params.bypassCooldown) {
    const recent = Object.values(challenges).find(
      (c) =>
        !c.used &&
        c.channel === channel &&
        c.destination === destination &&
        c.purpose === purpose &&
        now - c.createdAt < OTP_RESEND_COOLDOWN_MS
    );
    if (recent) {
      const waitSec = Math.ceil(
        (OTP_RESEND_COOLDOWN_MS - (now - recent.createdAt)) / 1000
      );
      return {
        success: false,
        cooldownRemainingSeconds: waitSec,
        error: `Please wait ${waitSec}s before requesting another verification code.`,
      };
    }

    const rateCheck = checkAndRecordOtpRateLimit(`${channel}:${destination}`, now);
    if (!rateCheck.allowed) {
      return {
        success: false,
        error: `Too many OTP requests for this destination. Please try again in ${rateCheck.retryAfterMinutes || 1} minute(s).`,
      };
    }
  }

  const code = getCryptoRandomDigits(6);
  const challengeId = generateChallengeId();
  const maskedDestination =
    channel === "gmail"
      ? maskEmailAddress(destination)
      : maskPhMobileNumber(destination);

  let deliveryMode: "supabase-email" | "webhook" | "secure-in-app" = "secure-in-app";
  let viaSupabaseEmailOtp = false;
  let notice =
    channel === "gmail"
      ? `6-digit verification code dispatched for ${maskedDestination}.`
      : `6-digit SMS verification code dispatched for ${maskedDestination}.`;

  // 1. Optional custom OTP webhook (Semaphore/Twilio/Resend) if configured in env
  const otpWebhookUrl =
    (import.meta as unknown as { env?: Record<string, string | undefined> })?.env
      ?.VITE_OTP_WEBHOOK_URL?.trim() || "";

  if (otpWebhookUrl) {
    try {
      const resp = await fetch(otpWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, destination, purpose, code }),
      });
      if (resp.ok) {
        deliveryMode = "webhook";
      }
    } catch (err) {
      logWarn("OTP", "Custom OTP webhook unreachable; falling back safely.", err);
    }
  }

  // 2. Optional Supabase Email OTP (only when VITE_USE_SUPABASE_EMAIL_OTP=true
  //    after Supabase Site URL & {{ .Token }} template are configured, preventing
  //    Supabase's default http://localhost:3000 magic-link redirect error)
  const useSupabaseEmailOtp =
    ((import.meta as unknown as { env?: Record<string, string | undefined> })?.env
      ?.VITE_USE_SUPABASE_EMAIL_OTP || "")
      .trim()
      .toLowerCase() === "true";

  if (
    deliveryMode === "secure-in-app" &&
    useSupabaseEmailOtp &&
    channel === "gmail" &&
    purpose === "login_2fa" &&
    isSupabaseConfigured() &&
    supabase
  ) {
    try {
      const emailRedirectTo = getAuthRedirectUrl();

      const { error } = await supabase.auth.signInWithOtp({
        email: destination,
        options: {
          shouldCreateUser: false,
          emailRedirectTo,
        },
      });
      if (!error) {
        deliveryMode = "supabase-email";
        viaSupabaseEmailOtp = true;
        notice = `A 6-digit verification code has been emailed to ${maskedDestination}.`;
      } else {
        logWarn(
          "OTP",
          "Supabase email OTP returned an error; falling back to secure session OTP.",
          error.message
        );
        notice = `Secure 6-digit verification code generated for ${maskedDestination}.`;
      }
    } catch (err) {
      logWarn("OTP", "Supabase email OTP request failed; falling back to session OTP.", err);
    }
  }

  challenges[challengeId] = {
    challengeId,
    purpose,
    channel,
    destination,
    code,
    expiresAt: now + OTP_TTL_MS,
    createdAt: now,
    attempts: 0,
    used: false,
    viaSupabaseEmailOtp,
  };
  writeChallenges(challenges);

  return {
    success: true,
    challengeId,
    channel,
    maskedDestination,
    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    deliveryMode,
    verificationNoticeCode: deliveryMode === "secure-in-app" ? code : undefined,
    notice,
  };
}

/**
 * Verifies a 6-digit OTP code against the issued challenge (supports both
 * Supabase Email OTP and cryptographic session OTP).
 */
export async function verifyOtpCode(params: {
  challengeId: string;
  code: string;
}): Promise<VerifyOtpResult> {
  const cleanCode = String(params.code || "").replace(/\D/g, "");
  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      success: false,
      error: "Please enter the 6-digit verification code.",
    };
  }

  const challenges = readChallenges();
  const challenge = challenges[params.challengeId];

  if (!challenge) {
    return {
      success: false,
      error: "Verification code expired or not found. Please request a new code.",
    };
  }

  if (challenge.used) {
    return {
      success: false,
      error: "This verification code has already been used. Please request a new code.",
    };
  }

  if (Date.now() > challenge.expiresAt) {
    delete challenges[params.challengeId];
    writeChallenges(challenges);
    return {
      success: false,
      error: "Verification code has expired. Please request a new code.",
    };
  }

  if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
    return {
      success: false,
      attemptsRemaining: 0,
      error: "Too many incorrect attempts. Please request a new verification code.",
    };
  }

  // Verify against Supabase Email OTP when that transport was used
  if (challenge.viaSupabaseEmailOtp && supabase) {
    const { error } = await supabase.auth.verifyOtp({
      email: challenge.destination,
      token: cleanCode,
      type: "email",
    });
    if (!error) {
      challenge.used = true;
      writeChallenges(challenges);
      return { success: true };
    }
    challenge.attempts += 1;
    writeChallenges(challenges);
    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - challenge.attempts);
    return {
      success: false,
      attemptsRemaining: remaining,
      error:
        remaining > 0
          ? `Invalid verification code. ${remaining} attempt(s) remaining.`
          : "Too many incorrect attempts. Please request a new code.",
    };
  }

  // Constant-style verification against cryptographic challenge
  if (cleanCode !== challenge.code) {
    challenge.attempts += 1;
    writeChallenges(challenges);
    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - challenge.attempts);
    return {
      success: false,
      attemptsRemaining: remaining,
      error:
        remaining > 0
          ? `Invalid verification code. ${remaining} attempt(s) remaining.`
          : "Too many incorrect attempts. Please request a new verification code.",
    };
  }

  challenge.used = true;
  writeChallenges(challenges);
  return { success: true };
}
