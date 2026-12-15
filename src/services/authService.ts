// ============================================================================
// JM MAKER SPORTSWEAR — OWNER-ONLY AUTHENTICATION SERVICE
// Manages owner sign-in, Magic Link verified owner registration, Magic Link
// password recovery, session persistence, and owner-only route access.
// Zero Security PINs and zero 6-digit OTP prompts anywhere on the site.
// ============================================================================

import {
  isDevelopmentBuild,
  isSupabaseConfigured,
  supabase,
} from "../lib/supabaseClient";
import type {
  CustomerRegistrationValues,
  LoginFormValues,
  OtpChannel,
  OwnerAccount,
  OwnerRegistrationValues,
  OwnerSession,
  PasswordResetValues,
  StaffRegistrationValues,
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
import {
  registerCustomerViaEdgeOtp,
  registerStaffViaEdgeOtp,
  type SendEmailOtpResult,
} from "./emailOtpService";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const REMEMBER_EMAIL_KEY = "jm_owner_remembered_email";
const SESSION_STORAGE_KEY = "jm_owner_session";
const OWNER_ACCOUNTS_KEY = "jm_owner_registered_accounts";
const CUSTOMER_ACCOUNTS_KEY = "jm_customer_registered_accounts";
const LEGACY_DEFAULT_PASSWORD_OVERRIDE_KEY = "jm_owner_default_pw_override";

interface LocalCustomerAccount {
  fullName: string;
  age: number;
  completeAddress: string;
  companyName: string;
  email: string;
  mobileNumber: string;
  password: string;
  customerCode: string;
  createdAt: string;
}

export interface AccountLoginModeResult {
  exists: boolean;
  role?: "owner_manager" | "staff" | "customer";
  isVerified?: boolean;
  requiresOtp?: boolean;
  accountStatus?: string;
}

function getRegisteredCustomerAccounts(): LocalCustomerAccount[] {
  try {
    const raw = localStorage.getItem(CUSTOMER_ACCOUNTS_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as LocalCustomerAccount[];
  } catch {
    return [];
  }
}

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
    if (existing) {
      errors.email = "This owner email is already registered.";
    }
  }

  const mobileCheck = validatePhMobileNumber(data.mobileNumber || "", true);
  if (!mobileCheck.valid) {
    errors.mobileNumber = mobileCheck.error;
  }

  if (!data.password) {
    errors.password = "Please create a password.";
  } else if (data.password.length < 8) {
    errors.password = "Password must be at least 8 characters long.";
  }

  if (!data.confirmPassword) {
    errors.confirmPassword = "Please confirm your password.";
  } else if (data.password !== data.confirmPassword) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
  };
}

export function validateCustomerRegistration(
  data: CustomerRegistrationValues
): ValidationResult {
  const errors: ValidationResult["errors"] = {};
  const normalizedEmail = data.email.trim().toLowerCase();
  const rawAge = String(data.age ?? "").trim();
  const parsedAge = Number.parseInt(rawAge, 10);

  if (!data.fullName.trim()) {
    errors.fullName = "Please enter your full name.";
  } else if (data.fullName.trim().length < 2) {
    errors.fullName = "Full name must be at least 2 characters.";
  }

  if (!rawAge || !/^\d+$/.test(rawAge) || !Number.isFinite(parsedAge)) {
    errors.age = "Please enter your age.";
  } else if (parsedAge < 13 || parsedAge > 120) {
    errors.age = "Age must be between 13 and 120.";
  }

  if (!data.completeAddress || !data.completeAddress.trim()) {
    errors.completeAddress = "Please enter your complete address.";
  } else if (data.completeAddress.trim().length < 5) {
    errors.completeAddress =
      "Please enter a more complete address (at least 5 characters).";
  }

  if (!normalizedEmail) {
    errors.email = "Please enter your Gmail address.";
  } else if (!EMAIL_PATTERN.test(normalizedEmail)) {
    errors.email = "Please enter a valid email address (e.g., name@gmail.com).";
  } else if (!isSupabaseConfigured()) {
    const existingCust = getRegisteredCustomerAccounts().some(
      (acc) => acc.email.toLowerCase() === normalizedEmail
    );
    const existingOwner = getRegisteredOwnerAccounts().some(
      (acc) => acc.email.toLowerCase() === normalizedEmail
    );
    if (existingCust || existingOwner) {
      errors.email = "This email address is already registered.";
    }
  }

  const mobileCheck = validatePhMobileNumber(data.mobileNumber || "", true);
  if (!mobileCheck.valid) {
    errors.mobileNumber = mobileCheck.error;
  }

  if (!data.password) {
    errors.password = "Please create a password.";
  } else if (data.password.length < 8) {
    errors.password = "Password must be at least 8 characters long.";
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
  };
}

function registerLocalCustomerAccount(
  data: CustomerRegistrationValues
): OwnerSession {
  if (!isDevelopmentBuild()) {
    throw new Error("Local customer registration is only available during development.");
  }
  const accounts = getRegisteredCustomerAccounts();
  const normalizedEmail = data.email.trim().toLowerCase();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const normalizedMobile = phoneCheck.valid
    ? phoneCheck.normalized
    : data.mobileNumber.trim();
  const parsedAge = Number.parseInt(String(data.age ?? "").trim(), 10);
  const safeAge = Number.isFinite(parsedAge)
    ? Math.min(120, Math.max(13, parsedAge))
    : 18;
  const customerCode = `CUST-${String(accounts.length + 1).padStart(4, "0")}`;

  const created: LocalCustomerAccount = {
    fullName: data.fullName.trim(),
    age: safeAge,
    completeAddress: data.completeAddress.trim(),
    companyName: "",
    email: normalizedEmail,
    mobileNumber: normalizedMobile,
    password: data.password,
    customerCode,
    createdAt: new Date().toISOString(),
  };

  accounts.push(created);
  localStorage.setItem(CUSTOMER_ACCOUNTS_KEY, JSON.stringify(accounts));

  const session: OwnerSession = {
    email: created.email,
    mobileNumber: created.mobileNumber,
    ownerName: created.fullName,
    age: created.age,
    address: created.completeAddress,
    companyName: created.companyName,
    customerCode: created.customerCode,
    loggedInAt: formatLoginTimeNow(),
    role: "customer",
  };
  saveOwnerSession(session);
  return session;
}

export function registerOwnerAccount(
  data: OwnerRegistrationValues
): OwnerSession {
  if (!isDevelopmentBuild()) {
    throw new Error("Local owner registration is only available during development.");
  }

  const accounts = getRegisteredOwnerAccounts();
  const normalizedEmail = data.email.trim().toLowerCase();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const normalizedMobile = phoneCheck.valid ? phoneCheck.normalized : "";
  const preferred2faMethod: OtpChannel = "gmail";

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
    newPassword?: string;
  };
} {
  if (!isDevelopmentBuild()) {
    return {
      success: false,
      errorFields: {
        email: "Use Supabase password recovery to reset your owner password.",
      },
    };
  }

  const errorFields: {
    email?: string;
    newPassword?: string;
  } = {};
  const normalizedEmail = data.email.trim().toLowerCase();

  if (!normalizedEmail) {
    errorFields.email = "Please enter your registered Gmail address.";
  } else if (!EMAIL_PATTERN.test(normalizedEmail)) {
    errorFields.email = "Please enter a valid Gmail address (e.g., name@gmail.com).";
  }

  if (!data.newPassword) {
    errorFields.newPassword = "Please enter a new password.";
  } else if (data.newPassword.length < 8) {
    errorFields.newPassword = "New password must be at least 8 characters long.";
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
  if (!isDevelopmentBuild()) {
    return {
      authenticated: false,
      error: "Local owner authentication is only available during development.",
    };
  }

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

  const customerMatch = getRegisteredCustomerAccounts().find(
    (acc) =>
      acc.email.toLowerCase() === normalizedEmail &&
      acc.password === data.password
  );
  if (customerMatch) {
    const session: OwnerSession = {
      email: customerMatch.email,
      mobileNumber: customerMatch.mobileNumber,
      ownerName: customerMatch.fullName,
      companyName: customerMatch.companyName,
      customerCode: customerMatch.customerCode,
      loggedInAt: formatLoginTimeNow(),
      role: "customer",
    };
    return { authenticated: true, session };
  }

  return {
    authenticated: false,
    error: "Incorrect email or password. Please check your credentials and try again.",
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
  const resolvedRole =
    session.role === "customer"
      ? "customer"
      : session.role === "staff"
      ? "staff"
      : "owner_manager";
  const normalized: OwnerSession = {
    ...session,
    role: resolvedRole,
  };
  const serialized = JSON.stringify(normalized);
  sessionStorage.setItem(SESSION_STORAGE_KEY, serialized);
  localStorage.setItem(SESSION_STORAGE_KEY, serialized);
}

export function getOwnerSession(): OwnerSession | null {
  try {
    const developmentBuild = isDevelopmentBuild();
    if (!developmentBuild) {
      localStorage.removeItem(LEGACY_DEFAULT_PASSWORD_OVERRIDE_KEY);
    }
    const raw =
      sessionStorage.getItem(SESSION_STORAGE_KEY) ||
      localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OwnerSession;
    if (!parsed || !parsed.email) return null;
    if (
      parsed.authMode !== "local_prototype" &&
      !isSupabaseConfigured() &&
      !developmentBuild
    ) {
      clearOwnerSession();
      return null;
    }
    const resolvedRole =
      parsed.role === "customer"
        ? "customer"
        : parsed.role === "staff"
        ? "staff"
        : "owner_manager";
    return {
      ...parsed,
      role: resolvedRole,
    };
  } catch (err) {
    logWarn("AuthService", "Failed to read or clear the account session.", err);
    return null;
  }
}

export function clearOwnerSession(): void {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

/** Returns true if the active session belongs strictly to a registered Customer account. */
export function isCustomerSession(session: OwnerSession | null): boolean {
  return Boolean(session && session.email && session.role === "customer");
}

/** Returns true if the active session belongs strictly to an active Staff account. */
export function isStaffSession(session: OwnerSession | null): boolean {
  return Boolean(session && session.email && session.role === "staff");
}

/** Returns true if any authenticated account (Owner, Staff, or Customer) is signed in. */
export function isAnyAccountAuthenticated(session: OwnerSession | null): boolean {
  return Boolean(session && session.email);
}

/** Returns true if the active session belongs to the authorized Owner (never true for Customers or Staff). */
export function isOwnerManager(session: OwnerSession | null): boolean {
  return Boolean(
    session &&
      session.email &&
      session.role !== "customer" &&
      session.role !== "staff" &&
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

async function resolveSupabaseUserSession(
  user: {
    id: string;
    email?: string;
    user_metadata?: Record<string, unknown>;
  },
  fallbackEmail = ""
): Promise<OwnerSession> {
  const email = (user.email || fallbackEmail || "").trim().toLowerCase();
  if (!supabase) {
    return {
      userId: user.id,
      email,
      ownerName: "JM Maker User",
      loggedInAt: formatLoginTimeNow(),
      role: "owner_manager",
    };
  }

  // 1. Check owner_profiles first (authoritative Owner/Admin role source)
  const { data: ownerProfile } = await supabase
    .from("owner_profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();

  if (ownerProfile) {
    const saved2fa = getOwner2FASettings();
    const ownerName =
      ownerProfile.owner_name ||
      (user.user_metadata?.owner_name as string | undefined) ||
      "JM Maker Owner/Manager";
    const mobileNumber =
      ownerProfile.mobile_number ||
      (user.user_metadata?.mobile_number as string | undefined) ||
      saved2fa.mobileNumber ||
      "";
    const preferred2faMethod: OtpChannel =
      ownerProfile.preferred_2fa_method === "mobile" ||
      user.user_metadata?.preferred_2fa_method === "mobile"
        ? "mobile"
        : saved2fa.preferredMethod || "gmail";

    saveOwner2FASettings({
      gmailAddress: email || saved2fa.gmailAddress,
      mobileNumber,
      preferredMethod: preferred2faMethod,
    });

    return {
      userId: user.id,
      email,
      mobileNumber,
      preferred2faMethod,
      ownerName,
      loggedInAt: formatLoginTimeNow(),
      role: "owner_manager",
    };
  }

  // 2. Check staff_members next (dedicated Staff Portal role & permission source)
  const isStaffMeta =
    String(user.user_metadata?.role || "").toLowerCase() === "staff";
  const { data: staffRow } = await supabase
    .from("staff_members")
    .select(
      "id, staff_code, full_name, email, contact_number, position_title, account_status, is_verified, perm_pos, perm_orders, perm_inventory, perm_payments, perm_discounts, perm_reports"
    )
    .eq("auth_user_id", user.id)
    .maybeSingle();

  if (staffRow || isStaffMeta) {
    if (!staffRow || staffRow.account_status !== "Active") {
      throw new Error(
        "This Staff Account is currently inactive or unlinked. Please contact the store owner."
      );
    }
    if (staffRow.is_verified === false) {
      throw new Error(
        "Please complete your one-time 6-digit Gmail verification code to activate your Staff Account."
      );
    }
    return {
      userId: user.id,
      email: (staffRow.email || email).trim().toLowerCase(),
      mobileNumber: staffRow.contact_number || "",
      ownerName: staffRow.full_name || "JM Maker Staff",
      staffDbId: staffRow.id,
      staffCode: staffRow.staff_code,
      positionTitle: staffRow.position_title || "Store Staff",
      staffPermissions: {
        canManagePOS: Boolean(staffRow.perm_pos),
        canManageOrders: Boolean(staffRow.perm_orders),
        canManageInventory: Boolean(staffRow.perm_inventory),
        canVerifyPayments: Boolean(staffRow.perm_payments),
        canApplyDiscounts: Boolean(staffRow.perm_discounts ?? true),
        canViewReports: Boolean(staffRow.perm_reports),
      },
      loggedInAt: formatLoginTimeNow(),
      role: "staff",
      authMode: "supabase",
    };
  }

  // 3. Otherwise resolve as a Customer Portal account if metadata or customers table matches
  const isCustomerMeta =
    String(user.user_metadata?.role || "").toLowerCase() === "customer";
  const { data: existingCust } = await supabase
    .from("customers")
    .select(
      "id, customer_code, full_name, age, organization, contact_number, email, address, avatar_url, is_verified"
    )
    .eq("auth_user_id", user.id)
    .maybeSingle();

  if (isCustomerMeta || existingCust) {
    let custRecord = existingCust;
    if (!custRecord) {
      const { data: rpcData } = await supabase.rpc("ensure_customer_profile");
      const rpcCust = (
        rpcData as {
          success?: boolean;
          customer?: Record<string, unknown>;
        } | null
      )?.customer;
      if (rpcCust) {
        custRecord = {
          id: String(rpcCust.id || ""),
          customer_code: String(rpcCust.customerCode || ""),
          full_name: String(rpcCust.fullName || ""),
          age:
            typeof rpcCust.age === "number"
              ? rpcCust.age
              : rpcCust.age
              ? Number(rpcCust.age)
              : null,
          organization: String(rpcCust.companyName || ""),
          contact_number: String(rpcCust.contactNumber || ""),
          email: String(rpcCust.email || email),
          address: String(rpcCust.address || ""),
          avatar_url: String(rpcCust.avatarUrl || ""),
          is_verified: Boolean(rpcCust.isVerified),
        };
      }
    }

    const fullName =
      custRecord?.full_name ||
      (user.user_metadata?.full_name as string | undefined) ||
      (user.user_metadata?.customer_name as string | undefined) ||
      email.split("@")[0] ||
      "JM Customer";

    return {
      userId: user.id,
      email: custRecord?.email || email,
      mobileNumber:
        custRecord?.contact_number ||
        (user.user_metadata?.mobile_number as string | undefined) ||
        "",
      ownerName: fullName,
      companyName:
        custRecord?.organization ||
        (user.user_metadata?.company_name as string | undefined) ||
        "",
      customerId: custRecord?.id || undefined,
      customerCode: custRecord?.customer_code || undefined,
      age: custRecord?.age ?? null,
      address:
        custRecord?.address ||
        (user.user_metadata?.complete_address as string | undefined) ||
        "",
      avatarUrl: custRecord?.avatar_url || "",
      loggedInAt: formatLoginTimeNow(),
      role: "customer",
      authMode: "supabase",
    };
  }

  // 3. Fallback for legacy owner user without owner_profiles row
  const saved2fa = getOwner2FASettings();
  return {
    userId: user.id,
    email,
    mobileNumber:
      (user.user_metadata?.mobile_number as string | undefined) ||
      saved2fa.mobileNumber ||
      "",
    preferred2faMethod: saved2fa.preferredMethod || "gmail",
    ownerName:
      (user.user_metadata?.owner_name as string | undefined) ||
      "JM Maker Owner/Manager",
    loggedInAt: formatLoginTimeNow(),
    role: "owner_manager",
  };
}

export async function checkAccountLoginModeAsync(
  email: string
): Promise<AccountLoginModeResult> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !EMAIL_PATTERN.test(cleanEmail)) {
    return { exists: false };
  }

  if (!isSupabaseConfigured() || !supabase) {
    const ownerMatch = getRegisteredOwnerAccounts().some(
      (acc) => acc.email.toLowerCase() === cleanEmail
    );
    if (ownerMatch) {
      return {
        exists: true,
        role: "owner_manager",
        isVerified: true,
        requiresOtp: true,
      };
    }
    const custMatch = getRegisteredCustomerAccounts().some(
      (acc) => acc.email.toLowerCase() === cleanEmail
    );
    if (custMatch) {
      return {
        exists: true,
        role: "customer",
        isVerified: true,
        requiresOtp: false,
      };
    }
    return { exists: false };
  }

  const { data, error } = await supabase.rpc("check_account_login_mode", {
    p_email: cleanEmail,
  });

  if (error || !data || typeof data !== "object" || Array.isArray(data)) {
    return { exists: false };
  }

  const rec = data as Record<string, unknown>;
  if (!rec.exists) {
    return { exists: false };
  }

  return {
    exists: true,
    role:
      rec.role === "owner_manager"
        ? "owner_manager"
        : rec.role === "staff"
        ? "staff"
        : "customer",
    isVerified: Boolean(rec.isVerified),
    requiresOtp: Boolean(rec.requiresOtp),
    accountStatus: rec.accountStatus ? String(rec.accountStatus) : undefined,
  };
}

export async function signInOwnerAsync(data: LoginFormValues): Promise<{
  authenticated: boolean;
  session?: OwnerSession;
  requiresOneTimeOtp?: boolean;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return isDevelopmentBuild()
      ? verifyOwnerCredentials(data)
      : {
          authenticated: false,
          error:
            "Supabase is not configured. Account sign-in is unavailable in this deployment.",
        };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const { data: authData, error } = await supabase.auth.signInWithPassword({
    email: normalizedEmail,
    password: data.password,
  });

  if (error || !authData.user) {
    const rawMsg = error?.message || "";
    let friendly = rawMsg || "Incorrect email or password. Please try again.";
    if (/invalid\s+login\s+credentials/i.test(rawMsg)) {
      friendly = "Incorrect email or password. Please try again.";
    } else if (/email\s+not\s+confirmed/i.test(rawMsg)) {
      return {
        authenticated: false,
        requiresOneTimeOtp: true,
        error:
          "Please complete your one-time 6-digit Gmail verification code to activate your account.",
      };
    }
    return {
      authenticated: false,
      error: friendly,
    };
  }

  try {
    const session = await resolveSupabaseUserSession(
      authData.user,
      normalizedEmail
    );
    return { authenticated: true, session };
  } catch (err) {
    await supabase.auth.signOut({ scope: "local" });
    clearOwnerSession();
    return {
      authenticated: false,
      error:
        err instanceof Error
          ? err.message
          : "Unable to authorize this account.",
    };
  }
}

export async function registerCustomerAsync(
  data: CustomerRegistrationValues
): Promise<{
  success: boolean;
  session?: OwnerSession;
  requiresOneTimeOtp?: boolean;
  otpAlreadySent?: boolean;
  otpMeta?: SendEmailOtpResult;
  needsEmailConfirmation?: boolean;
  email?: string;
  message?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    if (!isDevelopmentBuild()) {
      return {
        success: false,
        error:
          "Supabase is not configured. Customer registration is unavailable in this deployment.",
      };
    }
    return { success: true, session: registerLocalCustomerAccount(data) };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const fullName = data.fullName.trim();
  const parsedAge = Number.parseInt(String(data.age ?? "").trim(), 10);
  const safeAge = Number.isFinite(parsedAge)
    ? Math.min(120, Math.max(13, parsedAge))
    : 18;
  const completeAddress = data.completeAddress.trim();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const mobileNumber = phoneCheck.valid
    ? phoneCheck.normalized
    : data.mobileNumber.trim();

  // Reject duplicate registrations cleanly before provisioning
  const preCheck = await checkAccountLoginModeAsync(normalizedEmail);
  if (preCheck.exists) {
    return {
      success: false,
      error:
        preCheck.role === "owner_manager"
          ? "This Gmail address is registered to an Owner account."
          : preCheck.role === "staff"
          ? "This Gmail address is registered to a Staff account."
          : "This Gmail address is already registered. Please sign in instead.",
    };
  }

  // Provision via Edge Function admin.createUser + Gmail SMTP 6-digit OTP ONLY
  // so Supabase GoTrue NEVER sends a Magic Link / Confirmation Link email.
  const edgeRes = await registerCustomerViaEdgeOtp({
    email: normalizedEmail,
    password: data.password,
    fullName,
    age: safeAge,
    completeAddress,
    mobileNumber,
  });

  if (!edgeRes.success) {
    return {
      success: false,
      otpMeta: edgeRes,
      error: edgeRes.error || "Unable to create customer account right now.",
    };
  }

  return {
    success: true,
    requiresOneTimeOtp: true,
    otpAlreadySent: Boolean(edgeRes.otpAlreadySent ?? true),
    otpMeta: edgeRes,
    email: normalizedEmail,
    message:
      edgeRes.notice ||
      "Customer account created! Enter the one-time 6-digit verification code sent to your Gmail to activate your account.",
  };
}

export function validateStaffRegistration(
  data: StaffRegistrationValues
): ValidationResult {
  return validateCustomerRegistration(data);
}

export async function registerStaffAsync(
  data: StaffRegistrationValues
): Promise<{
  success: boolean;
  requiresOneTimeOtp?: boolean;
  otpAlreadySent?: boolean;
  otpMeta?: SendEmailOtpResult;
  email?: string;
  staffCode?: string;
  message?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error:
        "Supabase is not configured. Staff account creation requires a live Supabase connection.",
    };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const fullName = data.fullName.trim();
  const parsedAge = Number.parseInt(String(data.age ?? "").trim(), 10);
  const safeAge = Number.isFinite(parsedAge)
    ? Math.min(120, Math.max(13, parsedAge))
    : 18;
  const completeAddress = data.completeAddress.trim();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const mobileNumber = phoneCheck.valid
    ? phoneCheck.normalized
    : data.mobileNumber.trim();

  const preCheck = await checkAccountLoginModeAsync(normalizedEmail);
  if (preCheck.exists) {
    return {
      success: false,
      error:
        preCheck.role === "owner_manager"
          ? "This Gmail address is registered to an Owner account."
          : preCheck.role === "customer"
          ? "This Gmail address is registered to a Customer account."
          : "This Gmail address is already registered to a Staff account. Please sign in instead.",
    };
  }

  const edgeRes = await registerStaffViaEdgeOtp({
    email: normalizedEmail,
    password: data.password,
    fullName,
    age: safeAge,
    completeAddress,
    mobileNumber,
  });

  if (!edgeRes.success) {
    return {
      success: false,
      otpMeta: edgeRes,
      error: edgeRes.error || "Unable to create staff account right now.",
    };
  }

  return {
    success: true,
    requiresOneTimeOtp: true,
    otpAlreadySent: Boolean(edgeRes.otpAlreadySent ?? true),
    otpMeta: edgeRes,
    email: normalizedEmail,
    staffCode: edgeRes.staffCode,
    message:
      edgeRes.notice ||
      "Staff account created! Enter the one-time 6-digit verification code sent to your Gmail to activate your Staff Account.",
  };
}

export async function registerOwnerAsync(
  data: OwnerRegistrationValues
): Promise<{
  success: boolean;
  session?: OwnerSession;
  needsEmailConfirmation?: boolean;
  message?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    if (!isDevelopmentBuild()) {
      return {
        success: false,
        error:
          "Supabase is not configured. Owner registration is unavailable in this deployment.",
      };
    }
    return { success: true, session: registerOwnerAccount(data) };
  }

  const normalizedEmail = data.email.trim().toLowerCase();
  const ownerName = data.ownerName.trim();
  const phoneCheck = validatePhMobileNumber(data.mobileNumber || "", false);
  const mobileNumber = phoneCheck.valid ? phoneCheck.normalized : "";
  const preferred2faMethod: OtpChannel = "gmail";

  const { data: authData, error } = await supabase.auth.signUp({
    email: normalizedEmail,
    password: data.password,
    options: {
      emailRedirectTo: getAuthRedirectUrl("owner_register"),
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

  // When Supabase Confirm Email is enabled, wait for the owner to click the confirmation email link
  if (!authData.session) {
    return {
      success: true,
      needsEmailConfirmation: true,
      message:
        "Owner account created! Please check your Gmail inbox (or spam folder) and click the confirmation link to activate your account, then sign in with your password.",
    };
  }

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

/**
 * Updates the owner's password after they have clicked the Supabase Password
 * Recovery Magic Link (which creates an active recovery session).
 */
export async function completePasswordRecoveryAsync(
  newPassword: string,
  confirmPassword: string
): Promise<{
  success: boolean;
  message?: string;
  error?: string;
}> {
  if (!newPassword || newPassword.length < 8) {
    return {
      success: false,
      error: "New password must be at least 8 characters long.",
    };
  }
  if (newPassword !== confirmPassword) {
    return {
      success: false,
      error: "Passwords do not match.",
    };
  }

  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase authentication is not configured.",
    };
  }

  const { data: sessData } = await supabase.auth.getSession();
  if (!sessData.session?.user) {
    return {
      success: false,
      error:
        "Your password recovery link has expired or was already used. Please request a fresh password reset link.",
    };
  }

  const { error } = await supabase.auth.updateUser({
    password: newPassword,
  });

  if (error) {
    return {
      success: false,
      error: error.message || "Unable to update owner password.",
    };
  }

  await supabase.auth.signOut({ scope: "local" });
  clearOwnerSession();

  return {
    success: true,
    message:
      "Owner password updated successfully! You can now sign in with your new password.",
  };
}

export async function hydrateOwnerSessionAsync(): Promise<OwnerSession | null> {
  if (!isSupabaseConfigured() || !supabase) {
    return isDevelopmentBuild() ? getOwnerSession() : null;
  }

  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.user) {
    clearOwnerSession();
    return null;
  }

  let session: OwnerSession;
  try {
    session = await resolveSupabaseUserSession(data.session.user);
  } catch {
    await supabase.auth.signOut({ scope: "local" });
    clearOwnerSession();
    return null;
  }
  if (session.role === "customer") {
    const { data: verifyRow } = await supabase
      .from("customers")
      .select("is_verified")
      .eq("auth_user_id", data.session.user.id)
      .maybeSingle();
    if (verifyRow && verifyRow.is_verified === false) {
      await supabase.auth.signOut({ scope: "local" });
      clearOwnerSession();
      return null;
    }
  } else if (session.role === "staff") {
    const { data: verifyStaff } = await supabase
      .from("staff_members")
      .select("is_verified, account_status")
      .eq("auth_user_id", data.session.user.id)
      .maybeSingle();
    if (
      verifyStaff &&
      (verifyStaff.is_verified === false ||
        verifyStaff.account_status !== "Active")
    ) {
      await supabase.auth.signOut({ scope: "local" });
      clearOwnerSession();
      return null;
    }
  }

  saveOwnerSession(session);
  return session;
}

/**
 * Re-verifies the signed-in owner's password for restricted dashboard actions
 * (works even when Supabase Magic Link is disabled).
 */
export async function verifyOwnerPasswordAsync(
  email: string,
  password: string
): Promise<{ valid: boolean; error?: string }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !password) {
    return { valid: false, error: "Please enter your owner password." };
  }

  if (!isSupabaseConfigured() || !supabase) {
    if (!isDevelopmentBuild()) {
      return {
        valid: false,
        error:
          "Supabase is not configured. Owner password verification is unavailable.",
      };
    }
    const check = verifyOwnerCredentials({
      email: cleanEmail,
      password,
      rememberMe: false,
    });
    return check.authenticated
      ? { valid: true }
      : { valid: false, error: "Incorrect owner password. Please try again." };
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: cleanEmail,
    password,
  });
  if (error || !data.user) {
    return {
      valid: false,
      error: /invalid\s+login\s+credentials/i.test(error?.message || "")
        ? "Incorrect owner password. Please try again."
        : error?.message || "Unable to verify owner password.",
    };
  }
  return { valid: true };
}

export async function signOutOwnerAsync(): Promise<void> {
  const current = getOwnerSession();
  if (
    current?.authMode !== "local_prototype" &&
    isSupabaseConfigured() &&
    supabase
  ) {
    await supabase.auth.signOut();
  }
  clearOwnerSession();
  clearLogin2FAVerified();
}
