// ============================================================================
// JM MAKER SPORTSWEAR — TWO-STEP VERIFICATION (2FA) REAL OTP SERVICE
// Strictly verifies owner identity using real Gmail or Philippine mobile (+63)
// verification codes delivered via Supabase Auth (or configured backend OTP
// webhook). NEVER generates, stores, or displays verification codes in the
// browser UI or client storage.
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
const OTP_CHALLENGES_KEY = "jm_owner_otp_challenges_v2";
const OTP_RATE_LIMIT_KEY = "jm_owner_otp_ratelimit_v1";

export const OTP_TTL_SECONDS = 300; // 5 minutes
export const OTP_RESEND_COOLDOWN_SECONDS = 30; // 30 seconds
const OTP_TTL_MS = OTP_TTL_SECONDS * 1000;
const OTP_RESEND_COOLDOWN_MS = OTP_RESEND_COOLDOWN_SECONDS * 1000;
const OTP_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes sliding window
const OTP_MAX_REQUESTS_PER_WINDOW = 5;
const OTP_MAX_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type OtpDeliveryMode = "supabase-email" | "supabase-sms" | "webhook";

/**
 * Non-secret challenge tracking metadata stored in sessionStorage.
 * Note: NO OTP secret/code is ever generated or stored on the client.
 */
interface StoredOtpChallenge {
  challengeId: string;
  purpose: OtpPurpose;
  channel: OtpChannel;
  destination: string;
  expiresAt: number;
  createdAt: number;
  attempts: number;
  used: boolean;
  deliveryMode: OtpDeliveryMode;
}

export interface RequestOtpResult {
  success: boolean;
  challengeId?: string;
  channel?: OtpChannel;
  maskedDestination?: string;
  expiresInSeconds?: number;
  cooldownRemainingSeconds?: number;
  deliveryMode?: OtpDeliveryMode;
  notice?: string;
  error?: string;
}

export interface VerifyOtpResult {
  success: boolean;
  error?: string;
  attemptsRemaining?: number;
}

function generateChallengeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `otp_${crypto.randomUUID()}`;
  }
  const bytes = new Uint32Array(2);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    return `otp_${Date.now().toString(36)}_${bytes[0].toString(36)}${bytes[1].toString(36)}`;
  }
  return `otp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function getOtpWebhookUrl(): string {
  return (
    (import.meta as unknown as { env?: Record<string, string | undefined> })?.env
      ?.VITE_OTP_WEBHOOK_URL?.trim() || ""
  );
}

function readChallenges(): Record<string, StoredOtpChallenge> {
  try {
    // Clean up any legacy v1 entries that may exist from earlier builds
    sessionStorage.removeItem("jm_owner_otp_challenges_v1");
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

function checkOtpRateLimit(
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
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

function recordOtpRateLimitHit(rateKey: string, now: number): void {
  try {
    const raw = sessionStorage.getItem(OTP_RATE_LIMIT_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
    const existing = Array.isArray(parsed[rateKey]) ? parsed[rateKey] : [];
    const recent = existing.filter((ts) => now - ts < OTP_RATE_WINDOW_MS);
    recent.push(now);
    parsed[rateKey] = recent;
    sessionStorage.setItem(OTP_RATE_LIMIT_KEY, JSON.stringify(parsed));
  } catch {
    // ignore
  }
}

function mapSupabaseOtpSendError(
  rawMessage: string,
  channel: OtpChannel
): string {
  const msg = String(rawMessage || "");
  if (/signups?\s+not\s+allowed/i.test(msg)) {
    return channel === "gmail"
      ? "This Gmail address is not registered as an authorized owner account."
      : "This +63 mobile number is not registered for owner SMS verification. Use your registered Gmail OTP instead.";
  }
  if (
    /phone.*disabled|unsupported\s+phone\s+provider|sms.*provider|twilio|vonage|messagebird/i.test(
      msg
    )
  ) {
    return "SMS OTP delivery is not yet enabled on the authentication server. Please verify with Gmail OTP or configure an SMS provider in Supabase Auth.";
  }
  if (/rate\s*limit|security\s*purposes|only\s+request\s+this\s+after|429|too\s+many/i.test(msg)) {
    return "Too many verification code requests. Please wait a minute before requesting another code.";
  }
  if (/invalid\s+email/i.test(msg)) {
    return "Please enter a valid Gmail address (e.g., owner@gmail.com).";
  }
  return (
    msg ||
    (channel === "gmail"
      ? "Unable to send Gmail verification code right now. Please try again."
      : "Unable to send SMS verification code right now. Please try again.")
  );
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
export function saveOwner2FASettings(
  settings: Partial<Owner2FASettings>
): Owner2FASettings {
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
 * Requests a real 6-digit OTP verification code sent directly to the owner's
 * Gmail inbox or Philippine mobile number (+63) via Supabase Auth or a
 * server-side OTP webhook. Enforces format validation, 30-second resend
 * cooldown, sliding-window rate limits, and 5-minute TTL.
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
  const rateKey = `${channel}:${destination}`;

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

    const rateCheck = checkOtpRateLimit(rateKey, now);
    if (!rateCheck.allowed) {
      return {
        success: false,
        error: `Too many OTP requests for this destination. Please try again in ${
          rateCheck.retryAfterMinutes || 1
        } minute(s).`,
      };
    }
  }

  let challengeId = generateChallengeId();
  const maskedDestination =
    channel === "gmail"
      ? maskEmailAddress(destination)
      : maskPhMobileNumber(destination);

  // 1. Optional custom server-side OTP backend webhook (code generated & verified server-side only)
  const otpWebhookUrl = getOtpWebhookUrl();
  if (otpWebhookUrl) {
    recordOtpRateLimitHit(rateKey, now);
    try {
      const resp = await fetch(otpWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "request",
          channel,
          destination,
          purpose,
          challengeId,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        success?: boolean;
        challengeId?: string;
        message?: string;
        error?: string;
      };
      if (!resp.ok || data.success === false) {
        return {
          success: false,
          error:
            data.error ||
            "Unable to deliver verification code through the configured OTP gateway.",
        };
      }
      if (data.challengeId) {
        challengeId = data.challengeId;
      }

      challenges[challengeId] = {
        challengeId,
        purpose,
        channel,
        destination,
        expiresAt: now + OTP_TTL_MS,
        createdAt: now,
        attempts: 0,
        used: false,
        deliveryMode: "webhook",
      };
      writeChallenges(challenges);

      return {
        success: true,
        challengeId,
        channel,
        maskedDestination,
        expiresInSeconds: OTP_TTL_SECONDS,
        deliveryMode: "webhook",
        notice:
          data.message ||
          (channel === "gmail"
            ? `A 6-digit verification code has been emailed to ${maskedDestination}. Check your inbox (or spam folder) and enter it below.`
            : `A 6-digit SMS verification code has been sent to ${maskedDestination}. Enter the code from your SMS below.`),
      };
    } catch (err) {
      logWarn("OTP", "Custom OTP webhook request failed.", err);
      return {
        success: false,
        error: "Unable to reach the OTP delivery server. Please try again shortly.",
      };
    }
  }

  // 2. Real Supabase Auth Gmail / SMS OTP delivery (NO client-side generated code fallback)
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error:
        "Live Gmail/SMS OTP delivery requires Supabase Auth configuration (VITE_SUPABASE_URL & VITE_SUPABASE_ANON_KEY) or VITE_OTP_WEBHOOK_URL.",
    };
  }

  recordOtpRateLimitHit(rateKey, now);

  if (channel === "gmail") {
    try {
      const emailRedirectTo = getAuthRedirectUrl();
      const { error } = await supabase.auth.signInWithOtp({
        email: destination,
        options: {
          shouldCreateUser: purpose === "owner_register",
          emailRedirectTo,
        },
      });

      if (error) {
        logWarn("OTP", "Supabase Gmail OTP request returned error.", error.message);
        return {
          success: false,
          error: mapSupabaseOtpSendError(error.message, "gmail"),
        };
      }

      challenges[challengeId] = {
        challengeId,
        purpose,
        channel: "gmail",
        destination,
        expiresAt: now + OTP_TTL_MS,
        createdAt: now,
        attempts: 0,
        used: false,
        deliveryMode: "supabase-email",
      };
      writeChallenges(challenges);

      return {
        success: true,
        challengeId,
        channel: "gmail",
        maskedDestination,
        expiresInSeconds: OTP_TTL_SECONDS,
        deliveryMode: "supabase-email",
        notice: `Verification email sent to ${maskedDestination}. Check your Gmail inbox (or spam folder) — enter the 6-digit code below, or click the verification link inside the email.`,
      };
    } catch (err) {
      logWarn("OTP", "Supabase Gmail OTP network failure.", err);
      return {
        success: false,
        error: "Could not connect to Gmail OTP delivery service. Please check your internet connection and try again.",
      };
    }
  }

  // channel === "mobile" -> Supabase Auth SMS OTP (+639XXXXXXXXX in E.164 format)
  try {
    const { error } = await supabase.auth.signInWithOtp({
      phone: destination,
      options: {
        shouldCreateUser: purpose === "owner_register",
      },
    });

    if (error) {
      logWarn("OTP", "Supabase SMS OTP request returned error.", error.message);
      return {
        success: false,
        error: mapSupabaseOtpSendError(error.message, "mobile"),
      };
    }

    challenges[challengeId] = {
      challengeId,
      purpose,
      channel: "mobile",
      destination,
      expiresAt: now + OTP_TTL_MS,
      createdAt: now,
      attempts: 0,
      used: false,
      deliveryMode: "supabase-sms",
    };
    writeChallenges(challenges);

    return {
      success: true,
      challengeId,
      channel: "mobile",
      maskedDestination,
      expiresInSeconds: OTP_TTL_SECONDS,
      deliveryMode: "supabase-sms",
      notice: `A 6-digit SMS verification code has been sent to ${maskedDestination}. Please enter the code received on your mobile phone.`,
    };
  } catch (err) {
    logWarn("OTP", "Supabase SMS OTP network failure.", err);
    return {
      success: false,
      error: "Could not connect to SMS OTP delivery service. Please try again or use Gmail OTP.",
    };
  }
}

/**
 * Verifies a 6-digit OTP code strictly against the real server-side provider
 * (Supabase Auth Email/SMS OTP or configured OTP webhook).
 */
export async function verifyOtpCode(params: {
  challengeId: string;
  code: string;
}): Promise<VerifyOtpResult> {
  const cleanCode = String(params.code || "").replace(/\D/g, "");
  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      success: false,
      error: "Please enter the 6-digit verification code sent to your Gmail or phone.",
    };
  }

  const challenges = readChallenges();
  const challenge = challenges[params.challengeId];

  if (!challenge) {
    return {
      success: false,
      error: "Verification session expired or not found. Please request a new 6-digit code.",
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
      error: "Verification code has expired. Please request a new 6-digit code.",
    };
  }

  if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
    return {
      success: false,
      attemptsRemaining: 0,
      error: "Too many incorrect attempts. Please request a new verification code.",
    };
  }

  // 1. Custom Server-Side OTP Webhook Verification
  if (challenge.deliveryMode === "webhook") {
    const otpWebhookUrl = getOtpWebhookUrl();
    if (!otpWebhookUrl) {
      return {
        success: false,
        error: "OTP verification gateway is not configured.",
      };
    }
    try {
      const resp = await fetch(otpWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "verify",
          channel: challenge.channel,
          destination: challenge.destination,
          purpose: challenge.purpose,
          challengeId: challenge.challengeId,
          code: cleanCode,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
      };
      if (resp.ok && data.success) {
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
          data.error ||
          (remaining > 0
            ? `Invalid verification code. ${remaining} attempt(s) remaining.`
            : "Too many incorrect attempts. Please request a new verification code."),
      };
    } catch {
      return {
        success: false,
        error: "Could not reach OTP verification server. Please try again.",
      };
    }
  }

  // 2. Supabase Auth Real Email / SMS OTP Verification
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Authentication service is not configured.",
    };
  }

  if (challenge.deliveryMode === "supabase-email") {
    let { error } = await supabase.auth.verifyOtp({
      email: challenge.destination,
      token: cleanCode,
      type: "email",
    });

    // Some new-user registration OTP tokens use type "signup"
    if (error && challenge.purpose === "owner_register") {
      const signupRetry = await supabase.auth.verifyOtp({
        email: challenge.destination,
        token: cleanCode,
        type: "signup",
      });
      error = signupRetry.error;
    }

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
          ? `Invalid or expired Gmail verification code. ${remaining} attempt(s) remaining.`
          : "Too many incorrect attempts. Please request a new verification code.",
    };
  }

  // challenge.deliveryMode === "supabase-sms"
  const { error } = await supabase.auth.verifyOtp({
    phone: challenge.destination,
    token: cleanCode,
    type: "sms",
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
        ? `Invalid or expired SMS verification code. ${remaining} attempt(s) remaining.`
        : "Too many incorrect attempts. Please request a new verification code.",
  };
}
