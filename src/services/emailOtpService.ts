// ============================================================================
// JM MAKER SPORTSWEAR — SMTP 6-DIGIT EMAIL OTP CLIENT SERVICE
// Calls the hardened `auth-otp` Supabase Edge Function (Gmail SMTP over TLS)
// and completes genuine Supabase Auth sessions via `supabase.auth.verifyOtp`.
//
// Security guarantees:
//   - Zero SMTP credentials in frontend code.
//   - Zero client-side OTP generation or client-only authentication bypass.
//   - Genuine Supabase Auth JWT session established on originating PC browser.
//   - Cross-device safe: read the 6-digit code in mobile Gmail, enter on PC;
//     mobile device never authenticates and zero tokens cross devices.
// ============================================================================

import {
  getSupabasePublicConfig,
  isSupabaseConfigured,
  supabase,
} from "../lib/supabaseClient";
import type { OwnerSession } from "../types/auth.types";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const OTP_PATTERN = /^\d{6}$/;

export interface SendEmailOtpResult {
  success: boolean;
  maskedEmail?: string;
  expiresAt?: string;
  expiresInSeconds?: number;
  expiryMinutes?: number;
  requestNumber?: number;
  maxRequests?: number;
  requestsRemaining?: number;
  maxRequestsReached?: boolean;
  cooldownRemainingSeconds?: number;
  resendAvailableAt?: string | null;
  locked?: boolean;
  lockedRemainingSeconds?: number;
  reason?: string;
  notice?: string;
  error?: string;
}

export interface VerifyEmailOtpResult {
  success: boolean;
  session?: OwnerSession;
  email?: string;
  locked?: boolean;
  lockedRemainingSeconds?: number;
  expired?: boolean;
  attemptsRemaining?: number;
  error?: string;
}

export interface MethodEmailOtpResult {
  success: boolean;
  methodId?: string;
  contactValue?: string;
  expiresAt?: string;
  cooldownSeconds?: number;
  cooldownRemainingSeconds?: number;
  reason?: string;
  notice?: string;
  error?: string;
}

async function invokeAuthOtpFunction(
  body: Record<string, unknown>,
  accessToken?: string
): Promise<{ status: number; data: Record<string, unknown> }> {
  if (!isSupabaseConfigured()) {
    return {
      status: 503,
      data: {
        success: false,
        error:
          "Supabase backend is not configured. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY first.",
      },
    };
  }

  const { url, anonKey } = getSupabasePublicConfig();
  const endpoint = `${url}/functions/v1/auth-otp`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: anonKey,
        Authorization: `Bearer ${accessToken || anonKey}`,
      },
      body: JSON.stringify(body),
    });

    const parsed = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return { status: res.status, data: parsed };
  } catch {
    return {
      status: 0,
      data: {
        success: false,
        reason: "network_error",
        error:
          "Could not reach the authentication server. No email was sent — please check your internet connection and try again.",
      },
    };
  }
}

function mapVerifyOtpSupabaseError(rawMessage: string): string {
  const msg = String(rawMessage || "");
  if (/otp_disabled|email\s+logins?\s+are\s+disabled/i.test(msg)) {
    return "Email OTP session exchange is disabled in Supabase Auth settings. Enable Email OTP in Supabase Dashboard → Authentication → Providers → Email.";
  }
  if (/expired/i.test(msg)) {
    return "Your verification session token expired. Please request a fresh 6-digit code.";
  }
  return msg || "Unable to establish an authenticated Supabase session.";
}

/** Sends a 6-digit login verification code to the owner's Gmail via backend SMTP. */
export async function sendLoginEmailOtp(
  email: string
): Promise<SendEmailOtpResult> {
  const clean = email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(clean)) {
    return {
      success: false,
      error: "Please enter a valid registered Gmail address (e.g., owner@gmail.com).",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "send_login_otp",
    email: clean,
  });

  if (!data.success) {
    return {
      success: false,
      reason: String(data.reason || ""),
      maxRequestsReached: Boolean(data.maxRequestsReached),
      maxRequests: Number(data.maxRequests) || 5,
      requestsRemaining:
        typeof data.requestsRemaining === "number"
          ? Number(data.requestsRemaining)
          : undefined,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      cooldownRemainingSeconds: Math.max(
        0,
        Number(data.cooldownRemainingSeconds ?? 0)
      ),
      resendAvailableAt: (data.resendAvailableAt as string | null) || null,
      error: String(
        data.error || "Unable to send six-digit verification code via SMTP."
      ),
    };
  }

  return {
    success: true,
    maskedEmail: String(data.maskedEmail || ""),
    expiresAt: String(data.expiresAt || ""),
    expiresInSeconds: Number(data.expiresInSeconds) || 180,
    expiryMinutes: Number(data.expiryMinutes) || 3,
    requestNumber: Number(data.requestNumber) || 1,
    maxRequests: Number(data.maxRequests) || 5,
    requestsRemaining:
      typeof data.requestsRemaining === "number"
        ? Number(data.requestsRemaining)
        : 4,
    cooldownRemainingSeconds: Math.max(
      0,
      Number(data.cooldownRemainingSeconds ?? 0)
    ),
    resendAvailableAt: (data.resendAvailableAt as string | null) || null,
    notice: String(
      data.notice ||
        "Six-digit verification code sent to your Gmail."
    ),
  };
}

/**
 * Validates the 6-digit login OTP server-side (Step 1 gatekeeper only).
 * Does NOT establish a Supabase Auth session — unlocks Step 2 (Password Sign In).
 */
export async function verifyLoginEmailOtp(
  email: string,
  code: string
): Promise<VerifyEmailOtpResult> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.replace(/\D/g, "");

  if (!EMAIL_PATTERN.test(cleanEmail)) {
    return { success: false, error: "Please enter a valid Gmail address." };
  }
  if (!OTP_PATTERN.test(cleanCode)) {
    return {
      success: false,
      error: "Please enter all 6 numeric digits of your verification code.",
    };
  }
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase authentication is not configured.",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "verify_login_otp",
    email: cleanEmail,
    code: cleanCode,
  });

  if (!data.success) {
    return {
      success: false,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      expired: Boolean(data.expired),
      attemptsRemaining:
        typeof data.attemptsRemaining === "number"
          ? data.attemptsRemaining
          : undefined,
      error: String(data.error || "Invalid or expired 6-digit verification code."),
    };
  }

  return {
    success: true,
    email: String(data.email || cleanEmail),
  };
}

/** Sends a 6-digit password reset OTP to the owner's registered Gmail via SMTP. */
export async function sendRecoveryEmailOtp(
  email: string
): Promise<SendEmailOtpResult> {
  const clean = email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(clean)) {
    return {
      success: false,
      error: "Please enter a valid registered Gmail address.",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "send_recovery_otp",
    email: clean,
  });

  if (!data.success) {
    return {
      success: false,
      reason: String(data.reason || ""),
      maxRequestsReached: Boolean(data.maxRequestsReached),
      maxRequests: Number(data.maxRequests) || 5,
      requestsRemaining:
        typeof data.requestsRemaining === "number"
          ? Number(data.requestsRemaining)
          : undefined,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      cooldownRemainingSeconds: Math.max(
        0,
        Number(data.cooldownRemainingSeconds ?? 0)
      ),
      resendAvailableAt: (data.resendAvailableAt as string | null) || null,
      error: String(
        data.error || "Unable to send password reset verification code."
      ),
    };
  }

  return {
    success: true,
    maskedEmail: String(data.maskedEmail || ""),
    expiresAt: String(data.expiresAt || ""),
    expiresInSeconds: Number(data.expiresInSeconds) || 180,
    expiryMinutes: Number(data.expiryMinutes) || 3,
    requestNumber: Number(data.requestNumber) || 1,
    maxRequests: Number(data.maxRequests) || 5,
    requestsRemaining:
      typeof data.requestsRemaining === "number"
        ? Number(data.requestsRemaining)
        : 4,
    cooldownRemainingSeconds: Math.max(
      0,
      Number(data.cooldownRemainingSeconds ?? 0)
    ),
    resendAvailableAt: (data.resendAvailableAt as string | null) || null,
    notice: String(
      data.notice ||
        "Six-digit password reset code sent to your Gmail."
    ),
  };
}

/** Verifies a 6-digit recovery OTP and establishes a Supabase recovery session for password update. */
export async function verifyRecoveryEmailOtp(
  email: string,
  code: string
): Promise<VerifyEmailOtpResult> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.replace(/\D/g, "");

  if (!EMAIL_PATTERN.test(cleanEmail)) {
    return { success: false, error: "Please enter a valid Gmail address." };
  }
  if (!OTP_PATTERN.test(cleanCode)) {
    return {
      success: false,
      error: "Please enter all 6 numeric digits of your reset code.",
    };
  }
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase authentication is not configured.",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "verify_recovery_otp",
    email: cleanEmail,
    code: cleanCode,
  });

  if (!data.success || !data.tokenHash) {
    return {
      success: false,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      expired: Boolean(data.expired),
      attemptsRemaining:
        typeof data.attemptsRemaining === "number"
          ? data.attemptsRemaining
          : undefined,
      error: String(data.error || "Invalid or expired reset verification code."),
    };
  }

  const { data: verifyData, error: verifyErr } = await supabase.auth.verifyOtp({
    token_hash: String(data.tokenHash),
    type: "recovery",
  });

  if (verifyErr || !verifyData.session) {
    return {
      success: false,
      error: mapVerifyOtpSupabaseError(verifyErr?.message || ""),
    };
  }

  return { success: true, email: cleanEmail };
}

/**
 * Authenticated owner-only: sends a 6-digit OTP via Gmail SMTP to confirm
 * ownership of a newly added secondary verification email (max 3 emails).
 */
export async function sendVerificationMethodEmailOtp(
  methodId: string
): Promise<MethodEmailOtpResult> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase authentication is not configured.",
    };
  }

  const { data: sessData } = await supabase.auth.getSession();
  const accessToken = sessData.session?.access_token;
  if (!accessToken) {
    return {
      success: false,
      error: "Active owner session required to send email verification codes.",
    };
  }

  const { data } = await invokeAuthOtpFunction(
    { action: "send_method_otp", methodId },
    accessToken
  );

  if (!data.success) {
    return {
      success: false,
      reason: String(data.reason || ""),
      cooldownRemainingSeconds: Number(data.cooldownRemainingSeconds) || 0,
      error: String(
        data.error || "Unable to send six-digit verification code via SMTP."
      ),
    };
  }

  return {
    success: true,
    methodId: String(data.methodId || methodId),
    contactValue: String(data.contactValue || ""),
    expiresAt: String(data.expiresAt || ""),
    cooldownSeconds: Math.max(0, Number(data.cooldownSeconds ?? 0)),
    notice: String(
      data.notice ||
        "Six-digit verification code sent via Gmail SMTP."
    ),
  };
}

export interface RegisterCustomerEdgePayload {
  email: string;
  password: string;
  fullName: string;
  age: number;
  completeAddress: string;
  mobileNumber: string;
}

export interface RegisterCustomerEdgeResult extends SendEmailOtpResult {
  otpAlreadySent?: boolean;
  userId?: string;
  staffCode?: string;
}

/**
 * Registers a Staff account via the hardened `auth-otp` Edge Function using
 * `admin.createUser` (email_confirm: false) so Supabase GoTrue NEVER sends a
 * Magic Link / Confirmation Link email — ONLY the one-time 6-digit Gmail SMTP
 * verification code is sent (password-only login on all future sign-ins).
 */
export async function registerStaffViaEdgeOtp(
  payload: RegisterCustomerEdgePayload
): Promise<RegisterCustomerEdgeResult> {
  const cleanEmail = payload.email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(cleanEmail)) {
    return {
      success: false,
      error: "Please enter a valid Gmail address.",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "register_staff",
    email: cleanEmail,
    password: payload.password,
    fullName: payload.fullName.trim(),
    age: payload.age,
    completeAddress: payload.completeAddress.trim(),
    mobileNumber: payload.mobileNumber.trim(),
  });

  if (!data.success) {
    return {
      success: false,
      reason: String(data.reason || ""),
      maxRequestsReached: Boolean(data.maxRequestsReached),
      maxRequests: Number(data.maxRequests) || 5,
      requestsRemaining:
        typeof data.requestsRemaining === "number"
          ? Number(data.requestsRemaining)
          : undefined,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      cooldownRemainingSeconds: Math.max(
        0,
        Number(data.cooldownRemainingSeconds ?? 0)
      ),
      error: String(
        data.error || "Unable to create staff account right now."
      ),
    };
  }

  return {
    success: true,
    otpAlreadySent: Boolean(data.otpAlreadySent ?? true),
    userId: data.userId ? String(data.userId) : undefined,
    staffCode: data.staffCode ? String(data.staffCode) : undefined,
    maskedEmail: String(data.maskedEmail || ""),
    expiresAt: String(data.expiresAt || ""),
    expiresInSeconds: Number(data.expiresInSeconds) || 180,
    expiryMinutes: Number(data.expiryMinutes) || 3,
    requestNumber: Number(data.requestNumber) || 1,
    maxRequests: Number(data.maxRequests) || 5,
    requestsRemaining:
      typeof data.requestsRemaining === "number"
        ? Number(data.requestsRemaining)
        : 4,
    cooldownRemainingSeconds: Math.max(
      0,
      Number(data.cooldownRemainingSeconds ?? 0)
    ),
    resendAvailableAt: (data.resendAvailableAt as string | null) || null,
    notice: String(
      data.notice ||
        "Staff account created! Enter the one-time 6-digit verification code sent to your Gmail."
    ),
  };
}

/**
 * Registers a Customer account via the hardened `auth-otp` Edge Function using
 * `admin.createUser` so Supabase GoTrue NEVER sends a Magic Link / Confirmation
 * Link email — ONLY the one-time 6-digit Gmail SMTP verification code is sent.
 */
export async function registerCustomerViaEdgeOtp(
  payload: RegisterCustomerEdgePayload
): Promise<RegisterCustomerEdgeResult> {
  const cleanEmail = payload.email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(cleanEmail)) {
    return {
      success: false,
      error: "Please enter a valid Gmail address.",
    };
  }

  const { data } = await invokeAuthOtpFunction({
    action: "register_customer",
    email: cleanEmail,
    password: payload.password,
    fullName: payload.fullName.trim(),
    age: payload.age,
    completeAddress: payload.completeAddress.trim(),
    mobileNumber: payload.mobileNumber.trim(),
  });

  if (!data.success) {
    return {
      success: false,
      reason: String(data.reason || ""),
      maxRequestsReached: Boolean(data.maxRequestsReached),
      maxRequests: Number(data.maxRequests) || 5,
      requestsRemaining:
        typeof data.requestsRemaining === "number"
          ? Number(data.requestsRemaining)
          : undefined,
      locked: Boolean(data.locked),
      lockedRemainingSeconds: Number(data.lockedRemainingSeconds) || 0,
      cooldownRemainingSeconds: Math.max(
        0,
        Number(data.cooldownRemainingSeconds ?? 0)
      ),
      error: String(
        data.error || "Unable to create customer account right now."
      ),
    };
  }

  return {
    success: true,
    otpAlreadySent: Boolean(data.otpAlreadySent ?? true),
    userId: data.userId ? String(data.userId) : undefined,
    maskedEmail: String(data.maskedEmail || ""),
    expiresAt: String(data.expiresAt || ""),
    expiresInSeconds: Number(data.expiresInSeconds) || 180,
    expiryMinutes: Number(data.expiryMinutes) || 3,
    requestNumber: Number(data.requestNumber) || 1,
    maxRequests: Number(data.maxRequests) || 5,
    requestsRemaining:
      typeof data.requestsRemaining === "number"
        ? Number(data.requestsRemaining)
        : 4,
    cooldownRemainingSeconds: Math.max(
      0,
      Number(data.cooldownRemainingSeconds ?? 0)
    ),
    resendAvailableAt: (data.resendAvailableAt as string | null) || null,
    notice: String(
      data.notice ||
        "Customer account created! Enter the one-time 6-digit verification code sent to your Gmail."
    ),
  };
}

export interface ProvisionStaffAccountPayload {
  staffMemberId: string;
  email: string;
  password?: string;
  fullName: string;
  accountStatus: "Active" | "Inactive";
  permissions: {
    canManagePOS: boolean;
    canManageOrders: boolean;
    canManageInventory: boolean;
    canVerifyPayments: boolean;
    canApplyDiscounts: boolean;
    canViewReports: boolean;
  };
}

export interface ProvisionStaffAccountResult {
  success: boolean;
  authUserId?: string;
  email?: string;
  accountStatus?: string;
  message?: string;
  error?: string;
}

/**
 * Owner-only: provisions or updates a Staff Member's dedicated Supabase Auth
 * login credentials, active/inactive status, and RBAC permission flags.
 */
export async function provisionStaffAccountViaEdge(
  payload: ProvisionStaffAccountPayload
): Promise<ProvisionStaffAccountResult> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase authentication is not configured.",
    };
  }

  const { data: sessData } = await supabase.auth.getSession();
  const accessToken = sessData.session?.access_token;
  if (!accessToken) {
    return {
      success: false,
      error: "An active Owner session is required to provision Staff login accounts.",
    };
  }

  const { data } = await invokeAuthOtpFunction(
    {
      action: "provision_staff_account",
      staffMemberId: payload.staffMemberId,
      email: payload.email.trim().toLowerCase(),
      password: payload.password || "",
      fullName: payload.fullName.trim(),
      accountStatus: payload.accountStatus,
      permissions: payload.permissions,
    },
    accessToken
  );

  if (!data.success) {
    return {
      success: false,
      error: String(data.error || "Unable to provision Staff login account."),
    };
  }

  return {
    success: true,
    authUserId: data.authUserId ? String(data.authUserId) : undefined,
    email: data.email ? String(data.email) : payload.email.trim().toLowerCase(),
    accountStatus: data.accountStatus ? String(data.accountStatus) : payload.accountStatus,
    message: data.message ? String(data.message) : "Staff account credentials saved.",
  };
}
