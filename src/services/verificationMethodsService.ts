// ============================================================================
// JM MAKER SPORTSWEAR — OWNER VERIFICATION METHODS SERVICE
// Manages owner Email (max 3) and Philippine Phone (max 3) verification
// methods with strict validation, duplicate prevention, last-verified
// recovery guard, OTP expiry (10 min), 30s resend cooldown, 5-attempt
// lockout, and dual-mode Supabase PostgreSQL + localStorage persistence.
// ============================================================================

import { isSupabaseConfigured } from "../lib/supabaseClient";
import type { OwnerVerificationMethod } from "../types/system.types";
import { validatePhMobileNumber } from "../utils/phoneValidation";
import { sendVerificationMethodEmailOtp } from "./emailOtpService";
import type { ServiceResult } from "./paymentProofService";
import { isUuid } from "./supabaseMappers";
import {
  addOwnerVerificationMethodInSupabase,
  confirmVerificationMethodChallengeInSupabase,
  fetchOwnerVerificationMethodsFromSupabase,
  initiateVerificationMethodChallengeInSupabase,
  markOwnerAuthEmailVerifiedInSupabase,
  removeOwnerVerificationMethodInSupabase,
  updateOwnerVerificationMethodInSupabase,
} from "./supabaseRepository";

export const MAX_VERIFICATION_EMAILS = 3;
export const MAX_VERIFICATION_PHONES = 3;
export const VERIFICATION_OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
export const VERIFICATION_RESEND_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
export const VERIFICATION_MAX_ATTEMPTS = 5;
export const VERIFICATION_MAX_REQUESTS_PER_WINDOW = 5;
export const VERIFICATION_RATE_WINDOW_MS = 2 * 60 * 60 * 1000;

interface LocalChallengeRecord {
  code: string;
  expiresAtMs: number;
  sentAtMs: number;
  attempts: number;
  windowStartMs: number;
  windowCount: number;
}

interface LocalVerificationStore {
  methods: OwnerVerificationMethod[];
  challenges: Record<string, LocalChallengeRecord>;
}

const LOCAL_STORAGE_PREFIX = "jm_owner_verif_methods_v1_";
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function getLocalStorageKey(ownerKey: string): string {
  return `${LOCAL_STORAGE_PREFIX}${ownerKey.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;
}

export function validateVerificationEmail(raw: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) {
    return { valid: false, normalized: "", error: "Please enter an email address." };
  }
  if (cleaned.length > 254 || !EMAIL_REGEX.test(cleaned)) {
    return {
      valid: false,
      normalized: cleaned,
      error: "Please enter a valid email address (e.g., owner@gmail.com).",
    };
  }
  return { valid: true, normalized: cleaned };
}

export function validateVerificationContact(
  methodType: "email" | "phone",
  raw: string
): { valid: boolean; normalized: string; error?: string } {
  if (methodType === "email") {
    return validateVerificationEmail(raw);
  }
  const phone = validatePhMobileNumber(raw, true);
  return {
    valid: phone.valid,
    normalized: phone.normalized,
    error: phone.error,
  };
}

function loadLocalStore(
  ownerKey: string,
  primaryEmail?: string
): LocalVerificationStore {
  let store: LocalVerificationStore = { methods: [], challenges: {} };
  try {
    const raw = localStorage.getItem(getLocalStorageKey(ownerKey));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalVerificationStore>;
      store = {
        methods: Array.isArray(parsed.methods) ? parsed.methods : [],
        challenges:
          parsed.challenges && typeof parsed.challenges === "object"
            ? parsed.challenges
            : {},
      };
    }
  } catch {
    // ignore storage errors
  }

  // Ensure primary owner email exists and starts verified as baseline recovery channel
  const cleanPrimary = (primaryEmail || "").trim().toLowerCase();
  if (cleanPrimary && EMAIL_REGEX.test(cleanPrimary)) {
    const hasPrimary = store.methods.some(
      (m) => m.methodType === "email" && m.normalizedValue === cleanPrimary
    );
    if (!hasPrimary) {
      const nowIso = new Date().toISOString();
      store.methods.unshift({
        id: `VM-LOCAL-PRIMARY-${Date.now()}`,
        methodType: "email",
        contactValue: cleanPrimary,
        normalizedValue: cleanPrimary,
        label: "Primary Owner Gmail",
        isPrimary: true,
        isVerified: true,
        verifiedAt: nowIso,
        createdAt: nowIso,
      });
      saveLocalStore(ownerKey, store);
    }
  }

  return store;
}

function saveLocalStore(ownerKey: string, store: LocalVerificationStore): void {
  try {
    localStorage.setItem(getLocalStorageKey(ownerKey), JSON.stringify(store));
  } catch {
    // ignore
  }
}

export function getVerificationMethodCounts(
  methods: OwnerVerificationMethod[]
): {
  emailCount: number;
  phoneCount: number;
  verifiedCount: number;
  canAddEmail: boolean;
  canAddPhone: boolean;
} {
  const emailCount = methods.filter((m) => m.methodType === "email").length;
  const phoneCount = methods.filter((m) => m.methodType === "phone").length;
  const verifiedCount = methods.filter((m) => m.isVerified).length;
  return {
    emailCount,
    phoneCount,
    verifiedCount,
    canAddEmail: emailCount < MAX_VERIFICATION_EMAILS,
    canAddPhone: phoneCount < MAX_VERIFICATION_PHONES,
  };
}

export async function listOwnerVerificationMethods(params: {
  ownerId?: string;
  primaryEmail?: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";

  if (isSupabaseConfigured() && isUuid(params.ownerId)) {
    const remote = await fetchOwnerVerificationMethodsFromSupabase(params.ownerId!);
    if (remote.success && remote.data) {
      return remote;
    }
  }

  const local = loadLocalStore(ownerKey, params.primaryEmail);
  return { success: true, data: local.methods };
}

export async function addOwnerVerificationMethod(params: {
  ownerId?: string;
  primaryEmail?: string;
  methodType: "email" | "phone";
  contactValue: string;
  label?: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  const check = validateVerificationContact(params.methodType, params.contactValue);
  if (!check.valid) {
    return { success: false, error: check.error || "Invalid contact format." };
  }

  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";

  if (isSupabaseConfigured() && isUuid(params.ownerId)) {
    const res = await addOwnerVerificationMethodInSupabase({
      methodType: params.methodType,
      contactValue: check.normalized,
      label: (params.label || "").trim(),
    });
    if (!res.success) {
      return { success: false, error: res.error };
    }
    return listOwnerVerificationMethods({
      ownerId: params.ownerId,
      primaryEmail: params.primaryEmail,
    });
  }

  const store = loadLocalStore(ownerKey, params.primaryEmail);
  const currentTypeCount = store.methods.filter(
    (m) => m.methodType === params.methodType
  ).length;
  const maxAllowed =
    params.methodType === "email"
      ? MAX_VERIFICATION_EMAILS
      : MAX_VERIFICATION_PHONES;
  if (currentTypeCount >= maxAllowed) {
    return {
      success: false,
      error: `Maximum of ${maxAllowed} ${
        params.methodType === "email" ? "email addresses" : "phone numbers"
      } reached. Remove one before adding another.`,
    };
  }

  const isDuplicate = store.methods.some(
    (m) =>
      m.methodType === params.methodType &&
      m.normalizedValue === check.normalized
  );
  if (isDuplicate) {
    return {
      success: false,
      error: "This verification contact is already registered.",
    };
  }

  const nowIso = new Date().toISOString();
  store.methods.push({
    id: `VM-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    methodType: params.methodType,
    contactValue: check.normalized,
    normalizedValue: check.normalized,
    label: (params.label || "").trim(),
    isPrimary: false,
    isVerified: false, // Newly added methods ALWAYS start Unverified
    createdAt: nowIso,
  });
  saveLocalStore(ownerKey, store);
  return { success: true, data: store.methods };
}

export async function updateOwnerVerificationMethod(params: {
  ownerId?: string;
  primaryEmail?: string;
  methodId: string;
  methodType: "email" | "phone";
  contactValue: string;
  label?: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  const check = validateVerificationContact(params.methodType, params.contactValue);
  if (!check.valid) {
    return { success: false, error: check.error || "Invalid contact format." };
  }

  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";

  if (isSupabaseConfigured() && isUuid(params.ownerId) && isUuid(params.methodId)) {
    const res = await updateOwnerVerificationMethodInSupabase({
      methodId: params.methodId,
      contactValue: check.normalized,
      label: (params.label || "").trim(),
    });
    if (!res.success) {
      return { success: false, error: res.error };
    }
    return listOwnerVerificationMethods({
      ownerId: params.ownerId,
      primaryEmail: params.primaryEmail,
    });
  }

  const store = loadLocalStore(ownerKey, params.primaryEmail);
  const existing = store.methods.find((m) => m.id === params.methodId);
  if (!existing) {
    return { success: false, error: "Verification method not found." };
  }

  const dup = store.methods.some(
    (m) =>
      m.id !== params.methodId &&
      m.methodType === existing.methodType &&
      m.normalizedValue === check.normalized
  );
  if (dup) {
    return {
      success: false,
      error: "Another verification method already uses this contact value.",
    };
  }

  const valueChanged = existing.normalizedValue !== check.normalized;
  if (valueChanged && existing.isVerified) {
    const otherVerifiedCount = store.methods.filter(
      (m) => m.id !== existing.id && m.isVerified
    ).length;
    if (otherVerifiedCount < 1) {
      return {
        success: false,
        error:
          "Add and verify another email or phone first so your account always keeps at least one verified recovery method.",
      };
    }
  }

  existing.contactValue = check.normalized;
  existing.normalizedValue = check.normalized;
  existing.label = (params.label || "").trim();
  if (valueChanged) {
    existing.isVerified = false;
    existing.verifiedAt = undefined;
    delete store.challenges[existing.id];
  }
  saveLocalStore(ownerKey, store);
  return { success: true, data: store.methods };
}

export async function removeOwnerVerificationMethod(params: {
  ownerId?: string;
  primaryEmail?: string;
  methodId: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";

  if (isSupabaseConfigured() && isUuid(params.ownerId) && isUuid(params.methodId)) {
    const res = await removeOwnerVerificationMethodInSupabase(
      params.ownerId!,
      params.methodId
    );
    if (!res.success) {
      return { success: false, error: res.error };
    }
    return listOwnerVerificationMethods({
      ownerId: params.ownerId,
      primaryEmail: params.primaryEmail,
    });
  }

  const store = loadLocalStore(ownerKey, params.primaryEmail);
  const target = store.methods.find((m) => m.id === params.methodId);
  if (!target) {
    return { success: false, error: "Verification method not found." };
  }

  if (target.isVerified) {
    const otherVerified = store.methods.filter(
      (m) => m.id !== target.id && m.isVerified
    ).length;
    if (otherVerified < 1) {
      return {
        success: false,
        error:
          "Cannot remove your last verified recovery method. Keep at least one verified email or phone active.",
      };
    }
  }

  store.methods = store.methods.filter((m) => m.id !== target.id);
  delete store.challenges[target.id];
  saveLocalStore(ownerKey, store);
  return { success: true, data: store.methods };
}

export interface VerificationChallengeStartResult {
  methodId: string;
  methodType: "email" | "phone";
  contactValue: string;
  deliveryMode:
    | "supabase_email_link"
    | "smtp_email_otp"
    | "server_otp_pending_gateway"
    | "local_offline_otp";
  challengeCode?: string;
  expiresAt?: string;
  cooldownSeconds: number;
  notice: string;
}

export async function syncPrimaryAuthEmailVerified(params: {
  ownerId?: string;
  primaryEmail?: string;
  methodId: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  if (isSupabaseConfigured() && isUuid(params.ownerId) && isUuid(params.methodId)) {
    const res = await markOwnerAuthEmailVerifiedInSupabase(params.methodId);
    if (!res.success) {
      return { success: false, error: res.error };
    }
    return listOwnerVerificationMethods({
      ownerId: params.ownerId,
      primaryEmail: params.primaryEmail,
    });
  }
  return { success: false, error: "Supabase Auth session required." };
}

export async function startVerificationMethodChallenge(params: {
  ownerId?: string;
  primaryEmail?: string;
  method: OwnerVerificationMethod;
}): Promise<ServiceResult<VerificationChallengeStartResult>> {
  const { method } = params;
  const cleanPrimary = (params.primaryEmail || "").trim().toLowerCase();

  // If verifying the owner's active authenticated Supabase Auth email,
  // verify directly against the live JWT email claim (works even with Magic Link OFF!)
  if (
    method.methodType === "email" &&
    cleanPrimary &&
    method.normalizedValue === cleanPrimary &&
    isSupabaseConfigured() &&
    isUuid(method.id)
  ) {
    const syncRes = await markOwnerAuthEmailVerifiedInSupabase(method.id);
    if (!syncRes.success) {
      return {
        success: false,
        error:
          syncRes.error ||
          "Unable to confirm your active authenticated email right now.",
      };
    }
    return {
      success: true,
      data: {
        methodId: method.id,
        methodType: "email",
        contactValue: method.contactValue,
        deliveryMode: "supabase_email_link",
        cooldownSeconds: 0,
        notice: `Verified ${method.contactValue} directly against your active Supabase Auth session.`,
      },
    };
  }

  // For secondary email verification methods (max 3 emails), send a REAL 6-digit
  // verification code via the backend Gmail SMTP Edge Function (`auth-otp`)!
  if (
    method.methodType === "email" &&
    isSupabaseConfigured() &&
    isUuid(params.ownerId) &&
    isUuid(method.id)
  ) {
    const smtpRes = await sendVerificationMethodEmailOtp(method.id);
    if (!smtpRes.success) {
      return {
        success: false,
        error:
          smtpRes.error ||
          "Unable to deliver six-digit verification code via Gmail SMTP.",
      };
    }
    return {
      success: true,
      data: {
        methodId: smtpRes.methodId || method.id,
        methodType: "email",
        contactValue: smtpRes.contactValue || method.contactValue,
        deliveryMode: "smtp_email_otp",
        expiresAt: smtpRes.expiresAt,
        cooldownSeconds: smtpRes.cooldownSeconds || 1800,
        notice:
          smtpRes.notice ||
          `Six-digit verification code sent via Gmail SMTP to ${method.contactValue}. Enter it within 5 minutes (30-minute resend cooldown active).`,
      },
    };
  }

  // Otherwise run the server-side (or local fallback) hashed 6-digit OTP challenge (e.g., phone methods)
  if (isSupabaseConfigured() && isUuid(params.ownerId) && isUuid(method.id)) {
    const rpcRes = await initiateVerificationMethodChallengeInSupabase(method.id);
    if (!rpcRes.success || !rpcRes.data) {
      return { success: false, error: rpcRes.error };
    }
    const providerLabel =
      method.methodType === "phone"
        ? "External SMS carrier (e.g., Twilio/Semaphore)"
        : "Backend SMTP service";
    return {
      success: true,
      data: {
        methodId: rpcRes.data.methodId,
        methodType: rpcRes.data.methodType,
        contactValue: rpcRes.data.contactValue,
        deliveryMode: "server_otp_pending_gateway",
        expiresAt: rpcRes.data.expiresAt,
        cooldownSeconds: rpcRes.data.cooldownSeconds,
        notice: `Salted SHA-256 OTP challenge created in PostgreSQL (valid 5 min, 30-minute resend cooldown, max 5 attempts). You can enter your code anytime while the cooldown counts down. Note: ${providerLabel} is not connected to this Supabase Free tier project yet.`,
      },
    };
  }

  // Offline / localStorage fallback with identical expiry, cooldown, and rate-limit rules
  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";
  const store = loadLocalStore(ownerKey, params.primaryEmail);
  const now = Date.now();
  const prev = store.challenges[method.id];

  if (prev && now - prev.sentAtMs < VERIFICATION_RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil(
      (VERIFICATION_RESEND_COOLDOWN_MS - (now - prev.sentAtMs)) / 1000
    );
    const waitMins = Math.floor(waitSec / 60);
    const waitRem = waitSec % 60;
    const waitText = waitMins > 0 ? `${waitMins}m ${waitRem}s` : `${waitSec}s`;
    return {
      success: false,
      error: `Please wait ${waitText} before requesting another verification code. You can still submit your already-issued code.`,
    };
  }

  const inSameWindow =
    prev && now - prev.windowStartMs < VERIFICATION_RATE_WINDOW_MS;
  const nextCount = inSameWindow ? prev.windowCount + 1 : 1;
  if (nextCount > VERIFICATION_MAX_REQUESTS_PER_WINDOW) {
    return {
      success: false,
      error:
        "Too many verification attempts. Please wait 15 minutes before trying again.",
    };
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAtMs = now + VERIFICATION_OTP_EXPIRY_MS;
  store.challenges[method.id] = {
    code,
    expiresAtMs,
    sentAtMs: now,
    attempts: 0,
    windowStartMs: inSameWindow ? prev.windowStartMs : now,
    windowCount: nextCount,
  };
  saveLocalStore(ownerKey, store);

  return {
    success: true,
    data: {
      methodId: method.id,
      methodType: method.methodType,
      contactValue: method.contactValue,
      deliveryMode: "local_offline_otp",
      challengeCode: code,
      expiresAt: new Date(expiresAtMs).toISOString(),
      cooldownSeconds: 1800,
      notice:
        "Offline local mode: enter the 6-digit test code below within 30 minutes to verify this contact (30-minute resend cooldown active).",
    },
  };
}

export async function confirmVerificationMethodChallenge(params: {
  ownerId?: string;
  primaryEmail?: string;
  methodId: string;
  code: string;
}): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  const cleanCode = params.code.trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      success: false,
      error: "Please enter a valid 6-digit verification code.",
    };
  }

  if (isSupabaseConfigured() && isUuid(params.ownerId) && isUuid(params.methodId)) {
    const rpcRes = await confirmVerificationMethodChallengeInSupabase(
      params.methodId,
      cleanCode
    );
    if (!rpcRes.success) {
      return { success: false, error: rpcRes.error };
    }
    return listOwnerVerificationMethods({
      ownerId: params.ownerId,
      primaryEmail: params.primaryEmail,
    });
  }

  const ownerKey = params.ownerId || params.primaryEmail || "default_owner";
  const store = loadLocalStore(ownerKey, params.primaryEmail);
  const method = store.methods.find((m) => m.id === params.methodId);
  const challenge = store.challenges[params.methodId];

  if (!method || !challenge) {
    return {
      success: false,
      error: "No active verification challenge found. Request a new code first.",
    };
  }
  if (Date.now() > challenge.expiresAtMs) {
    delete store.challenges[params.methodId];
    saveLocalStore(ownerKey, store);
    return {
      success: false,
      error: "Verification code expired. Please request a fresh code.",
    };
  }
  if (challenge.attempts >= VERIFICATION_MAX_ATTEMPTS) {
    return {
      success: false,
      error:
        "Maximum verification attempts reached (5). Please request a new code.",
    };
  }
  if (challenge.code !== cleanCode) {
    challenge.attempts += 1;
    saveLocalStore(ownerKey, store);
    const left = Math.max(0, VERIFICATION_MAX_ATTEMPTS - challenge.attempts);
    return {
      success: false,
      error: `Invalid verification code (${left} attempt(s) remaining).`,
    };
  }

  method.isVerified = true;
  method.verifiedAt = new Date().toISOString();
  delete store.challenges[params.methodId];
  saveLocalStore(ownerKey, store);
  return { success: true, data: store.methods };
}
