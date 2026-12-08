// ============================================================================
// JM MAKER SPORTSWEAR — SERVER-SIDE AUTH RATE LIMITS, PROGRESSIVE LOCKOUT &
// SECURE CROSS-DEVICE AUTHENTICATION HANDOFF SERVICE
//
// Policy Summary (also enforced server-side in PostgreSQL Migration 012):
//   1. Resend Cooldown (SEPARATE from Lockout):
//      - Minimum 30 minutes (1800 seconds) between successful verification sends.
//      - Persisted server-side in `auth_rate_limits` (survives refreshes & tabs).
//      - Failed deliveries NEVER trigger a cooldown.
//      - Never blocks verifying an already-issued valid code or pairing code.
//   2. Progressive Temporary Lockout (SEPARATE from Resend Cooldown):
//      - 1–4 failed attempts: Allowed
//      - 5–7 failed attempts: 1 minute (60s)
//      - 8–10 failed attempts: 5 minutes (300s)
//      - 11–13 failed attempts: 10 minutes (600s)
//      - 14–16 failed attempts: 15 minutes (900s)
//      - 17+ failed attempts: 30 minutes (1800s max cap; never permanent)
//      - Resets to 0 upon successful authentication (and decays after 2h idle).
//   3. Cross-Device Handoff (PC <-> Mobile Gmail):
//      - Zero access/refresh tokens transferred across devices or URLs.
//      - Bound strictly to originating PC via private `device_nonce` in sessionStorage.
//      - Mobile proves email ownership via Supabase Auth, issues single-use 6-char
//        pairing code (5m expiry, hashed in Postgres), signs out mobile temp session.
//      - PC claims single-use pairing code + signs in directly via Supabase Auth.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";

export const MAX_OTP_REQUESTS = 5;
export const VERIFICATION_RESEND_COOLDOWN_SECONDS = 10 * 60; // 600s = 10 minutes after 5th request

const LOCAL_RATE_LIMIT_KEY = "jm_auth_rate_limits_v3";
const PC_HANDOFF_SESSION_KEY = "jm_pc_auth_handoff_v1";

export function computeProgressiveOtpExpiryMinutes(requestNumber: number): number {
  if (requestNumber <= 1) return 3;
  if (requestNumber === 2) return 5;
  return 8;
}

export interface AuthLimitStatus {
  cooldownRemainingSeconds: number;
  resendAvailableAt?: string | null;
  otpRequestCount: number;
  maxOtpRequests: number;
  otpRequestsRemaining: number;
  nextRequestNumber: number;
  nextExpiryMinutes: number;
  signinLockedSeconds: number;
  signinLockedUntil?: string | null;
  signinFailedAttempts: number;
  verifyLockedSeconds: number;
  verifyLockedUntil?: string | null;
  verifyFailedAttempts: number;
}

export interface AuthAttemptOutcome {
  success: boolean;
  locked: boolean;
  lockedRemainingSeconds: number;
  lockedUntil?: string | null;
  failedAttempts: number;
  lockoutLevel: number;
}

export interface PcHandoffSessionContext {
  handoffId: string;
  deviceNonce: string;
  email: string;
  flowType: string;
  createdAt: number;
  expiresAt: string;
}

/** Formats seconds cleanly as "29m 45s" or "45s". */
export function formatDurationCompact(totalSeconds: number): string {
  const safe = Math.max(0, Math.ceil(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins > 0) {
    return `${mins}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${secs}s`;
}

/** Local progressive lockout mirror (matches PostgreSQL compute_progressive_lockout_seconds). */
export function computeProgressiveLockoutSeconds(failedAttempts: number): number {
  if (failedAttempts >= 17) return 1800; // 30m
  if (failedAttempts >= 14) return 900; // 15m
  if (failedAttempts >= 11) return 600; // 10m
  if (failedAttempts >= 8) return 300; // 5m
  if (failedAttempts >= 5) return 60; // 1m
  return 0;
}

// ---------------- Local Fallback Mirror (for offline / localStorage mode) ----------------
interface LocalLimitEntry {
  resendAvailableAtMs?: number;
  otpRequestCount?: number;
  otpWindowStartedAtMs?: number;
  failedAttempts?: number;
  lockoutLevel?: number;
  lockedUntilMs?: number;
  lastFailedAtMs?: number;
}

function readLocalLimitMap(): Record<string, LocalLimitEntry> {
  try {
    const raw = localStorage.getItem(LOCAL_RATE_LIMIT_KEY);
    return raw ? (JSON.parse(raw) as Record<string, LocalLimitEntry>) : {};
  } catch {
    return {};
  }
}

function writeLocalLimitMap(map: Record<string, LocalLimitEntry>): void {
  try {
    localStorage.setItem(LOCAL_RATE_LIMIT_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function localKey(identifier: string, scope: string): string {
  return `${scope.toLowerCase()}:${identifier.trim().toLowerCase()}`;
}

function readLocalAuthLimitStatus(
  identifier: string,
  purpose: string
): AuthLimitStatus {
  const clean = identifier.trim().toLowerCase();
  if (!clean) {
    return {
      cooldownRemainingSeconds: 0,
      otpRequestCount: 0,
      maxOtpRequests: MAX_OTP_REQUESTS,
      otpRequestsRemaining: MAX_OTP_REQUESTS,
      nextRequestNumber: 1,
      nextExpiryMinutes: 3,
      signinLockedSeconds: 0,
      signinFailedAttempts: 0,
      verifyLockedSeconds: 0,
      verifyFailedAttempts: 0,
    };
  }
  const map = readLocalLimitMap();
  const now = Date.now();
  const resendEntry = map[localKey(clean, `resend:${purpose}`)];
  const signinEntry = map[localKey(clean, "signin")];
  const verifyEntry = map[localKey(clean, "verify_attempt")];

  const cooldownRem =
    resendEntry?.resendAvailableAtMs && resendEntry.resendAvailableAtMs > now
      ? Math.ceil((resendEntry.resendAvailableAtMs - now) / 1000)
      : 0;
  let effectiveCount = 0;
  if (cooldownRem > 0) {
    effectiveCount = MAX_OTP_REQUESTS;
  } else if (
    resendEntry?.resendAvailableAtMs &&
    resendEntry.resendAvailableAtMs <= now
  ) {
    effectiveCount = 0;
  } else if (
    resendEntry?.otpWindowStartedAtMs &&
    now - resendEntry.otpWindowStartedAtMs > 60 * 60 * 1000
  ) {
    effectiveCount = 0;
  } else {
    effectiveCount = Math.min(
      MAX_OTP_REQUESTS,
      Math.max(0, resendEntry?.otpRequestCount || 0)
    );
  }
  const nextReqNum =
    cooldownRem > 0
      ? MAX_OTP_REQUESTS
      : Math.min(MAX_OTP_REQUESTS, effectiveCount + 1);
  const signinLock =
    signinEntry?.lockedUntilMs && signinEntry.lockedUntilMs > now
      ? Math.ceil((signinEntry.lockedUntilMs - now) / 1000)
      : 0;
  const verifyLock =
    verifyEntry?.lockedUntilMs && verifyEntry.lockedUntilMs > now
      ? Math.ceil((verifyEntry.lockedUntilMs - now) / 1000)
      : 0;

  return {
    cooldownRemainingSeconds: cooldownRem,
    resendAvailableAt:
      cooldownRem > 0 && resendEntry?.resendAvailableAtMs
        ? new Date(resendEntry.resendAvailableAtMs).toISOString()
        : null,
    otpRequestCount: effectiveCount,
    maxOtpRequests: MAX_OTP_REQUESTS,
    otpRequestsRemaining: Math.max(0, MAX_OTP_REQUESTS - effectiveCount),
    nextRequestNumber: nextReqNum,
    nextExpiryMinutes: computeProgressiveOtpExpiryMinutes(nextReqNum),
    signinLockedSeconds: signinLock,
    signinLockedUntil:
      signinLock > 0 && signinEntry?.lockedUntilMs
        ? new Date(signinEntry.lockedUntilMs).toISOString()
        : null,
    signinFailedAttempts: signinEntry?.failedAttempts || 0,
    verifyLockedSeconds: verifyLock,
    verifyLockedUntil:
      verifyLock > 0 && verifyEntry?.lockedUntilMs
        ? new Date(verifyEntry.lockedUntilMs).toISOString()
        : null,
    verifyFailedAttempts: verifyEntry?.failedAttempts || 0,
  };
}

// ============================================================================
// SERVER-ENFORCED RATE LIMIT & PROGRESSIVE LOCKOUT API
// ============================================================================

export async function fetchAuthLimitStatus(
  identifier: string,
  purpose = "login_handoff"
): Promise<AuthLimitStatus> {
  const clean = identifier.trim().toLowerCase();
  const localStatus = readLocalAuthLimitStatus(clean, purpose);
  if (!clean || !isSupabaseConfigured() || !supabase) {
    return localStatus;
  }

  const { data, error } = await supabase.rpc("get_auth_limit_status", {
    p_identifier: clean,
    p_purpose: purpose,
  });

  if (error || !data || typeof data !== "object") {
    return localStatus;
  }

  const res = data as Record<string, unknown>;
  const serverCooldown = Math.max(0, Number(res.cooldownRemainingSeconds) || 0);
  const serverSigninLock = Math.max(0, Number(res.signinLockedSeconds) || 0);
  const serverVerifyLock = Math.max(0, Number(res.verifyLockedSeconds) || 0);
  const maxReqs = Number(res.maxOtpRequests) || MAX_OTP_REQUESTS;
  const serverCount = Math.min(
    maxReqs,
    Math.max(0, Number(res.otpRequestCount) || 0)
  );
  const nextReqNum =
    Number(res.nextRequestNumber) ||
    (serverCooldown > 0 ? maxReqs : Math.min(maxReqs, serverCount + 1));
  const nextExpMin =
    Number(res.nextExpiryMinutes) ||
    computeProgressiveOtpExpiryMinutes(nextReqNum);

  return {
    cooldownRemainingSeconds: serverCooldown,
    resendAvailableAt: (res.resendAvailableAt as string | null) || null,
    otpRequestCount: serverCount,
    maxOtpRequests: maxReqs,
    otpRequestsRemaining: Math.max(0, maxReqs - serverCount),
    nextRequestNumber: nextReqNum,
    nextExpiryMinutes: nextExpMin,
    signinLockedSeconds: Math.max(
      serverSigninLock,
      localStatus.signinLockedSeconds
    ),
    signinLockedUntil:
      (res.signinLockedUntil as string | null) || localStatus.signinLockedUntil,
    signinFailedAttempts: Number(res.signinFailedAttempts) || 0,
    verifyLockedSeconds: Math.max(
      serverVerifyLock,
      localStatus.verifyLockedSeconds
    ),
    verifyLockedUntil:
      (res.verifyLockedUntil as string | null) || localStatus.verifyLockedUntil,
    verifyFailedAttempts: Number(res.verifyFailedAttempts) || 0,
  };
}

/**
 * Records a SUCCESSFUL verification send:
 *   - Tracks up to 5 requests in PostgreSQL (`auth_rate_limits`)
 *   - Enforces a 10-minute (600s) cooldown once the 5th request completes
 *   - Computes progressive expiration (1st=3m, 2nd=5m, 3rd+=8m)
 */
export async function recordVerificationSent(
  identifier: string,
  purpose = "login_otp"
): Promise<{
  cooldownSeconds: number;
  resendAvailableAt: string | null;
  requestNumber: number;
  maxRequests: number;
  requestsRemaining: number;
  expiryMinutes: number;
}> {
  const clean = identifier.trim().toLowerCase();
  const now = Date.now();
  const map = readLocalLimitMap();
  const key = localKey(clean, `resend:${purpose}`);
  const prev = map[key];

  let nextCount = 1;
  let winStart = now;
  if (prev) {
    if (prev.resendAvailableAtMs && prev.resendAvailableAtMs <= now) {
      nextCount = 1;
      winStart = now;
    } else if (
      !prev.otpWindowStartedAtMs ||
      now - prev.otpWindowStartedAtMs > 60 * 60 * 1000
    ) {
      nextCount = 1;
      winStart = now;
    } else {
      nextCount = Math.min(MAX_OTP_REQUESTS, (prev.otpRequestCount || 0) + 1);
      winStart = prev.otpWindowStartedAtMs;
    }
  }
  const hitLimit = nextCount >= MAX_OTP_REQUESTS;
  const availMs = hitLimit
    ? now + VERIFICATION_RESEND_COOLDOWN_SECONDS * 1000
    : undefined;
  const availIso = availMs ? new Date(availMs).toISOString() : null;

  map[key] = {
    otpRequestCount: nextCount,
    otpWindowStartedAtMs: winStart,
    resendAvailableAtMs: availMs,
  };
  writeLocalLimitMap(map);

  if (isSupabaseConfigured() && supabase && clean) {
    const { data } = await supabase.rpc("record_verification_send_success", {
      p_identifier: clean,
      p_purpose: purpose,
    });
    if (data && typeof data === "object") {
      const res = data as Record<string, unknown>;
      const reqNum = Number(res.requestNumber) || nextCount;
      return {
        cooldownSeconds: Math.max(0, Number(res.cooldownSeconds ?? 0)),
        resendAvailableAt: (res.resendAvailableAt as string | null) || null,
        requestNumber: reqNum,
        maxRequests: Number(res.maxRequests) || MAX_OTP_REQUESTS,
        requestsRemaining: Math.max(
          0,
          Number(res.requestsRemaining ?? MAX_OTP_REQUESTS - reqNum)
        ),
        expiryMinutes:
          Number(res.expiryMinutes) ||
          computeProgressiveOtpExpiryMinutes(reqNum),
      };
    }
  }

  return {
    cooldownSeconds: hitLimit ? VERIFICATION_RESEND_COOLDOWN_SECONDS : 0,
    resendAvailableAt: availIso,
    requestNumber: nextCount,
    maxRequests: MAX_OTP_REQUESTS,
    requestsRemaining: Math.max(0, MAX_OTP_REQUESTS - nextCount),
    expiryMinutes: computeProgressiveOtpExpiryMinutes(nextCount),
  };
}

/**
 * Records sign-in or verification attempt outcome in PostgreSQL (and mirrors locally):
 * - Failure: increments attempts and enforces progressive 1m -> 5m -> 10m -> 15m -> 30m lockout
 * - Success: resets failed attempts & clears lockout cleanly
 */
export async function recordAuthAttemptOutcome(
  identifier: string,
  scope: "signin" | "verify_attempt",
  succeeded: boolean
): Promise<AuthAttemptOutcome> {
  const clean = identifier.trim().toLowerCase();
  const now = Date.now();
  const map = readLocalLimitMap();
  const k = localKey(clean, scope);
  const prev = map[k] || {};

  // Local mirror update
  if (succeeded) {
    delete map[k];
    writeLocalLimitMap(map);
  } else {
    const stale =
      prev.lastFailedAtMs && now - prev.lastFailedAtMs > 2 * 60 * 60 * 1000;
    const nextFails = stale ? 1 : (prev.failedAttempts || 0) + 1;
    const lockSec = computeProgressiveLockoutSeconds(nextFails);
    const lockLevel =
      lockSec >= 1800
        ? 5
        : lockSec >= 900
        ? 4
        : lockSec >= 600
        ? 3
        : lockSec >= 300
        ? 2
        : lockSec >= 60
        ? 1
        : 0;
    map[k] = {
      failedAttempts: nextFails,
      lockoutLevel: lockLevel,
      lockedUntilMs: lockSec > 0 ? now + lockSec * 1000 : undefined,
      lastFailedAtMs: now,
    };
    writeLocalLimitMap(map);
  }

  if (isSupabaseConfigured() && supabase && clean) {
    const { data, error } = await supabase.rpc("record_auth_attempt_outcome", {
      p_identifier: clean,
      p_scope: scope,
      p_succeeded: succeeded,
    });
    if (!error && data && typeof data === "object") {
      const res = data as Record<string, unknown>;
      const lockedSec = Math.max(0, Number(res.lockedRemainingSeconds) || 0);
      if (lockedSec > 0 && res.lockedUntil) {
        const freshMap = readLocalLimitMap();
        freshMap[k] = {
          failedAttempts: Number(res.failedAttempts) || 0,
          lockoutLevel: Number(res.lockoutLevel) || 0,
          lockedUntilMs: new Date(String(res.lockedUntil)).getTime(),
          lastFailedAtMs: now,
        };
        writeLocalLimitMap(freshMap);
      }
      return {
        success: Boolean(res.success !== false),
        locked: Boolean(res.locked),
        lockedRemainingSeconds: lockedSec,
        lockedUntil: (res.lockedUntil as string | null) || null,
        failedAttempts: Number(res.failedAttempts) || 0,
        lockoutLevel: Number(res.lockoutLevel) || 0,
      };
    }
  }

  const latest = readLocalLimitMap()[k];
  const rem =
    latest?.lockedUntilMs && latest.lockedUntilMs > now
      ? Math.ceil((latest.lockedUntilMs - now) / 1000)
      : 0;
  return {
    success: true,
    locked: rem > 0,
    lockedRemainingSeconds: rem,
    lockedUntil: latest?.lockedUntilMs
      ? new Date(latest.lockedUntilMs).toISOString()
      : null,
    failedAttempts: latest?.failedAttempts || 0,
    lockoutLevel: latest?.lockoutLevel || 0,
  };
}

// ============================================================================
// SECURE CROSS-DEVICE AUTHENTICATION HANDOFF (PC <-> MOBILE GMAIL)
// ============================================================================

export function generateCryptoDeviceNonce(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function savePcHandoffContext(ctx: PcHandoffSessionContext): void {
  try {
    sessionStorage.setItem(PC_HANDOFF_SESSION_KEY, JSON.stringify(ctx));
  } catch {
    // ignore
  }
}

export function loadPcHandoffContext(): PcHandoffSessionContext | null {
  try {
    const raw = sessionStorage.getItem(PC_HANDOFF_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PcHandoffSessionContext;
    if (!parsed?.handoffId || !parsed?.deviceNonce || !parsed?.email) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearPcHandoffContext(): void {
  try {
    sessionStorage.removeItem(PC_HANDOFF_SESSION_KEY);
  } catch {
    // ignore
  }
}

export async function createCrossDeviceHandoff(
  email: string,
  flowType = "login_handoff"
): Promise<{
  success: boolean;
  context?: PcHandoffSessionContext;
  reason?: "cooldown" | "lockout" | "error";
  cooldownRemainingSeconds?: number;
  lockedRemainingSeconds?: number;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      reason: "error",
      error: "Supabase authentication is not configured.",
    };
  }
  const cleanEmail = email.trim().toLowerCase();
  const deviceNonce = generateCryptoDeviceNonce();

  const { data, error } = await supabase.rpc("create_auth_handoff_request", {
    p_email: cleanEmail,
    p_device_nonce: deviceNonce,
    p_flow_type: flowType,
  });

  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      reason: "error",
      error: error?.message || "Unable to create authentication request.",
    };
  }

  const res = data as Record<string, unknown>;
  if (!res.success || !res.handoffId) {
    return {
      success: false,
      reason: (res.reason as "cooldown" | "lockout" | undefined) || "error",
      cooldownRemainingSeconds: Number(res.cooldownRemainingSeconds) || 0,
      lockedRemainingSeconds: Number(res.lockedRemainingSeconds) || 0,
      error: String(res.error || "Unable to start verification request."),
    };
  }

  const context: PcHandoffSessionContext = {
    handoffId: String(res.handoffId),
    deviceNonce,
    email: cleanEmail,
    flowType,
    createdAt: Date.now(),
    expiresAt: String(res.expiresAt || ""),
  };
  savePcHandoffContext(context);
  return { success: true, context };
}

export async function cancelCrossDeviceHandoff(
  handoffId: string,
  deviceNonce?: string | null
): Promise<void> {
  if (!isSupabaseConfigured() || !supabase || !handoffId) return;
  await supabase.rpc("cancel_auth_handoff_request", {
    p_handoff_id: handoffId,
    p_device_nonce: deviceNonce || null,
  });
}

export async function pollCrossDeviceHandoffStatus(
  handoffId: string,
  deviceNonce: string
): Promise<{
  success: boolean;
  status: "pending" | "mobile_verified" | "completed" | "cancelled" | "expired" | "invalid";
  pairingExpiresAt?: string | null;
}> {
  if (!isSupabaseConfigured() || !supabase || !handoffId || !deviceNonce) {
    return { success: false, status: "invalid" };
  }
  const { data, error } = await supabase.rpc("poll_auth_handoff_status", {
    p_handoff_id: handoffId,
    p_device_nonce: deviceNonce,
  });
  if (error || !data || typeof data !== "object") {
    return { success: false, status: "invalid" };
  }
  const res = data as Record<string, unknown>;
  return {
    success: Boolean(res.success),
    status: (res.status as
      | "pending"
      | "mobile_verified"
      | "completed"
      | "cancelled"
      | "expired"
      | "invalid") || "invalid",
    pairingExpiresAt: (res.pairingExpiresAt as string | null) || null,
  };
}

export async function approveCrossDeviceHandoffFromMobile(
  handoffId: string
): Promise<{
  success: boolean;
  pairingCode?: string;
  pairingExpiresAt?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase authentication is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "approve_auth_handoff_from_device",
    { p_handoff_id: handoffId }
  );
  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to approve sign-in request.",
    };
  }
  const res = data as Record<string, unknown>;
  return res.success && res.pairingCode
    ? {
        success: true,
        pairingCode: String(res.pairingCode),
        pairingExpiresAt: String(res.pairingExpiresAt || ""),
      }
    : {
        success: false,
        error: String(res.error || "Unable to approve sign-in request."),
      };
}

export async function claimCrossDeviceHandoffOnOrigin(params: {
  handoffId: string;
  deviceNonce: string;
  pairingCode: string;
  email: string;
}): Promise<{
  success: boolean;
  locked?: boolean;
  lockedRemainingSeconds?: number;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase authentication is not configured." };
  }
  const { data, error } = await supabase.rpc("claim_auth_handoff_on_origin", {
    p_handoff_id: params.handoffId,
    p_device_nonce: params.deviceNonce,
    p_pairing_code: params.pairingCode,
    p_email: params.email.trim().toLowerCase(),
  });
  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to verify pairing code.",
    };
  }
  const res = data as Record<string, unknown>;
  return res.success
    ? { success: true }
    : {
        success: false,
        locked: Boolean(res.locked),
        lockedRemainingSeconds: Number(res.lockedRemainingSeconds) || 0,
        error: String(res.error || "Invalid or expired pairing code."),
      };
}

export async function completeSameDeviceHandoff(
  handoffId: string,
  deviceNonce: string
): Promise<boolean> {
  if (!isSupabaseConfigured() || !supabase || !handoffId || !deviceNonce) {
    return false;
  }
  const { data, error } = await supabase.rpc("complete_same_device_handoff", {
    p_handoff_id: handoffId,
    p_device_nonce: deviceNonce,
  });
  if (error || !data || typeof data !== "object") return false;
  return Boolean((data as Record<string, unknown>).success);
}
