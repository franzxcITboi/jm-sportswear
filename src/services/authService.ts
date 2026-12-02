// ============================================================================
// JM MAKER SPORTSWEAR — OWNER-ONLY AUTHENTICATION SERVICE
// Manages owner sign-in, OTP-verified owner registration, OTP-verified
// password recovery, session persistence, and owner-only route access.
// All legacy Security PIN and staff website login paths have been removed.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type {
  LoginFormValues,
  OtpChannel,
  OwnerAccount,
  OwnerRegistrationValues,
  OwnerSession,
  PasswordResetValues,
  ValidationResult,
} from "../types/auth.types";
import type { PageId } from "../types/system.types";
import { getAuthRedirectUrl } from "../utils/appUrl";
import { logWarn } from "../utils/logger";
import { validatePhMobileNumber } from "../utils/phoneValidation";
import {
  clearLogin2FAVerified,
  getOwner2FASettings,
  saveOwner2FASettings,
} from "./otpService";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DEFAULT_OWNER_CREDENTIALS = {
  emails: ["jmmakersportswear@gmail.com", "owner@jmsportswear.com"],
  password: "jmowner2022",
  ownerName: "JM Maker Owner/Manager",
};

const REMEMBER_EMAIL_KEY = "jm_owner_remembered_email";
const SESSION_STORAGE_KEY = "jm_owner_session";
const OWNER_ACCOUNTS_KEY = "jm_owner_registered_accounts";
const DEFAULT_PASSWORD_OVERRIDE_KEY = "jm_owner_default_pw_override";

export function getRegisteredOwnerAccounts(): OwnerAccount[] {
  try {
    const raw = localStorage.getItem(OWNER_ACCOUNTS_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as OwnerAccount[];
  } catch (err) {
    logWarn("AuthService", "Failed to read registered owner accounts.", err);
    return [];
  }
}

export function evaluatePasswordStrength(password: string): {
  level: "empty" | "weak" | "fair" | "strong";
  label: string;
} {
  if (!password) {
    return { level: "empty", label: "" };
  }
  let score = 0;
  if (password.length >= 6) score += 1;
  if (password.length >= 10) score += 1;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score += 1;
  if (/\d/.test(password) || /[^A-Za-z0-9]/.test(password)) score += 1;

  if (score <= 1) return { level: "weak", label: "Weak password" };
  if (score <= 2) return { level: "fair", label: "Fair password" };
  return { level: "strong", label: "Strong password" };
}

export function validateLoginForm(data: LoginFormValues): ValidationResult {
  const errors: ValidationResult["errors"] = {};

  if (!data.email.trim()) {
    errors.email = "Please enter your email address.";
  } else if (!EMAIL_PATTERN.test(data.email.trim())) {
    errors.email = "Please enter a valid email address (e.g., name@gmail.com).";
  }

  if (!data.password) {
    errors.password = "Please enter your password.";
  } else if (data.password.length < 6) {
    errors.password = "Password must be at least 6 characters long.";
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
  };
}

export function validateOwnerRegistration(
  data: OwnerRegistrationValues
): ValidationResult {
  const errors: ValidationResult["errors"] = {};
  const normalizedEmail = data.email.trim().toLowerCase();

  if (!data.ownerName.trim()) {
    errors.ownerName = "Please enter the owner's full name.";
  } else if (data.ownerName.trim().length < 2) {
    errors.ownerName = "Owner name must be at least 2 characters.";
  }

  if (!normalizedEmail) {
    errors.email = "Please enter your Gmail address.";
  } else if (!EMAIL_PATTERN.test(normalizedEmail)) {
    errors.email = "Please enter a valid Gmail address (e.g., name@gmail.com).";
  } else if (!isSupabaseConfigured()) {
    const existing = getRegisteredOwnerAccounts().some(
      (acc) => acc.email.toLowerCase() === normalizedEmail
    );
    if (
      existing ||
      DEFAULT_OWNER_CREDENTIALS.emails.includes(normalizedEmail)
    ) {
      errors.email = "This owner email is already registered.";
    }
  }

  const mobileCheck = validatePhMobileNumber(data.mobileNumber || "", true);
  if (!mobileCheck.valid) {
    errors.mobileNumber = mobileCheck.error;
  }

  if (!data.password) {
    errors.password = "Please create a password.";
  } else if (data.password.length < 6) {
    errors.password = "Password must be at least 6 characters long.";
  }

  if (!data.confirmPassword) {
    errors.confirmPassword = "Please confirm your password.";
  } else if (data.password !== data.confirmPassword) {
    errors.confirmPassword = "Passwords do not match.";
  }

  if (!data.otpVerified) {
    errors.otp = "Please verify your 6-digit OTP code before creating the account.";
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
  };
}

export function registerOwnerAccount(
  data: OwnerRegistrationValues
): OwnerSession {
  const accounts = getRegisteredOwnerAccounts();
  const normalizedEmail = data.email.trim().toLowerCase();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const normalizedMobile = phoneCheck.valid ? phoneCheck.normalized : "";
  const preferred2faMethod: OtpChannel =
    data.preferred2faMethod === "mobile" ? "mobile" : "gmail";

  const newAccount: OwnerAccount = {
    ownerName: data.ownerName.trim(),
    email: normalizedEmail,
    mobileNumber: normalizedMobile,
    preferred2faMethod,
    password: data.password,
    createdAt: new Date().toISOString(),
  };

  accounts.push(newAccount);
  localStorage.setItem(OWNER_ACCOUNTS_KEY, JSON.stringify(accounts));

  saveOwner2FASettings({
    gmailAddress: normalizedEmail,
    mobileNumber: normalizedMobile,
    preferredMethod: preferred2faMethod,
    enabled: true,
  });

  const session: OwnerSession = {
    email: newAccount.email,
    mobileNumber: normalizedMobile,
    preferred2faMethod,
    ownerName: newAccount.ownerName,
    loggedInAt: formatLoginTimeNow(),
    role: "owner_manager",
  };

  saveOwnerSession(session);
  return session;
}

export function resetOwnerPassword(data: PasswordResetValues): {
  success: boolean;
  errorFields?: {
    email?: string;
    mobileNumber?: string;
    otp?: string;
    newPassword?: string;
  };
} {
  const errorFields: {
    email?: string;
    mobileNumber?: string;
    otp?: string;
    newPassword?: string;
  } = {};
  const normalizedEmail = data.email.trim().toLowerCase();

  if (!normalizedEmail) {
    errorFields.email = "Please enter your registered Gmail address.";
  } else if (!EMAIL_PATTERN.test(normalizedEmail)) {
    errorFields.email = "Please enter a valid Gmail address (e.g., name@gmail.com).";
  }

  if (data.verificationChannel === "mobile") {
    const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", true);
    if (!phoneCheck.valid) {
      errorFields.mobileNumber = phoneCheck.error;
    }
  }

  if (!data.otpVerified) {
    errorFields.otp = "Please verify your 6-digit OTP code before updating your password.";
  }

  if (!data.newPassword) {
    errorFields.newPassword = "Please enter a new password.";
  } else if (data.newPassword.length < 6) {
    errorFields.newPassword = "New password must be at least 6 characters long.";
  }

  if (Object.keys(errorFields).length > 0) {
    return { success: false, errorFields };
  }

  const accounts = getRegisteredOwnerAccounts();
  const accIndex = accounts.findIndex(
    (acc) => acc.email.toLowerCase() === normalizedEmail
  );

  if (accIndex !== -1) {
    accounts[accIndex].password = data.newPassword;
    localStorage.setItem(OWNER_ACCOUNTS_KEY, JSON.stringify(accounts));
    return { success: true };
  }

  if (DEFAULT_OWNER_CREDENTIALS.emails.includes(normalizedEmail)) {
    localStorage.setItem(DEFAULT_PASSWORD_OVERRIDE_KEY, data.newPassword);
    return { success: true };
  }

  return {
    success: false,
    errorFields: {
      email: "No registered owner account found for this Gmail address.",
    },
  };
}

/**
 * Verifies Owner-only credentials (staff accounts have NO website access).
 */
export function verifyOwnerCredentials(data: LoginFormValues): {
  authenticated: boolean;
  session?: OwnerSession;
  error?: string;
} {
  const normalizedEmail = data.email.trim().toLowerCase();
  const saved2fa = getOwner2FASettings();

  const registeredMatch = getRegisteredOwnerAccounts().find(
    (acc) =>
      acc.email.toLowerCase() === normalizedEmail &&
      acc.password === data.password
  );

  if (registeredMatch) {
    const session: OwnerSession = {
      email: registeredMatch.email,
      mobileNumber: registeredMatch.mobileNumber || saved2fa.mobileNumber,
      preferred2faMethod:
        registeredMatch.preferred2faMethod || saved2fa.preferredMethod,
      ownerName: registeredMatch.ownerName,
      loggedInAt: formatLoginTimeNow(),
      role: "owner_manager",
    };
    return { authenticated: true, session };
  }

  const expectedDefaultPassword =
    localStorage.getItem(DEFAULT_PASSWORD_OVERRIDE_KEY) ||
    DEFAULT_OWNER_CREDENTIALS.password;

  if (
    DEFAULT_OWNER_CREDENTIALS.emails.includes(normalizedEmail) &&
    data.password === expectedDefaultPassword
  ) {
    const session: OwnerSession = {
      email: normalizedEmail,
      mobileNumber: saved2fa.mobileNumber,
      preferred2faMethod: saved2fa.preferredMethod,
      ownerName: DEFAULT_OWNER_CREDENTIALS.ownerName,
      loggedInAt: formatLoginTimeNow(),
      role: "owner_manager",
    };
    return { authenticated: true, session };
  }

  return {
    authenticated: false,
    error: "Incorrect owner email or password. Only authorized owners may sign in.",
  };
}

export function saveRememberedEmail(email: string, remember: boolean): void {
  if (remember) {
    localStorage.setItem(REMEMBER_EMAIL_KEY, email.trim());
  } else {
    localStorage.removeItem(REMEMBER_EMAIL_KEY);
  }
}

export function getRememberedEmail(): string {
  return localStorage.getItem(REMEMBER_EMAIL_KEY) ?? "";
}

export function saveOwnerSession(session: OwnerSession): void {
  const normalized: OwnerSession = {
    ...session,
    role: "owner_manager",
  };
  const serialized = JSON.stringify(normalized);
  sessionStorage.setItem(SESSION_STORAGE_KEY, serialized);
  localStorage.setItem(SESSION_STORAGE_KEY, serialized);
}

export function getOwnerSession(): OwnerSession | null {
  try {
    const raw =
      sessionStorage.getItem(SESSION_STORAGE_KEY) ||
      localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OwnerSession;
    if (!parsed || !parsed.email) return null;
    return { ...parsed, role: "owner_manager" };
  } catch (err) {
    logWarn("AuthService", "Failed to read Owner/Manager session.", err);
    return null;
  }
}

export function clearOwnerSession(): void {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

/** Returns true if the active session belongs to the authorized Owner. */
export function isOwnerManager(session: OwnerSession | null): boolean {
  return Boolean(
    session &&
      session.email &&
      (session.role === "owner_manager" || session.role === "owner" || !session.role)
  );
}

/** Owner-only authorization guard across payment approvals & management actions. */
export function isOwnerAuthorized(session: OwnerSession | null): boolean {
  return isOwnerManager(session);
}

/** Returns true if an authorized owner is signed in. */
export function isSessionAuthenticated(session: OwnerSession | null): boolean {
  return isOwnerManager(session);
}

/** Owner-only access across all active modules. */
export function canAccessPage(
  session: OwnerSession | null,
  _page: PageId
): boolean {
  return isOwnerManager(session);
}

// ============================================================================
// SUPABASE-AWARE ASYNC AUTHENTICATION WRAPPERS
// ============================================================================

function formatLoginTimeNow(): string {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export async function signInOwnerAsync(data: LoginFormValues): Promise<{
  authenticated: boolean;
  session?: OwnerSession;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return verifyOwnerCredentials(data);
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const { data: authData, error } = await supabase.auth.signInWithPassword({
    email: normalizedEmail,
    password: data.password,
  });

  if (error || !authData.user) {
    return {
      authenticated: false,
      error: error?.message || "Incorrect email or password. Please try again.",
    };
  }

  const { data: profile } = await supabase
    .from("owner_profiles")
    .select("*")
    .eq("id", authData.user.id)
    .maybeSingle();

  const saved2fa = getOwner2FASettings();
  const ownerName =
    profile?.owner_name ||
    (authData.user.user_metadata?.owner_name as string | undefined) ||
    DEFAULT_OWNER_CREDENTIALS.ownerName;

  const mobileNumber =
    profile?.mobile_number ||
    (authData.user.user_metadata?.mobile_number as string | undefined) ||
    saved2fa.mobileNumber ||
    "";

  const preferred2faMethod: OtpChannel =
    profile?.preferred_2fa_method === "mobile" ||
    authData.user.user_metadata?.preferred_2fa_method === "mobile"
      ? "mobile"
      : saved2fa.preferredMethod || "gmail";

  saveOwner2FASettings({
    gmailAddress: authData.user.email || normalizedEmail,
    mobileNumber,
    preferredMethod: preferred2faMethod,
  });

  const session: OwnerSession = {
    userId: authData.user.id,
    email: authData.user.email || normalizedEmail,
    mobileNumber,
    preferred2faMethod,
    ownerName,
    loggedInAt: formatLoginTimeNow(),
    role: "owner_manager",
  };
  return { authenticated: true, session };
}

function resolveAuthRedirectUrl(): string {
  return getAuthRedirectUrl();
}

export async function registerOwnerAsync(
  data: OwnerRegistrationValues
): Promise<{
  success: boolean;
  session?: OwnerSession;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: true, session: registerOwnerAccount(data) };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const ownerName = data.ownerName.trim();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const mobileNumber = phoneCheck.valid ? phoneCheck.normalized : "";
  const preferred2faMethod: OtpChannel =
    data.preferred2faMethod === "mobile" ? "mobile" : "gmail";

  // If the owner just verified a real Gmail/SMS OTP with shouldCreateUser=true,
  // Supabase already created & authenticated their account — attach password & profile.
  const { data: existingSess } = await supabase.auth.getSession();
  const existingUser = existingSess.session?.user;
  const matchesOtpUser =
    Boolean(existingUser) &&
    ((existingUser?.email || "").toLowerCase() === normalizedEmail ||
      (mobileNumber && existingUser?.phone === mobileNumber));

  if (existingUser && matchesOtpUser) {
    const updatePayload: {
      email?: string;
      password: string;
      data: Record<string, string>;
    } = {
      password: data.password,
      data: {
        owner_name: ownerName,
        mobile_number: mobileNumber,
        preferred_2fa_method: preferred2faMethod,
        role: "owner_manager",
      },
    };
    if (!existingUser.email && normalizedEmail) {
      updatePayload.email = normalizedEmail;
    }

    const { data: updatedData, error: updateErr } =
      await supabase.auth.updateUser(updatePayload);
    if (updateErr) {
      return {
        success: false,
        error:
          updateErr.message ||
          "Unable to finalize verified owner account password.",
      };
    }

    const finalUser = updatedData.user || existingUser;
    await supabase.from("owner_profiles").upsert(
      {
        id: finalUser.id,
        email: finalUser.email || normalizedEmail,
        owner_name: ownerName,
        mobile_number: mobileNumber || null,
        preferred_2fa_method: preferred2faMethod,
        two_factor_enabled: true,
      },
      { onConflict: "id" }
    );

    saveOwner2FASettings({
      gmailAddress: finalUser.email || normalizedEmail,
      mobileNumber,
      preferredMethod: preferred2faMethod,
      enabled: true,
    });

    const session: OwnerSession = {
      userId: finalUser.id,
      email: finalUser.email || normalizedEmail,
      mobileNumber,
      preferred2faMethod,
      ownerName,
      loggedInAt: formatLoginTimeNow(),
      role: "owner_manager",
    };
    saveOwnerSession(session);
    return { success: true, session };
  }

  const { data: authData, error } = await supabase.auth.signUp({
    email: normalizedEmail,
    password: data.password,
    options: {
      emailRedirectTo: resolveAuthRedirectUrl(),
      data: {
        owner_name: ownerName,
        mobile_number: mobileNumber,
        preferred_2fa_method: preferred2faMethod,
        role: "owner_manager",
      },
    },
  });

  if (error || !authData.user) {
    return {
      success: false,
      error: error?.message || "Unable to create owner account in Supabase.",
    };
  }

  saveOwner2FASettings({
    gmailAddress: authData.user.email || normalizedEmail,
    mobileNumber,
    preferredMethod: preferred2faMethod,
    enabled: true,
  });

  const session: OwnerSession = {
    userId: authData.user.id,
    email: authData.user.email || normalizedEmail,
    mobileNumber,
    preferred2faMethod,
    ownerName,
    loggedInAt: formatLoginTimeNow(),
    role: "owner_manager",
  };
  saveOwnerSession(session);
  return { success: true, session };
}

export async function resetOwnerPasswordAsync(
  data: PasswordResetValues
): Promise<{
  success: boolean;
  message?: string;
  errorFields?: {
    email?: string;
    mobileNumber?: string;
    otp?: string;
    newPassword?: string;
  };
}> {
  if (!isSupabaseConfigured() || !supabase) {
    const localRes = resetOwnerPassword(data);
    return {
      ...localRes,
      message: localRes.success
        ? "Owner password updated! You can now sign in with your new password."
        : undefined,
    };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const errorFields: {
    email?: string;
    mobileNumber?: string;
    otp?: string;
    newPassword?: string;
  } = {};

  if (!normalizedEmail || !EMAIL_PATTERN.test(normalizedEmail)) {
    errorFields.email = "Please enter a valid registered email address.";
  }
  if (data.verificationChannel === "mobile") {
    const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", true);
    if (!phoneCheck.valid) {
      errorFields.mobileNumber = phoneCheck.error;
    }
  }
  if (!data.otpVerified) {
    errorFields.otp = "Please verify your 6-digit OTP code first.";
  }
  if (!data.newPassword || data.newPassword.length < 6) {
    errorFields.newPassword = "New password must be at least 6 characters long.";
  }
  if (Object.keys(errorFields).length > 0) {
    return { success: false, errorFields };
  }

  // Update password directly using the verified Supabase OTP session
  const { data: sessData } = await supabase.auth.getSession();
  if (sessData.session?.user) {
    const { error: updErr } = await supabase.auth.updateUser({
      password: data.newPassword,
    });
    if (!updErr) {
      await supabase.auth.signOut({ scope: "local" });
      clearOwnerSession();
      return {
        success: true,
        message:
          "Owner password updated successfully! You can now sign in with your new password.",
      };
    }
    return {
      success: false,
      errorFields: {
        newPassword:
          updErr.message || "Unable to update password. Please choose a stronger password.",
      },
    };
  }

  const redirectTo = resolveAuthRedirectUrl();

  const { error } = await supabase.auth.resetPasswordForEmail(normalizedEmail, {
    redirectTo,
  });

  if (error) {
    return {
      success: false,
      errorFields: {
        email:
          error.message ||
          "Unable to send password recovery email right now. Please try again shortly.",
      },
    };
  }

  return {
    success: true,
    message:
      "OTP verified and password recovery email sent to your registered Gmail.",
  };
}

export async function hydrateOwnerSessionAsync(): Promise<OwnerSession | null> {
  if (!isSupabaseConfigured() || !supabase) {
    return getOwnerSession();
  }

  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.user) {
    clearOwnerSession();
    return null;
  }

  const user = data.session.user;
  const { data: profile } = await supabase
    .from("owner_profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();

  const saved2fa = getOwner2FASettings();
  const mobileNumber =
    profile?.mobile_number ||
    (user.user_metadata?.mobile_number as string | undefined) ||
    saved2fa.mobileNumber ||
    "";
  const preferred2faMethod: OtpChannel =
    profile?.preferred_2fa_method === "mobile"
      ? "mobile"
      : saved2fa.preferredMethod || "gmail";

  saveOwner2FASettings({
    gmailAddress: user.email || saved2fa.gmailAddress,
    mobileNumber,
    preferredMethod: preferred2faMethod,
  });

  const session: OwnerSession = {
    userId: user.id,
    email: user.email || "",
    mobileNumber,
    preferred2faMethod,
    ownerName:
      profile?.owner_name ||
      (user.user_metadata?.owner_name as string | undefined) ||
      DEFAULT_OWNER_CREDENTIALS.ownerName,
    loggedInAt: formatLoginTimeNow(),
    role: "owner_manager",
  };
  saveOwnerSession(session);
  return session;
}

export async function signOutOwnerAsync(): Promise<void> {
  if (isSupabaseConfigured() && supabase) {
    await supabase.auth.signOut();
  }
  clearOwnerSession();
  clearLogin2FAVerified();
}
