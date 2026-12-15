// ============================================================================
// JM MAKER SPORTSWEAR — UNIFIED PORTAL AUTHENTICATION CONTROLLER
//
// Features:
//   1. Customer Login Tab:
//      - Direct Customer Gmail + Password Sign-In via Supabase Auth (once verified).
//      - Create Customer Account Modal (Full Name, Age, Phone Number, Complete
//        Address, Gmail, Password) stored in Supabase Auth + public.customers.
//      - ONE-TIME-ONLY Customer Account Verification via 6-digit Gmail SMTP OTP
//        (`auth-otp` Edge Function + `trg_mark_customer_verified_on_otp`).
//        Returning verified customers sign in directly without OTP.
//   2. Owner Login Tab (Strictly Separated — No Public Registration):
//      - Two-Step Owner Authentication: Step 1 6-Digit Gmail SMTP OTP Gatekeeper
//        (progressive 3m/5m/8m expiry, 5-request / 10-min cooldown) -> Step 2
//        Owner Password + atomic 3-slot concurrent session guard.
//   3. Shared Forgot Password Recovery Modal:
//      - 6-Digit Gmail SMTP Reset OTP -> Set New Password.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  fetchAuthLimitStatus,
  formatDurationCompact,
  MAX_OTP_REQUESTS,
  recordAuthAttemptOutcome,
} from "../services/authRateLimitService";
import {
  checkAccountLoginModeAsync,
  clearOwnerSession,
  completePasswordRecoveryAsync,
  evaluatePasswordStrength,
  getRememberedEmail,
  hydrateOwnerSessionAsync,
  isAnyAccountAuthenticated,
  isCustomerSession,
  isOwnerManager,
  isStaffSession,
  registerCustomerAsync,
  registerStaffAsync,
  saveOwnerSession,
  saveRememberedEmail,
  signInOwnerAsync,
  signOutOwnerAsync,
  validateCustomerRegistration,
  validateLoginForm,
  validateStaffRegistration,
} from "../services/authService";
import {
  sendLoginEmailOtp,
  sendRecoveryEmailOtp,
  verifyLoginEmailOtp,
  verifyRecoveryEmailOtp,
} from "../services/emailOtpService";
import {
  getOwner2FASettings,
  markLogin2FAVerified,
  saveOwner2FASettings,
} from "../services/otpService";
import { claimActiveSessionAsync } from "../services/sessionLimitService";
import {
  appendAuditLog,
  loadSystemState,
  saveSystemState,
} from "../store/systemStore";
import type {
  CustomerRegistrationValues,
  LoginFormValues,
  OwnerSession,
  StaffRegistrationValues,
} from "../types/auth.types";
import { formatTimeNow } from "../utils/formatters";
import { bindLivePhMobileValidation } from "../utils/phoneValidation";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface LoginControllerCallbacks {
  onAuthenticated: (session: OwnerSession) => void;
}

export interface LoginControllerAPI {
  resetToSignInMode: () => void;
  showStatusMessage: (message: string, type: "error" | "success") => void;
}

interface OtpGridHandle {
  getCode: () => string;
  clear: () => void;
  focusFirst: () => void;
}

function bindPasswordToggle(
  inputEl: HTMLInputElement | null,
  btnEl: HTMLButtonElement | null
): void {
  if (!inputEl || !btnEl) return;
  btnEl.addEventListener("click", () => {
    const isPassword = inputEl.type === "password";
    inputEl.type = isPassword ? "text" : "password";
    btnEl.textContent = isPassword ? "Hide" : "Show";
    btnEl.setAttribute(
      "aria-label",
      isPassword ? "Hide password" : "Show password"
    );
  });
}

function bindCapsLockIndicator(
  inputEl: HTMLInputElement | null,
  warningEl: HTMLElement | null
): void {
  if (!inputEl || !warningEl) return;
  const handler = (event: KeyboardEvent): void => {
    if (typeof event.getModifierState === "function") {
      warningEl.hidden = !event.getModifierState("CapsLock");
    }
  };
  inputEl.addEventListener("keydown", handler);
  inputEl.addEventListener("keyup", handler);
  inputEl.addEventListener("blur", () => {
    warningEl.hidden = true;
  });
}

function bindSixDigitOtpGrid(
  gridEl: HTMLElement | null,
  onChange: (code: string) => void
): OtpGridHandle {
  const boxes = gridEl
    ? Array.from(gridEl.querySelectorAll<HTMLInputElement>(".otp-digit-input"))
    : [];

  const syncState = (): void => {
    boxes.forEach((b) => {
      b.classList.toggle("has-digit", b.value.length === 1);
    });
    onChange(boxes.map((b) => b.value).join(""));
  };

  const fillFromString = (raw: string, startIdx = 0): void => {
    const digits = raw.replace(/\D/g, "").slice(0, boxes.length - startIdx);
    if (!digits) return;
    for (let i = 0; i < digits.length; i += 1) {
      boxes[startIdx + i].value = digits[i];
    }
    const nextIdx = Math.min(boxes.length - 1, startIdx + digits.length);
    boxes[nextIdx]?.focus();
    boxes[nextIdx]?.select();
    syncState();
  };

  boxes.forEach((box, idx) => {
    box.addEventListener("input", () => {
      const digits = box.value.replace(/\D/g, "");
      if (digits.length > 1) {
        fillFromString(digits, idx);
        return;
      }
      box.value = digits;
      syncState();
      if (digits.length === 1 && idx < boxes.length - 1) {
        boxes[idx + 1].focus();
        boxes[idx + 1].select();
      }
    });

    box.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Backspace") {
        if (box.value) {
          box.value = "";
          syncState();
        } else if (idx > 0) {
          boxes[idx - 1].value = "";
          boxes[idx - 1].focus();
          syncState();
        }
        e.preventDefault();
      } else if (e.key === "ArrowLeft" && idx > 0) {
        boxes[idx - 1].focus();
        e.preventDefault();
      } else if (e.key === "ArrowRight" && idx < boxes.length - 1) {
        boxes[idx + 1].focus();
        e.preventDefault();
      }
    });

    box.addEventListener("paste", (e: ClipboardEvent) => {
      const pasted = e.clipboardData?.getData("text") || "";
      const digits = pasted.replace(/\D/g, "");
      if (!digits) return;
      e.preventDefault();
      fillFromString(digits, digits.length >= boxes.length ? 0 : idx);
    });

    box.addEventListener("focus", () => {
      box.select();
    });
  });

  return {
    getCode: () => boxes.map((b) => b.value.replace(/\D/g, "")).join(""),
    clear: () => {
      boxes.forEach((b) => {
        b.value = "";
        b.classList.remove("has-digit");
      });
      onChange("");
    },
    focusFirst: () => {
      boxes[0]?.focus();
    },
  };
}

export function initLoginController(
  callbacks: LoginControllerCallbacks
): LoginControllerAPI {
  // ---------------- Root & Role Switcher ----------------
  const authView = document.querySelector<HTMLDivElement>("#authView");
  const loginCard = document.querySelector<HTMLDivElement>(".login-card");
  const statusBanner = document.querySelector<HTMLDivElement>("#statusBanner");

  const tabCustomerLogin =
    document.querySelector<HTMLButtonElement>("#tabCustomerLogin");
  const tabOwnerLogin =
    document.querySelector<HTMLButtonElement>("#tabOwnerLogin");
  const customerAuthSection = document.querySelector<HTMLDivElement>(
    "#customerAuthSection"
  );
  const ownerAuthSection =
    document.querySelector<HTMLDivElement>("#ownerAuthSection");

  // ---------------- TAB 1: Customer Sign-In & One-Time OTP ----------------
  const customerLoginForm =
    document.querySelector<HTMLFormElement>("#customerLoginForm");
  const custEmailInput =
    document.querySelector<HTMLInputElement>("#custEmailInput");
  const custEmailError =
    document.querySelector<HTMLSpanElement>("#custEmailError");
  const custPasswordInput =
    document.querySelector<HTMLInputElement>("#custPasswordInput");
  const toggleCustPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleCustPasswordBtn"
  );
  const custCapsLockWarning = document.querySelector<HTMLSpanElement>(
    "#custCapsLockWarning"
  );
  const custPasswordError =
    document.querySelector<HTMLSpanElement>("#custPasswordError");
  const custForgotPasswordLink = document.querySelector<HTMLAnchorElement>(
    "#custForgotPasswordLink"
  );
  const custSignInBtn =
    document.querySelector<HTMLButtonElement>("#custSignInBtn");
  const openCreateCustomerBtn = document.querySelector<HTMLButtonElement>(
    "#openCreateCustomerBtn"
  );

  const customerOtpVerifyForm = document.querySelector<HTMLFormElement>(
    "#customerOtpVerifyForm"
  );
  const custOtpEmailInput =
    document.querySelector<HTMLInputElement>("#custOtpEmailInput");
  const custOtpEmailError =
    document.querySelector<HTMLSpanElement>("#custOtpEmailError");
  const backToCustomerSignInLink = document.querySelector<HTMLAnchorElement>(
    "#backToCustomerSignInLink"
  );
  const sendCustOtpBtn =
    document.querySelector<HTMLButtonElement>("#sendCustOtpBtn");
  const custOtpCooldownNote = document.querySelector<HTMLDivElement>(
    "#custOtpCooldownNote"
  );
  const custOtpDigitsGrid =
    document.querySelector<HTMLDivElement>("#custOtpDigitsGrid");
  const custOtpExpiryBadge = document.querySelector<HTMLSpanElement>(
    "#custOtpExpiryBadge"
  );
  const custOtpCodeError =
    document.querySelector<HTMLSpanElement>("#custOtpCodeError");
  const verifyCustOtpBtn =
    document.querySelector<HTMLButtonElement>("#verifyCustOtpBtn");

  // ---------------- Create Customer Account Modal ----------------
  const createCustomerModal = document.querySelector<HTMLDivElement>(
    "#createCustomerModal"
  );
  const createCustomerModalCard =
    createCustomerModal?.querySelector<HTMLDivElement>(".modal-card") || null;
  const closeCreateModalBtn = document.querySelector<HTMLButtonElement>(
    "#closeCreateModalBtn"
  );
  const registerCustomerForm = document.querySelector<HTMLFormElement>(
    "#registerCustomerForm"
  );
  const regCustNameInput =
    document.querySelector<HTMLInputElement>("#regCustName");
  const regCustAgeInput =
    document.querySelector<HTMLInputElement>("#regCustAge");
  const regCustMobileInput =
    document.querySelector<HTMLInputElement>("#regCustMobile");
  const regCustAddressInput =
    document.querySelector<HTMLInputElement>("#regCustAddress");
  const regCustEmailInput =
    document.querySelector<HTMLInputElement>("#regCustEmail");
  const regCustPasswordInput =
    document.querySelector<HTMLInputElement>("#regCustPassword");
  const toggleRegCustPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleRegCustPasswordBtn"
  );
  const custPasswordStrengthBox = document.querySelector<HTMLDivElement>(
    "#custPasswordStrengthBox"
  );
  const custPasswordStrengthText = document.querySelector<HTMLSpanElement>(
    "#custPasswordStrengthText"
  );
  const regCustNameError =
    document.querySelector<HTMLSpanElement>("#regCustNameError");
  const regCustAgeError =
    document.querySelector<HTMLSpanElement>("#regCustAgeError");
  const regCustMobileError =
    document.querySelector<HTMLSpanElement>("#regCustMobileError");
  const regCustAddressError =
    document.querySelector<HTMLSpanElement>("#regCustAddressError");
  const regCustEmailError =
    document.querySelector<HTMLSpanElement>("#regCustEmailError");
  const regCustPasswordError = document.querySelector<HTMLSpanElement>(
    "#regCustPasswordError"
  );
  const createAccountStatus = document.querySelector<HTMLDivElement>(
    "#createAccountStatus"
  );
  const registerCustomerBtn = document.querySelector<HTMLButtonElement>(
    "#registerCustomerBtn"
  );

  // ---------------- TAB 2: Owner Two-Step Auth & Dedicated Staff Login ----------------
  const subTabOwnerAccess = document.querySelector<HTMLButtonElement>(
    "#subTabOwnerAccess"
  );
  const subTabStaffAccess = document.querySelector<HTMLButtonElement>(
    "#subTabStaffAccess"
  );
  const ownerTwoStepWrap =
    document.querySelector<HTMLDivElement>("#ownerTwoStepWrap");
  const staffAuthWrap =
    document.querySelector<HTMLDivElement>("#staffAuthWrap");
  const staffLoginForm =
    document.querySelector<HTMLFormElement>("#staffLoginForm");
  const staffEmailInput =
    document.querySelector<HTMLInputElement>("#staffEmailInput");
  const staffEmailError =
    document.querySelector<HTMLSpanElement>("#staffEmailError");
  const staffPasswordInput =
    document.querySelector<HTMLInputElement>("#staffPasswordInput");
  const toggleStaffPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleStaffPasswordBtn"
  );
  const staffCapsLockWarning = document.querySelector<HTMLSpanElement>(
    "#staffCapsLockWarning"
  );
  const staffPasswordError =
    document.querySelector<HTMLSpanElement>("#staffPasswordError");
  const staffForgotPasswordLink = document.querySelector<HTMLAnchorElement>(
    "#staffForgotPasswordLink"
  );
  const staffSignInBtn =
    document.querySelector<HTMLButtonElement>("#staffSignInBtn");
  const openCreateStaffBtn = document.querySelector<HTMLButtonElement>(
    "#openCreateStaffBtn"
  );

  const staffOtpVerifyForm = document.querySelector<HTMLFormElement>(
    "#staffOtpVerifyForm"
  );
  const staffOtpEmailInput = document.querySelector<HTMLInputElement>(
    "#staffOtpEmailInput"
  );
  const staffOtpEmailError = document.querySelector<HTMLSpanElement>(
    "#staffOtpEmailError"
  );
  const backToStaffSignInLink = document.querySelector<HTMLAnchorElement>(
    "#backToStaffSignInLink"
  );
  const sendStaffOtpBtn =
    document.querySelector<HTMLButtonElement>("#sendStaffOtpBtn");
  const staffOtpCooldownNote = document.querySelector<HTMLDivElement>(
    "#staffOtpCooldownNote"
  );
  const staffOtpDigitsGrid = document.querySelector<HTMLDivElement>(
    "#staffOtpDigitsGrid"
  );
  const staffOtpExpiryBadge = document.querySelector<HTMLSpanElement>(
    "#staffOtpExpiryBadge"
  );
  const staffOtpCodeError =
    document.querySelector<HTMLSpanElement>("#staffOtpCodeError");
  const verifyStaffOtpBtn =
    document.querySelector<HTMLButtonElement>("#verifyStaffOtpBtn");

  // ---------------- Create Staff Account Modal ----------------
  const createStaffModal =
    document.querySelector<HTMLDivElement>("#createStaffModal");
  const createStaffModalCard =
    createStaffModal?.querySelector<HTMLDivElement>(".modal-card") || null;
  const closeCreateStaffModalBtn = document.querySelector<HTMLButtonElement>(
    "#closeCreateStaffModalBtn"
  );
  const registerStaffForm =
    document.querySelector<HTMLFormElement>("#registerStaffForm");
  const regStaffNameInput =
    document.querySelector<HTMLInputElement>("#regStaffName");
  const regStaffAgeInput =
    document.querySelector<HTMLInputElement>("#regStaffAge");
  const regStaffMobileInput =
    document.querySelector<HTMLInputElement>("#regStaffMobile");
  const regStaffAddressInput =
    document.querySelector<HTMLInputElement>("#regStaffAddress");
  const regStaffEmailInput =
    document.querySelector<HTMLInputElement>("#regStaffEmail");
  const regStaffPasswordInput =
    document.querySelector<HTMLInputElement>("#regStaffPassword");
  const toggleRegStaffPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleRegStaffPasswordBtn"
  );
  const staffPasswordStrengthBox = document.querySelector<HTMLDivElement>(
    "#staffPasswordStrengthBox"
  );
  const staffPasswordStrengthText = document.querySelector<HTMLSpanElement>(
    "#staffPasswordStrengthText"
  );
  const regStaffNameError =
    document.querySelector<HTMLSpanElement>("#regStaffNameError");
  const regStaffAgeError =
    document.querySelector<HTMLSpanElement>("#regStaffAgeError");
  const regStaffMobileError = document.querySelector<HTMLSpanElement>(
    "#regStaffMobileError"
  );
  const regStaffAddressError = document.querySelector<HTMLSpanElement>(
    "#regStaffAddressError"
  );
  const regStaffEmailError =
    document.querySelector<HTMLSpanElement>("#regStaffEmailError");
  const regStaffPasswordError = document.querySelector<HTMLSpanElement>(
    "#regStaffPasswordError"
  );
  const createStaffStatus =
    document.querySelector<HTMLDivElement>("#createStaffStatus");
  const registerStaffBtn =
    document.querySelector<HTMLButtonElement>("#registerStaffBtn");

  const otpLoginForm =
    document.querySelector<HTMLFormElement>("#otpLoginForm");
  const otpEmailInput = document.querySelector<HTMLInputElement>("#otpEmail");
  const otpEmailError =
    document.querySelector<HTMLSpanElement>("#otpEmailError");
  const sendLoginOtpBtn =
    document.querySelector<HTMLButtonElement>("#sendLoginOtpBtn");
  const otpCooldownNote =
    document.querySelector<HTMLDivElement>("#otpCooldownNote");
  const loginOtpDigitsGrid = document.querySelector<HTMLDivElement>(
    "#loginOtpDigitsGrid"
  );
  const loginOtpExpiryBadge = document.querySelector<HTMLSpanElement>(
    "#loginOtpExpiryBadge"
  );
  const otpCodeError = document.querySelector<HTMLSpanElement>("#otpCodeError");
  const verifyLoginOtpBtn =
    document.querySelector<HTMLButtonElement>("#verifyLoginOtpBtn");
  const verifyLoginOtpBtnText =
    verifyLoginOtpBtn?.querySelector<HTMLSpanElement>(".btn-text");

  const loginForm = document.querySelector<HTMLFormElement>("#loginForm");
  const emailInput = document.querySelector<HTMLInputElement>("#email");
  const changeEmailLink =
    document.querySelector<HTMLAnchorElement>("#changeEmailLink");
  const passwordInput = document.querySelector<HTMLInputElement>("#password");
  const rememberMeCheckbox =
    document.querySelector<HTMLInputElement>("#rememberMe");
  const togglePasswordBtn =
    document.querySelector<HTMLButtonElement>("#togglePasswordBtn");
  const capsLockWarning =
    document.querySelector<HTMLSpanElement>("#capsLockWarning");
  const emailError = document.querySelector<HTMLSpanElement>("#emailError");
  const passwordError =
    document.querySelector<HTMLSpanElement>("#passwordError");
  const loginBtn = document.querySelector<HTMLButtonElement>("#loginBtn");
  const loginBtnText = loginBtn?.querySelector<HTMLSpanElement>(".btn-text");

  // ---------------- Forgot Password Modal (6-Digit OTP) ----------------
  const forgotPasswordLink = document.querySelector<HTMLAnchorElement>(
    "#forgotPasswordLink"
  );
  const forgotPasswordOtpLink = document.querySelector<HTMLAnchorElement>(
    "#forgotPasswordOtpLink"
  );
  const forgotModal = document.querySelector<HTMLDivElement>("#forgotModal");
  const forgotModalTitle =
    document.querySelector<HTMLHeadingElement>("#forgotModalTitle");
  const closeForgotModalBtn = document.querySelector<HTMLButtonElement>(
    "#closeForgotModalBtn"
  );
  const cancelForgotBtn =
    document.querySelector<HTMLButtonElement>("#cancelForgotBtn");
  const forgotForm = document.querySelector<HTMLFormElement>("#forgotForm");
  const recoveryEmailInput =
    document.querySelector<HTMLInputElement>("#recoveryEmail");
  const recoveryError =
    document.querySelector<HTMLSpanElement>("#recoveryError");
  const recoverySuccess =
    document.querySelector<HTMLDivElement>("#recoverySuccess");
  const recoveryCooldownNote = document.querySelector<HTMLDivElement>(
    "#recoveryCooldownNote"
  );
  const sendRecoveryBtn =
    document.querySelector<HTMLButtonElement>("#sendRecoveryBtn");
  const recOtpDigitsGrid =
    document.querySelector<HTMLDivElement>("#recOtpDigitsGrid");
  const recOtpExpiryBadge =
    document.querySelector<HTMLSpanElement>("#recOtpExpiryBadge");
  const recoveryCodeError =
    document.querySelector<HTMLSpanElement>("#recoveryCodeError");
  const verifyRecoveryOtpBtn = document.querySelector<HTMLButtonElement>(
    "#verifyRecoveryOtpBtn"
  );

  const completeRecoveryForm = document.querySelector<HTMLFormElement>(
    "#completeRecoveryForm"
  );
  const recoveryNewPasswordInput = document.querySelector<HTMLInputElement>(
    "#recoveryNewPassword"
  );
  const recoveryConfirmPasswordInput = document.querySelector<HTMLInputElement>(
    "#recoveryConfirmPassword"
  );
  const toggleRecoveryPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleRecoveryPasswordBtn"
  );
  const recoveryNewPasswordError = document.querySelector<HTMLSpanElement>(
    "#recoveryNewPasswordError"
  );
  const recoveryConfirmPasswordError = document.querySelector<HTMLSpanElement>(
    "#recoveryConfirmPasswordError"
  );
  const completeRecoverySuccess = document.querySelector<HTMLDivElement>(
    "#completeRecoverySuccess"
  );
  const cancelCompleteRecoveryBtn = document.querySelector<HTMLButtonElement>(
    "#cancelCompleteRecoveryBtn"
  );
  const updatePasswordBtn =
    document.querySelector<HTMLButtonElement>("#updatePasswordBtn");

  // ---------------- Controller State ----------------
  type ActiveLoginTab = "customer" | "owner";
  let activeTab: ActiveLoginTab = "customer";
  let storeSubMode: "owner" | "staff" = "owner";
  let customerSubView: "signin" | "otp" = "signin";
  let pendingCustomerEmail = "";
  let pendingCustomerPassword = "";

  let staffSubView: "signin" | "otp" = "signin";
  let pendingStaffEmail = "";
  let pendingStaffPassword = "";

  let ownerAuthStep: "otp" | "password" = "otp";
  let verifiedStep1Email: string | null = null;
  let loginOtpCooldownEmail = "";
  let isAuthLockedOut = false;
  let lockoutTimerId: number | null = null;
  let ownerOtpExpiryTimerId: number | null = null;
  let custOtpExpiryTimerId: number | null = null;
  let staffOtpExpiryTimerId: number | null = null;
  let recOtpExpiryTimerId: number | null = null;

  bindLivePhMobileValidation(regCustMobileInput, regCustMobileError, true);
  bindLivePhMobileValidation(regStaffMobileInput, regStaffMobileError, true);
  bindPasswordToggle(custPasswordInput, toggleCustPasswordBtn);
  bindPasswordToggle(regCustPasswordInput, toggleRegCustPasswordBtn);
  bindPasswordToggle(regStaffPasswordInput, toggleRegStaffPasswordBtn);
  bindPasswordToggle(passwordInput, togglePasswordBtn);
  bindPasswordToggle(staffPasswordInput, toggleStaffPasswordBtn);
  bindPasswordToggle(recoveryNewPasswordInput, toggleRecoveryPasswordBtn);
  bindCapsLockIndicator(custPasswordInput, custCapsLockWarning);
  bindCapsLockIndicator(passwordInput, capsLockWarning);
  bindCapsLockIndicator(staffPasswordInput, staffCapsLockWarning);

  const custOtpGrid = bindSixDigitOtpGrid(custOtpDigitsGrid, (code) => {
    if (custOtpCodeError) custOtpCodeError.textContent = "";
    if (verifyCustOtpBtn && !isAuthLockedOut) {
      verifyCustOtpBtn.disabled = code.length !== 6;
    }
  });

  const staffOtpGrid = bindSixDigitOtpGrid(staffOtpDigitsGrid, (code) => {
    if (staffOtpCodeError) staffOtpCodeError.textContent = "";
    if (verifyStaffOtpBtn && !isAuthLockedOut) {
      verifyStaffOtpBtn.disabled = code.length !== 6;
    }
  });

  const loginOtpGrid = bindSixDigitOtpGrid(loginOtpDigitsGrid, (code) => {
    if (otpCodeError) otpCodeError.textContent = "";
    if (verifyLoginOtpBtn && !isAuthLockedOut) {
      verifyLoginOtpBtn.disabled = code.length !== 6;
    }
  });

  const recOtpGrid = bindSixDigitOtpGrid(recOtpDigitsGrid, (code) => {
    if (recoveryCodeError) recoveryCodeError.textContent = "";
    if (verifyRecoveryOtpBtn) {
      verifyRecoveryOtpBtn.disabled = code.length !== 6;
    }
  });

  // ---------------- UI Helpers ----------------
  function showStatusMessage(message: string, type: "error" | "success"): void {
    if (!statusBanner) return;
    statusBanner.textContent = message;
    statusBanner.className = `status-banner status-${type}`;
    statusBanner.hidden = false;
  }

  function hideStatusBanner(): void {
    if (statusBanner) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
    }
  }

  function clearErrors(): void {
    [
      custEmailError,
      custPasswordError,
      custOtpEmailError,
      custOtpCodeError,
      regCustNameError,
      regCustAgeError,
      regCustMobileError,
      regCustAddressError,
      regCustEmailError,
      regCustPasswordError,
      otpEmailError,
      otpCodeError,
      emailError,
      passwordError,
      staffEmailError,
      staffPasswordError,
      staffOtpEmailError,
      staffOtpCodeError,
      regStaffNameError,
      regStaffAgeError,
      regStaffMobileError,
      regStaffAddressError,
      regStaffEmailError,
      regStaffPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
    if (createAccountStatus) {
      createAccountStatus.hidden = true;
      createAccountStatus.textContent = "";
    }
    if (createStaffStatus) {
      createStaffStatus.hidden = true;
      createStaffStatus.textContent = "";
    }
    hideStatusBanner();
  }

  function shakeEl(el: HTMLElement | null): void {
    if (!el) return;
    el.classList.remove("shake-error");
    void el.offsetWidth;
    el.classList.add("shake-error");
  }

  function setButtonLoading(
    btn: HTMLButtonElement | null,
    isLoading: boolean,
    loadingLabel: string,
    defaultLabel: string
  ): void {
    if (!btn) return;
    btn.disabled = isLoading;
    btn.classList.toggle("is-loading", isLoading);
    const labelSpan = btn.querySelector<HTMLSpanElement>(".btn-text");
    if (labelSpan) labelSpan.textContent = isLoading ? loadingLabel : defaultLabel;
    else btn.textContent = isLoading ? loadingLabel : defaultLabel;
  }

  function stopExpiryBadge(kind: "owner" | "customer" | "staff" | "recovery"): void {
    if (kind === "owner") {
      if (ownerOtpExpiryTimerId !== null) {
        window.clearInterval(ownerOtpExpiryTimerId);
        ownerOtpExpiryTimerId = null;
      }
      if (loginOtpExpiryBadge) {
        loginOtpExpiryBadge.hidden = true;
        loginOtpExpiryBadge.classList.remove("is-expired");
      }
    } else if (kind === "customer") {
      if (custOtpExpiryTimerId !== null) {
        window.clearInterval(custOtpExpiryTimerId);
        custOtpExpiryTimerId = null;
      }
      if (custOtpExpiryBadge) {
        custOtpExpiryBadge.hidden = true;
        custOtpExpiryBadge.classList.remove("is-expired");
      }
    } else if (kind === "staff") {
      if (staffOtpExpiryTimerId !== null) {
        window.clearInterval(staffOtpExpiryTimerId);
        staffOtpExpiryTimerId = null;
      }
      if (staffOtpExpiryBadge) {
        staffOtpExpiryBadge.hidden = true;
        staffOtpExpiryBadge.classList.remove("is-expired");
      }
    } else {
      if (recOtpExpiryTimerId !== null) {
        window.clearInterval(recOtpExpiryTimerId);
        recOtpExpiryTimerId = null;
      }
      if (recOtpExpiryBadge) {
        recOtpExpiryBadge.hidden = true;
        recOtpExpiryBadge.classList.remove("is-expired");
      }
    }
  }

  function startCodeExpiryBadge(
    badgeEl: HTMLSpanElement | null,
    expiresAtIso: string | undefined,
    fallbackSeconds: number,
    kind: "owner" | "customer" | "staff" | "recovery"
  ): void {
    stopExpiryBadge(kind);
    if (!badgeEl) return;

    const expMs = expiresAtIso
      ? new Date(expiresAtIso).getTime()
      : Date.now() + fallbackSeconds * 1000;

    const tick = (): void => {
      const rem = Math.max(0, Math.ceil((expMs - Date.now()) / 1000));
      badgeEl.hidden = false;
      if (rem <= 0) {
        badgeEl.textContent = "Code expired";
        badgeEl.classList.add("is-expired");
        if (kind === "owner" && ownerOtpExpiryTimerId !== null) {
          window.clearInterval(ownerOtpExpiryTimerId);
          ownerOtpExpiryTimerId = null;
        } else if (kind === "customer" && custOtpExpiryTimerId !== null) {
          window.clearInterval(custOtpExpiryTimerId);
          custOtpExpiryTimerId = null;
        } else if (kind === "staff" && staffOtpExpiryTimerId !== null) {
          window.clearInterval(staffOtpExpiryTimerId);
          staffOtpExpiryTimerId = null;
        } else if (kind === "recovery" && recOtpExpiryTimerId !== null) {
          window.clearInterval(recOtpExpiryTimerId);
          recOtpExpiryTimerId = null;
        }
      } else {
        badgeEl.textContent = `Expires in ${formatDurationCompact(rem)}`;
        badgeEl.classList.remove("is-expired");
      }
    };

    tick();
    const timer = window.setInterval(tick, 1000);
    if (kind === "owner") ownerOtpExpiryTimerId = timer;
    else if (kind === "customer") custOtpExpiryTimerId = timer;
    else if (kind === "staff") staffOtpExpiryTimerId = timer;
    else recOtpExpiryTimerId = timer;
  }

  // ---------------- Resend Cooldown Timers ----------------
  const cooldownTimers = new Map<HTMLButtonElement, number>();

  function clearResendCooldown(
    btn: HTMLButtonElement | null,
    defaultLabel: string,
    noteEl?: HTMLElement | null
  ): void {
    if (!btn) return;
    const prev = cooldownTimers.get(btn);
    if (prev) window.clearInterval(prev);
    cooldownTimers.delete(btn);
    btn.disabled = false;
    const labelSpan = btn.querySelector<HTMLSpanElement>(".btn-text");
    if (labelSpan) labelSpan.textContent = defaultLabel;
    else btn.textContent = defaultLabel;
    if (noteEl) {
      noteEl.hidden = true;
      noteEl.textContent = "";
    }
  }

  function startResendCooldown(
    btn: HTMLButtonElement | null,
    seconds: number,
    defaultLabel: string,
    noteEl?: HTMLElement | null,
    notePrefix = "Next code resend available in"
  ): void {
    if (!btn) return;
    const prev = cooldownTimers.get(btn);
    if (prev) window.clearInterval(prev);

    let left = Math.max(0, Math.ceil(seconds));
    if (left <= 0) {
      clearResendCooldown(btn, defaultLabel, noteEl);
      return;
    }

    const labelSpan = btn.querySelector<HTMLSpanElement>(".btn-text");
    const renderTick = (): void => {
      const compact = formatDurationCompact(left);
      btn.disabled = true;
      if (labelSpan) labelSpan.textContent = `Resend Code (${compact})`;
      else btn.textContent = `Resend Code (${compact})`;
      if (noteEl) {
        noteEl.textContent = `${notePrefix} ${compact}. You can still enter your latest valid 6-digit code below if it has not expired.`;
        noteEl.hidden = false;
      }
    };

    renderTick();
    const id = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearResendCooldown(btn, defaultLabel, noteEl);
      } else {
        renderTick();
      }
    }, 1000);
    cooldownTimers.set(btn, id);
  }

  // ---------------- Progressive Lockout Timer ----------------
  function stopAuthLockoutTimer(): void {
    if (lockoutTimerId !== null) {
      window.clearInterval(lockoutTimerId);
      lockoutTimerId = null;
    }
    isAuthLockedOut = false;
    if (custSignInBtn) custSignInBtn.disabled = false;
    if (staffSignInBtn) staffSignInBtn.disabled = false;
    if (loginBtn) loginBtn.disabled = false;
    if (loginBtnText) loginBtnText.textContent = "SIGN IN";
    if (verifyLoginOtpBtn) {
      verifyLoginOtpBtn.disabled = loginOtpGrid.getCode().length !== 6;
    }
    if (verifyLoginOtpBtnText) {
      verifyLoginOtpBtnText.textContent = "Verify Email";
    }
    if (verifyCustOtpBtn) {
      verifyCustOtpBtn.disabled = custOtpGrid.getCode().length !== 6;
    }
    if (verifyStaffOtpBtn) {
      verifyStaffOtpBtn.disabled = staffOtpGrid.getCode().length !== 6;
    }
  }

  function startProgressiveLockoutCountdown(seconds: number): void {
    stopAuthLockoutTimer();
    let remaining = Math.max(1, Math.ceil(seconds));
    isAuthLockedOut = true;
    if (custSignInBtn) custSignInBtn.disabled = true;
    if (staffSignInBtn) staffSignInBtn.disabled = true;
    if (loginBtn) loginBtn.disabled = true;
    if (verifyLoginOtpBtn) verifyLoginOtpBtn.disabled = true;
    if (verifyCustOtpBtn) verifyCustOtpBtn.disabled = true;
    if (verifyStaffOtpBtn) verifyStaffOtpBtn.disabled = true;

    const renderTick = (): void => {
      const compact = formatDurationCompact(remaining);
      if (loginBtnText) loginBtnText.textContent = `Locked (${compact})`;
      if (verifyLoginOtpBtnText) {
        verifyLoginOtpBtnText.textContent = `Locked (${compact})`;
      }
      showStatusMessage(
        `Too many failed authentication attempts. Please wait ${compact} before trying again.`,
        "error"
      );
    };

    renderTick();
    lockoutTimerId = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        stopAuthLockoutTimer();
        hideStatusBanner();
      } else {
        renderTick();
      }
    }, 1000);
  }

  async function syncPersistedLimitsForEmail(
    rawEmail: string,
    options?: {
      checkLockout?: boolean;
      checkOwnerOtpCooldown?: boolean;
      checkCustomerOtpCooldown?: boolean;
      checkStaffOtpCooldown?: boolean;
      checkRecoveryCooldown?: boolean;
    }
  ): Promise<void> {
    const clean = rawEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(clean)) return;

    if (
      options?.checkLockout ||
      options?.checkOwnerOtpCooldown ||
      options?.checkCustomerOtpCooldown ||
      options?.checkStaffOtpCooldown
    ) {
      const status = await fetchAuthLimitStatus(clean, "login_otp");
      const activeLock = Math.max(
        status.signinLockedSeconds,
        status.verifyLockedSeconds
      );
      if (options?.checkLockout) {
        if (activeLock > 0) {
          startProgressiveLockoutCountdown(activeLock);
        } else if (isAuthLockedOut) {
          stopAuthLockoutTimer();
        }
      }

      if (options?.checkOwnerOtpCooldown) {
        if (status.cooldownRemainingSeconds > 0) {
          loginOtpCooldownEmail = clean;
          startResendCooldown(
            sendLoginOtpBtn,
            status.cooldownRemainingSeconds,
            "Send Verification Code",
            otpCooldownNote,
            `Maximum ${status.maxOtpRequests} OTP requests reached — 10-minute cooldown active. Next code available in`
          );
        } else {
          loginOtpCooldownEmail = "";
          clearResendCooldown(
            sendLoginOtpBtn,
            "Send Verification Code",
            otpCooldownNote
          );
          if (status.otpRequestCount > 0 && otpCooldownNote) {
            otpCooldownNote.textContent = `OTP requests used: ${status.otpRequestCount} of ${status.maxOtpRequests} (${status.otpRequestsRemaining} remaining before 10-minute cooldown • Next code valid for ${status.nextExpiryMinutes} minutes).`;
            otpCooldownNote.hidden = false;
          }
        }
      }

      if (options?.checkCustomerOtpCooldown) {
        if (status.cooldownRemainingSeconds > 0) {
          startResendCooldown(
            sendCustOtpBtn,
            status.cooldownRemainingSeconds,
            "Resend Verification Code",
            custOtpCooldownNote,
            `Maximum ${status.maxOtpRequests} OTP requests reached — 10-minute cooldown active. Next code available in`
          );
        } else {
          clearResendCooldown(
            sendCustOtpBtn,
            "Resend Verification Code",
            custOtpCooldownNote
          );
          if (status.otpRequestCount > 0 && custOtpCooldownNote) {
            custOtpCooldownNote.textContent = `OTP requests used: ${status.otpRequestCount} of ${status.maxOtpRequests} (${status.otpRequestsRemaining} remaining before 10-minute cooldown • Next code valid for ${status.nextExpiryMinutes} minutes).`;
            custOtpCooldownNote.hidden = false;
          }
        }
      }

      if (options?.checkStaffOtpCooldown) {
        if (status.cooldownRemainingSeconds > 0) {
          startResendCooldown(
            sendStaffOtpBtn,
            status.cooldownRemainingSeconds,
            "Resend Verification Code",
            staffOtpCooldownNote,
            `Maximum ${status.maxOtpRequests} OTP requests reached — 10-minute cooldown active. Next code available in`
          );
        } else {
          clearResendCooldown(
            sendStaffOtpBtn,
            "Resend Verification Code",
            staffOtpCooldownNote
          );
          if (status.otpRequestCount > 0 && staffOtpCooldownNote) {
            staffOtpCooldownNote.textContent = `OTP requests used: ${status.otpRequestCount} of ${status.maxOtpRequests} (${status.otpRequestsRemaining} remaining before 10-minute cooldown • Next code valid for ${status.nextExpiryMinutes} minutes).`;
            staffOtpCooldownNote.hidden = false;
          }
        }
      }
    }

    if (options?.checkRecoveryCooldown) {
      const recStatus = await fetchAuthLimitStatus(clean, "password_reset_otp");
      if (recStatus.cooldownRemainingSeconds > 0) {
        startResendCooldown(
          sendRecoveryBtn,
          recStatus.cooldownRemainingSeconds,
          "Send 6-Digit Reset Code",
          recoveryCooldownNote,
          `Maximum ${recStatus.maxOtpRequests} reset code requests reached — 10-minute cooldown active. Next code available in`
        );
      } else {
        clearResendCooldown(
          sendRecoveryBtn,
          "Send 6-Digit Reset Code",
          recoveryCooldownNote
        );
        if (recStatus.otpRequestCount > 0 && recoveryCooldownNote) {
          recoveryCooldownNote.textContent = `Reset requests used: ${recStatus.otpRequestCount} of ${recStatus.maxOtpRequests} (${recStatus.otpRequestsRemaining} remaining before 10-minute cooldown • Next code valid for ${recStatus.nextExpiryMinutes} minutes).`;
          recoveryCooldownNote.hidden = false;
        }
      }
    }
  }

  // ---------------- Tab & Step Switching ----------------
  function setCustomerSubView(view: "signin" | "otp", email = ""): void {
    customerSubView = view;
    const isOtp = view === "otp";
    if (customerLoginForm) customerLoginForm.hidden = isOtp;
    if (customerOtpVerifyForm) customerOtpVerifyForm.hidden = !isOtp;

    if (isOtp) {
      const clean = email.trim().toLowerCase();
      if (custOtpEmailInput) custOtpEmailInput.value = clean;
      custOtpGrid.clear();
      if (clean) {
        void syncPersistedLimitsForEmail(clean, {
          checkLockout: true,
          checkCustomerOtpCooldown: true,
        });
      }
    } else {
      stopExpiryBadge("customer");
      custOtpGrid.clear();
      if (email && custEmailInput) {
        custEmailInput.value = email.trim().toLowerCase();
      }
    }
  }

  function setOwnerSignInStep(step: "otp" | "password"): void {
    const resolvedStep: "otp" | "password" =
      step === "password" && verifiedStep1Email ? "password" : "otp";
    ownerAuthStep = resolvedStep;

    const isOtp = resolvedStep === "otp";
    if (otpLoginForm) otpLoginForm.hidden = !isOtp;
    if (loginForm) loginForm.hidden = isOtp;

    if (!isOtp && verifiedStep1Email) {
      if (emailInput) {
        emailInput.value = verifiedStep1Email;
        emailInput.readOnly = true;
      }
      if (passwordInput) passwordInput.value = "";
      if (rememberMeCheckbox) {
        const saved = getRememberedEmail().trim().toLowerCase();
        rememberMeCheckbox.checked = Boolean(
          saved && saved === verifiedStep1Email
        );
      }
      void syncPersistedLimitsForEmail(verifiedStep1Email, {
        checkLockout: true,
      });
      passwordInput?.focus();
    } else {
      stopExpiryBadge("owner");
      loginOtpGrid.clear();
      if (otpEmailInput) {
        otpEmailInput.readOnly = false;
        const currentEmail = otpEmailInput.value.trim();
        if (currentEmail) {
          void syncPersistedLimitsForEmail(currentEmail, {
            checkLockout: true,
            checkOwnerOtpCooldown: true,
          });
        }
        if (activeTab === "owner") {
          otpEmailInput.focus();
        }
      }
    }
  }

  function setStaffSubView(view: "signin" | "otp", email = ""): void {
    staffSubView = view;
    const isOtp = view === "otp";
    if (staffLoginForm) staffLoginForm.hidden = isOtp;
    if (staffOtpVerifyForm) staffOtpVerifyForm.hidden = !isOtp;

    if (isOtp) {
      const clean = email.trim().toLowerCase();
      if (staffOtpEmailInput) staffOtpEmailInput.value = clean;
      staffOtpGrid.clear();
      if (clean) {
        void syncPersistedLimitsForEmail(clean, {
          checkLockout: true,
          checkStaffOtpCooldown: true,
        });
      }
    } else {
      stopExpiryBadge("staff");
      staffOtpGrid.clear();
      if (email && staffEmailInput) {
        staffEmailInput.value = email.trim().toLowerCase();
      }
    }
  }

  function setStoreSubMode(mode: "owner" | "staff"): void {
    storeSubMode = mode;
    clearErrors();
    const isOwner = mode === "owner";
    subTabOwnerAccess?.classList.toggle("is-active", isOwner);
    subTabOwnerAccess?.setAttribute("aria-pressed", String(isOwner));
    subTabStaffAccess?.classList.toggle("is-active", !isOwner);
    subTabStaffAccess?.setAttribute("aria-pressed", String(!isOwner));
    if (ownerTwoStepWrap) ownerTwoStepWrap.hidden = !isOwner;
    if (staffAuthWrap) staffAuthWrap.hidden = isOwner;

    if (!isOwner) {
      if (staffSubView === "otp") {
        staffOtpGrid.focusFirst();
      } else {
        staffEmailInput?.focus();
      }
    } else {
      setOwnerSignInStep(verifiedStep1Email ? ownerAuthStep : "otp");
    }
  }

  function setActiveTab(tab: ActiveLoginTab): void {
    activeTab = tab;
    clearErrors();

    const isCustomer = tab === "customer";
    tabCustomerLogin?.classList.toggle("is-active", isCustomer);
    tabCustomerLogin?.setAttribute("aria-selected", String(isCustomer));
    tabOwnerLogin?.classList.toggle("is-active", !isCustomer);
    tabOwnerLogin?.setAttribute("aria-selected", String(!isCustomer));

    if (customerAuthSection) customerAuthSection.hidden = !isCustomer;
    if (ownerAuthSection) ownerAuthSection.hidden = isCustomer;

    if (isCustomer) {
      if (customerSubView === "otp") {
        custOtpGrid.focusFirst();
      } else {
        custEmailInput?.focus();
      }
    } else if (storeSubMode === "staff") {
      if (ownerTwoStepWrap) ownerTwoStepWrap.hidden = true;
      if (staffAuthWrap) staffAuthWrap.hidden = false;
      if (staffSubView === "otp") {
        staffOtpGrid.focusFirst();
      } else {
        staffEmailInput?.focus();
      }
    } else {
      if (ownerTwoStepWrap) ownerTwoStepWrap.hidden = false;
      if (staffAuthWrap) staffAuthWrap.hidden = true;
      setOwnerSignInStep(verifiedStep1Email ? ownerAuthStep : "otp");
    }
  }

  tabCustomerLogin?.addEventListener("click", () => setActiveTab("customer"));
  tabOwnerLogin?.addEventListener("click", () => setActiveTab("owner"));
  subTabOwnerAccess?.addEventListener("click", () => setStoreSubMode("owner"));
  subTabStaffAccess?.addEventListener("click", () => setStoreSubMode("staff"));

  // ---------------- Create Customer Account Modal Controls ----------------
  function openCreateCustomerModal(): void {
    if (!createCustomerModal) return;
    clearErrors();
    registerCustomerForm?.reset();
    [
      regCustNameInput,
      regCustAgeInput,
      regCustMobileInput,
      regCustAddressInput,
      regCustEmailInput,
      regCustPasswordInput,
    ].forEach((input) => input?.classList.remove("input-valid", "input-error"));
    if (custPasswordStrengthBox) custPasswordStrengthBox.hidden = true;
    createCustomerModal.hidden = false;
    regCustNameInput?.focus();
  }

  function closeCreateCustomerModal(): void {
    if (createCustomerModal) createCustomerModal.hidden = true;
  }

  openCreateCustomerBtn?.addEventListener("click", openCreateCustomerModal);
  closeCreateModalBtn?.addEventListener("click", closeCreateCustomerModal);
  createCustomerModal?.addEventListener("click", (e) => {
    if (e.target === createCustomerModal) closeCreateCustomerModal();
  });

  // ---------------- Create Staff Account Modal Controls ----------------
  function openCreateStaffModal(): void {
    if (!createStaffModal) return;
    clearErrors();
    registerStaffForm?.reset();
    [
      regStaffNameInput,
      regStaffAgeInput,
      regStaffMobileInput,
      regStaffAddressInput,
      regStaffEmailInput,
      regStaffPasswordInput,
    ].forEach((input) => input?.classList.remove("input-valid", "input-error"));
    if (staffPasswordStrengthBox) staffPasswordStrengthBox.hidden = true;
    createStaffModal.hidden = false;
    regStaffNameInput?.focus();
  }

  function closeCreateStaffModal(): void {
    if (createStaffModal) createStaffModal.hidden = true;
  }

  openCreateStaffBtn?.addEventListener("click", openCreateStaffModal);
  closeCreateStaffModalBtn?.addEventListener("click", closeCreateStaffModal);
  createStaffModal?.addEventListener("click", (e) => {
    if (e.target === createStaffModal) closeCreateStaffModal();
  });

  // ---------------- Forgot Password Modal Controls ----------------
  function openForgotModal(
    mode: "request" | "complete" = "request",
    prefillEmail = ""
  ): void {
    if (!forgotModal) return;
    const saved = getOwner2FASettings();
    if (forgotModalTitle) {
      forgotModalTitle.textContent =
        mode === "complete" ? "Set New Password" : "Reset Account Password";
    }
    if (forgotForm) forgotForm.hidden = mode !== "request";
    if (completeRecoveryForm) completeRecoveryForm.hidden = mode !== "complete";

    if (recoveryEmailInput) {
      recoveryEmailInput.value =
        prefillEmail.trim() ||
        (activeTab === "customer"
          ? custEmailInput?.value.trim() || custOtpEmailInput?.value.trim() || ""
          : storeSubMode === "staff"
          ? staffEmailInput?.value.trim() || staffOtpEmailInput?.value.trim() || ""
          : verifiedStep1Email ||
            emailInput?.value.trim() ||
            otpEmailInput?.value.trim() ||
            saved.gmailAddress ||
            getRememberedEmail() ||
            "");
    }
    recOtpGrid.clear();
    if (recOtpExpiryBadge) recOtpExpiryBadge.hidden = true;
    if (recoveryNewPasswordInput) recoveryNewPasswordInput.value = "";
    if (recoveryConfirmPasswordInput) recoveryConfirmPasswordInput.value = "";
    [
      recoveryError,
      recoveryCodeError,
      recoveryNewPasswordError,
      recoveryConfirmPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
    if (recoverySuccess) recoverySuccess.hidden = true;
    if (completeRecoverySuccess) completeRecoverySuccess.hidden = true;

    forgotModal.hidden = false;
    if (mode === "complete") {
      recoveryNewPasswordInput?.focus();
    } else {
      recoveryEmailInput?.focus();
      if (recoveryEmailInput?.value) {
        void syncPersistedLimitsForEmail(recoveryEmailInput.value, {
          checkRecoveryCooldown: true,
        });
      }
    }
  }

  function closeForgotModal(): void {
    if (forgotModal) forgotModal.hidden = true;
  }

  // ---------------- Startup & Callback Inspection ----------------
  if (authView) authView.hidden = false;

  const rawHash = typeof window !== "undefined" ? window.location.hash || "" : "";
  const rawSearch =
    typeof window !== "undefined" ? window.location.search || "" : "";
  const hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
  const searchParams = new URLSearchParams(rawSearch);

  if (
    searchParams.get("tab") === "staff" ||
    rawHash.toLowerCase() === "#staff-login"
  ) {
    setActiveTab("owner");
    setStoreSubMode("staff");
  } else if (
    searchParams.get("tab") === "owner" ||
    rawHash.toLowerCase() === "#owner-login"
  ) {
    setActiveTab("owner");
    setStoreSubMode("owner");
  } else {
    setActiveTab("customer");
  }

  const callbackErrorDesc =
    hashParams.get("error_description") ||
    searchParams.get("error_description") ||
    "";
  const hasSupabaseCallback =
    typeof window !== "undefined" &&
    (Boolean(callbackErrorDesc) ||
      /access_token=|type=signup|type=recovery|type=email/i.test(rawHash) ||
      /[?&](code|token_hash)=/i.test(rawSearch));
  const sessionNoticeParam = searchParams.get("session_notice") || "";
  if (sessionNoticeParam) {
    showStatusMessage(sessionNoticeParam, "error");
    try {
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch {
      // ignore
    }
  }

  if (hasSupabaseCallback) {
    void (async () => {
      let verifiedEmail = "";
      const detectedRecovery =
        /type=recovery/i.test(rawHash) || searchParams.get("type") === "recovery";

      if (!callbackErrorDesc && isSupabaseConfigured() && supabase) {
        const { data } = await supabase.auth.getSession();
        if (data.session?.user?.email) {
          verifiedEmail = data.session.user.email.trim().toLowerCase();
        }
        if (verifiedEmail && !detectedRecovery) {
          await supabase.auth.signOut({ scope: "local" });
          clearOwnerSession();
        }
      }

      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch {
        // ignore
      }

      if (callbackErrorDesc) {
        showStatusMessage(
          "This confirmation link expired or is invalid. Verify your Gmail address using a 6-digit verification code.",
          "error"
        );
      } else if (verifiedEmail && detectedRecovery) {
        openForgotModal("complete", verifiedEmail);
      } else if (verifiedEmail) {
        showStatusMessage(
          "Email confirmed! Sign in below to continue.",
          "success"
        );
      }
    })();
  } else if (isSupabaseConfigured()) {
    void (async () => {
      const existing = await hydrateOwnerSessionAsync();
      if (isAnyAccountAuthenticated(existing) && existing) {
        if (isOwnerManager(existing)) {
          const claim = await claimActiveSessionAsync();
          if (!claim.allowed) {
            await signOutOwnerAsync();
            setActiveTab("owner");
            showStatusMessage(
              claim.error ||
                `Maximum simultaneous active users reached (${claim.activeCount}/${claim.maxAllowed}). Please try again later.`,
              "error"
            );
            return;
          }
        }
        markLogin2FAVerified(existing.email);
        callbacks.onAuthenticated(existing);
      }
    })();
  }

  // Prefill remembered Owner email
  const savedEmail = getRememberedEmail();
  if (savedEmail) {
    if (otpEmailInput && !otpEmailInput.value) otpEmailInput.value = savedEmail;
    if (rememberMeCheckbox) rememberMeCheckbox.checked = true;
  }

  // ---------------- Live Green Input Validation ----------------
  function bindEmailValidation(
    inputEl: HTMLInputElement | null,
    errorEl: HTMLElement | null,
    onValidBlur?: (clean: string) => void
  ): void {
    if (!inputEl) return;
    inputEl.addEventListener("input", () => {
      if (errorEl) errorEl.textContent = "";
      const typed = inputEl.value.trim().toLowerCase();
      const valid = EMAIL_PATTERN.test(typed);
      inputEl.classList.toggle("input-valid", valid);
      if (valid || !typed) inputEl.classList.remove("input-error");
    });
    inputEl.addEventListener("blur", () => {
      const typed = inputEl.value.trim().toLowerCase();
      if (!typed) {
        inputEl.classList.remove("input-valid", "input-error");
        return;
      }
      const valid = EMAIL_PATTERN.test(typed);
      inputEl.classList.toggle("input-valid", valid);
      inputEl.classList.toggle("input-error", !valid);
      if (valid && onValidBlur) onValidBlur(typed);
    });
  }

  bindEmailValidation(custEmailInput, custEmailError, (clean) => {
    void syncPersistedLimitsForEmail(clean, { checkLockout: true });
  });
  bindEmailValidation(staffEmailInput, staffEmailError, (clean) => {
    void syncPersistedLimitsForEmail(clean, { checkLockout: true });
  });
  bindEmailValidation(regCustEmailInput, regCustEmailError);
  bindEmailValidation(regStaffEmailInput, regStaffEmailError);
  bindEmailValidation(recoveryEmailInput, recoveryError, (clean) => {
    void syncPersistedLimitsForEmail(clean, { checkRecoveryCooldown: true });
  });

  otpEmailInput?.addEventListener("input", () => {
    if (otpEmailError) otpEmailError.textContent = "";
    const typed = otpEmailInput.value.trim().toLowerCase();
    const isValidEmail = EMAIL_PATTERN.test(typed);
    otpEmailInput.classList.toggle("input-valid", isValidEmail);
    if (isValidEmail || !typed) {
      otpEmailInput.classList.remove("input-error");
    }
    if (loginOtpCooldownEmail && typed !== loginOtpCooldownEmail) {
      loginOtpCooldownEmail = "";
      clearResendCooldown(
        sendLoginOtpBtn,
        "Send Verification Code",
        otpCooldownNote
      );
    }
  });
  otpEmailInput?.addEventListener("blur", () => {
    const typed = otpEmailInput.value.trim().toLowerCase();
    if (typed) {
      const isValidEmail = EMAIL_PATTERN.test(typed);
      otpEmailInput.classList.toggle("input-valid", isValidEmail);
      otpEmailInput.classList.toggle("input-error", !isValidEmail);
      if (isValidEmail) {
        void syncPersistedLimitsForEmail(typed, {
          checkLockout: true,
          checkOwnerOtpCooldown: true,
        });
      }
    } else {
      otpEmailInput.classList.remove("input-valid", "input-error");
    }
  });

  custPasswordInput?.addEventListener("input", () => {
    if (custPasswordError) custPasswordError.textContent = "";
    const valid = custPasswordInput.value.length >= 6;
    custPasswordInput.classList.toggle("input-valid", valid);
    if (valid || !custPasswordInput.value) {
      custPasswordInput.classList.remove("input-error");
    }
  });

  passwordInput?.addEventListener("input", () => {
    if (passwordError) passwordError.textContent = "";
    const valid = passwordInput.value.length >= 6;
    passwordInput.classList.toggle("input-valid", valid);
    if (valid || !passwordInput.value) {
      passwordInput.classList.remove("input-error");
    }
  });

  staffPasswordInput?.addEventListener("input", () => {
    if (staffPasswordError) staffPasswordError.textContent = "";
    const valid = staffPasswordInput.value.length >= 6;
    staffPasswordInput.classList.toggle("input-valid", valid);
    if (valid || !staffPasswordInput.value) {
      staffPasswordInput.classList.remove("input-error");
    }
  });

  regCustNameInput?.addEventListener("input", () => {
    if (regCustNameError) regCustNameError.textContent = "";
    const valid = regCustNameInput.value.trim().length >= 2;
    regCustNameInput.classList.toggle("input-valid", valid);
    if (valid || !regCustNameInput.value.trim()) {
      regCustNameInput.classList.remove("input-error");
    }
  });
  regCustNameInput?.addEventListener("blur", () => {
    const val = regCustNameInput.value.trim();
    const valid = val.length >= 2;
    regCustNameInput.classList.toggle("input-valid", valid);
    regCustNameInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regCustAgeInput?.addEventListener("input", () => {
    if (regCustAgeError) regCustAgeError.textContent = "";
    const raw = regCustAgeInput.value.trim();
    const num = Number.parseInt(raw, 10);
    const valid = /^\d+$/.test(raw) && num >= 13 && num <= 120;
    regCustAgeInput.classList.toggle("input-valid", valid);
    if (valid || !raw) regCustAgeInput.classList.remove("input-error");
  });
  regCustAgeInput?.addEventListener("blur", () => {
    const raw = regCustAgeInput.value.trim();
    const num = Number.parseInt(raw, 10);
    const valid = /^\d+$/.test(raw) && num >= 13 && num <= 120;
    regCustAgeInput.classList.toggle("input-valid", valid);
    regCustAgeInput.classList.toggle("input-error", raw.length > 0 && !valid);
  });

  regCustAddressInput?.addEventListener("input", () => {
    if (regCustAddressError) regCustAddressError.textContent = "";
    const valid = regCustAddressInput.value.trim().length >= 5;
    regCustAddressInput.classList.toggle("input-valid", valid);
    if (valid || !regCustAddressInput.value.trim()) {
      regCustAddressInput.classList.remove("input-error");
    }
  });
  regCustAddressInput?.addEventListener("blur", () => {
    const val = regCustAddressInput.value.trim();
    const valid = val.length >= 5;
    regCustAddressInput.classList.toggle("input-valid", valid);
    regCustAddressInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regCustPasswordInput?.addEventListener("input", () => {
    if (regCustPasswordError) regCustPasswordError.textContent = "";
    const strength = evaluatePasswordStrength(regCustPasswordInput.value);
    const strongEnough = regCustPasswordInput.value.length >= 8;
    regCustPasswordInput.classList.toggle("input-valid", strongEnough);
    if (strongEnough || !regCustPasswordInput.value) {
      regCustPasswordInput.classList.remove("input-error");
    }
    if (!custPasswordStrengthBox || !custPasswordStrengthText) return;
    if (strength.level === "empty") {
      custPasswordStrengthBox.hidden = true;
      custPasswordStrengthBox.removeAttribute("data-level");
      custPasswordStrengthText.textContent = "";
    } else {
      custPasswordStrengthBox.hidden = false;
      custPasswordStrengthBox.setAttribute("data-level", strength.level);
      custPasswordStrengthText.textContent = strength.label;
    }
  });

  regStaffNameInput?.addEventListener("input", () => {
    if (regStaffNameError) regStaffNameError.textContent = "";
    const valid = regStaffNameInput.value.trim().length >= 2;
    regStaffNameInput.classList.toggle("input-valid", valid);
    if (valid || !regStaffNameInput.value.trim()) {
      regStaffNameInput.classList.remove("input-error");
    }
  });
  regStaffNameInput?.addEventListener("blur", () => {
    const val = regStaffNameInput.value.trim();
    const valid = val.length >= 2;
    regStaffNameInput.classList.toggle("input-valid", valid);
    regStaffNameInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regStaffAgeInput?.addEventListener("input", () => {
    if (regStaffAgeError) regStaffAgeError.textContent = "";
    const raw = regStaffAgeInput.value.trim();
    const num = Number.parseInt(raw, 10);
    const valid = /^\d+$/.test(raw) && num >= 13 && num <= 120;
    regStaffAgeInput.classList.toggle("input-valid", valid);
    if (valid || !raw) regStaffAgeInput.classList.remove("input-error");
  });
  regStaffAgeInput?.addEventListener("blur", () => {
    const raw = regStaffAgeInput.value.trim();
    const num = Number.parseInt(raw, 10);
    const valid = /^\d+$/.test(raw) && num >= 13 && num <= 120;
    regStaffAgeInput.classList.toggle("input-valid", valid);
    regStaffAgeInput.classList.toggle("input-error", raw.length > 0 && !valid);
  });

  regStaffAddressInput?.addEventListener("input", () => {
    if (regStaffAddressError) regStaffAddressError.textContent = "";
    const valid = regStaffAddressInput.value.trim().length >= 5;
    regStaffAddressInput.classList.toggle("input-valid", valid);
    if (valid || !regStaffAddressInput.value.trim()) {
      regStaffAddressInput.classList.remove("input-error");
    }
  });
  regStaffAddressInput?.addEventListener("blur", () => {
    const val = regStaffAddressInput.value.trim();
    const valid = val.length >= 5;
    regStaffAddressInput.classList.toggle("input-valid", valid);
    regStaffAddressInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regStaffPasswordInput?.addEventListener("input", () => {
    if (regStaffPasswordError) regStaffPasswordError.textContent = "";
    const strength = evaluatePasswordStrength(regStaffPasswordInput.value);
    const strongEnough = regStaffPasswordInput.value.length >= 8;
    regStaffPasswordInput.classList.toggle("input-valid", strongEnough);
    if (strongEnough || !regStaffPasswordInput.value) {
      regStaffPasswordInput.classList.remove("input-error");
    }
    if (!staffPasswordStrengthBox || !staffPasswordStrengthText) return;
    if (strength.level === "empty") {
      staffPasswordStrengthBox.hidden = true;
      staffPasswordStrengthBox.removeAttribute("data-level");
      staffPasswordStrengthText.textContent = "";
    } else {
      staffPasswordStrengthBox.hidden = false;
      staffPasswordStrengthBox.setAttribute("data-level", strength.level);
      staffPasswordStrengthText.textContent = strength.label;
    }
  });

  // ==========================================================================
  // CUSTOMER TAB: ONE-TIME OTP SENDER & VERIFIER + SIGN IN + CREATE ACCOUNT
  // ==========================================================================
  async function sendCustomerOneTimeOtp(
    email: string,
    autoTriggered = false
  ): Promise<void> {
    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (custOtpEmailError) {
        custOtpEmailError.textContent = "Please enter a valid Gmail address.";
      }
      return;
    }

    setButtonLoading(
      sendCustOtpBtn,
      true,
      "Sending Code via SMTP...",
      "Resend Verification Code"
    );
    const res = await sendLoginEmailOtp(cleanEmail);
    setButtonLoading(
      sendCustOtpBtn,
      false,
      "Sending Code via SMTP...",
      "Resend Verification Code"
    );

    if (!res.success) {
      if (res.locked && res.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(res.lockedRemainingSeconds);
      } else if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          sendCustOtpBtn,
          res.cooldownRemainingSeconds,
          "Resend Verification Code",
          custOtpCooldownNote,
          `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
        );
        showStatusMessage(
          res.error ||
            `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait 10 minutes before requesting another code.`,
          "error"
        );
      } else {
        showStatusMessage(
          res.error || "Unable to send one-time verification code.",
          "error"
        );
      }
      if (!autoTriggered) shakeEl(loginCard);
      return;
    }

    custOtpGrid.clear();
    const expirySecs = res.expiresInSeconds || (res.expiryMinutes || 3) * 60;
    startCodeExpiryBadge(
      custOtpExpiryBadge,
      res.expiresAt,
      expirySecs,
      "customer"
    );

    if (res.cooldownRemainingSeconds && res.cooldownRemainingSeconds > 0) {
      startResendCooldown(
        sendCustOtpBtn,
        res.cooldownRemainingSeconds,
        "Resend Verification Code",
        custOtpCooldownNote,
        `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
      );
    } else {
      clearResendCooldown(
        sendCustOtpBtn,
        "Resend Verification Code",
        custOtpCooldownNote
      );
      if (custOtpCooldownNote) {
        const reqNum = res.requestNumber || 1;
        const maxReqs = res.maxRequests || MAX_OTP_REQUESTS;
        const rem = res.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
        const expMin = res.expiryMinutes || 3;
        custOtpCooldownNote.textContent = `One-time verification code #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
          rem === 1 ? "" : "s"
        } remaining before 10-minute cooldown.`;
        custOtpCooldownNote.hidden = false;
      }
    }

    showStatusMessage(
      autoTriggered
        ? `One-time verification code sent to ${res.maskedEmail || cleanEmail}. Enter the 6-digit code below to activate your Customer Account.`
        : res.notice ||
            `One-time verification code sent to ${res.maskedEmail || cleanEmail}.`,
      "success"
    );
    custOtpGrid.focusFirst();
  }

  sendCustOtpBtn?.addEventListener("click", () => {
    const clean = (custOtpEmailInput?.value || pendingCustomerEmail || "")
      .trim()
      .toLowerCase();
    clearErrors();
    void sendCustomerOneTimeOtp(clean, false);
  });

  backToCustomerSignInLink?.addEventListener("click", (e) => {
    e.preventDefault();
    clearErrors();
    setCustomerSubView("signin", custOtpEmailInput?.value || pendingCustomerEmail);
    custPasswordInput?.focus();
  });

  // Customer Sign In (Direct Password once one-time verification is complete)
  customerLoginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut || !custEmailInput || !custPasswordInput) return;
    clearErrors();

    const cleanEmail = custEmailInput.value.trim().toLowerCase();
    const formData: LoginFormValues = {
      email: cleanEmail,
      password: custPasswordInput.value,
      rememberMe: false,
    };

    const validation = validateLoginForm(formData);
    if (!validation.isValid) {
      if (validation.errors.email && custEmailError) {
        custEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.password && custPasswordError) {
        custPasswordError.textContent = validation.errors.password;
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(custSignInBtn, true, "Signing In...", "Log In");

    const preLimit = await fetchAuthLimitStatus(cleanEmail, "login_otp");
    const preLock = Math.max(
      preLimit.signinLockedSeconds,
      preLimit.verifyLockedSeconds
    );
    if (preLock > 0) {
      setButtonLoading(custSignInBtn, false, "Signing In...", "Log In");
      startProgressiveLockoutCountdown(preLock);
      shakeEl(loginCard);
      return;
    }

    // Strict role separation + One-Time verification check
    const loginMode = await checkAccountLoginModeAsync(cleanEmail);
    if (loginMode.exists && loginMode.role === "owner_manager") {
      setButtonLoading(custSignInBtn, false, "Signing In...", "Log In");
      showStatusMessage(
        "This Gmail address belongs to an Owner account. Please switch to the Owner Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (loginMode.exists && loginMode.role === "staff") {
      setButtonLoading(custSignInBtn, false, "Signing In...", "Log In");
      showStatusMessage(
        "This email belongs to a Staff Account. Please switch to Owner Login → Staff Account.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    if (loginMode.exists && loginMode.role === "customer" && loginMode.requiresOtp) {
      setButtonLoading(custSignInBtn, false, "Signing In...", "Log In");
      pendingCustomerEmail = cleanEmail;
      pendingCustomerPassword = custPasswordInput.value;
      setCustomerSubView("otp", cleanEmail);
      await sendCustomerOneTimeOtp(cleanEmail, true);
      return;
    }

    const result = await signInOwnerAsync(formData);
    setButtonLoading(custSignInBtn, false, "Signing In...", "Log In");

    if (!result.authenticated || !result.session) {
      if (result.requiresOneTimeOtp) {
        pendingCustomerEmail = cleanEmail;
        pendingCustomerPassword = custPasswordInput.value;
        setCustomerSubView("otp", cleanEmail);
        await sendCustomerOneTimeOtp(cleanEmail, true);
        return;
      }

      const outcome = await recordAuthAttemptOutcome(cleanEmail, "signin", false);
      shakeEl(loginCard);
      if (outcome.locked && outcome.lockedRemainingSeconds > 0) {
        startProgressiveLockoutCountdown(outcome.lockedRemainingSeconds);
        return;
      }
      showStatusMessage(
        result.error ||
          "Incorrect Gmail address or password. Please check your credentials or click Create Account.",
        "error"
      );
      return;
    }

    if (!isCustomerSession(result.session)) {
      const wasStaff = isStaffSession(result.session);
      await signOutOwnerAsync();
      showStatusMessage(
        wasStaff
          ? "This email belongs to a Staff Account. Please sign in under Owner Login → Staff Account."
          : "This account belongs to the Owner dashboard. Please sign in using the Owner Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    await recordAuthAttemptOutcome(cleanEmail, "signin", true);
    stopAuthLockoutTimer();
    markLogin2FAVerified(result.session.email);
    saveOwnerSession(result.session);

    showStatusMessage(
      `Welcome back, ${result.session.ownerName}! Opening Customer Account Portal...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 260);
  });

  // Customer One-Time Verification Submit
  customerOtpVerifyForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut) return;
    if (custOtpEmailError) custOtpEmailError.textContent = "";
    if (custOtpCodeError) custOtpCodeError.textContent = "";
    hideStatusBanner();

    const cleanEmail = (custOtpEmailInput?.value || pendingCustomerEmail || "")
      .trim()
      .toLowerCase();
    const code = custOtpGrid.getCode();

    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (custOtpEmailError) {
        custOtpEmailError.textContent = "Please enter a valid Gmail address.";
      }
      shakeEl(loginCard);
      return;
    }
    if (code.length !== 6) {
      if (custOtpCodeError) {
        custOtpCodeError.textContent =
          "Please enter all 6 numeric digits from your verification email.";
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      verifyCustOtpBtn,
      true,
      "Verifying Account...",
      "Verify Account"
    );
    const verifyRes = await verifyLoginEmailOtp(cleanEmail, code);
    if (!verifyRes.success) {
      setButtonLoading(
        verifyCustOtpBtn,
        false,
        "Verifying Account...",
        "Verify Account"
      );
      shakeEl(loginCard);
      if (verifyRes.locked && verifyRes.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(verifyRes.lockedRemainingSeconds);
      } else {
        if (custOtpCodeError) {
          custOtpCodeError.textContent =
            verifyRes.error || "Invalid or expired 6-digit verification code.";
        }
        showStatusMessage(
          verifyRes.error || "Invalid or expired 6-digit verification code.",
          "error"
        );
      }
      if (verifyRes.expired) {
        custOtpGrid.clear();
      }
      return;
    }

    stopAuthLockoutTimer();

    // Automatically sign in the verified customer if their password is in memory
    if (
      pendingCustomerPassword &&
      pendingCustomerEmail.toLowerCase() === cleanEmail
    ) {
      const pwdToUse = pendingCustomerPassword;
      pendingCustomerPassword = "";
      const signInRes = await signInOwnerAsync({
        email: cleanEmail,
        password: pwdToUse,
        rememberMe: false,
      });
      setButtonLoading(
        verifyCustOtpBtn,
        false,
        "Verifying Account...",
        "Verify Account"
      );

      if (
        signInRes.authenticated &&
        signInRes.session &&
        isCustomerSession(signInRes.session)
      ) {
        await recordAuthAttemptOutcome(cleanEmail, "signin", true);
        markLogin2FAVerified(signInRes.session.email);
        saveOwnerSession(signInRes.session);
        showStatusMessage(
          `One-time verification complete! Welcome, ${signInRes.session.ownerName}. Opening your Customer Account...`,
          "success"
        );
        window.setTimeout(
          () => callbacks.onAuthenticated(signInRes.session!),
          300
        );
        return;
      }

      setCustomerSubView("signin", cleanEmail);
      if (custPasswordInput) {
        custPasswordInput.value = "";
        custPasswordInput.focus();
      }
      showStatusMessage(
        "One-time email verification succeeded! Please enter your password below to log in.",
        "success"
      );
      return;
    }

    setButtonLoading(
      verifyCustOtpBtn,
      false,
      "Verifying Account...",
      "Verify Account"
    );
    setCustomerSubView("signin", cleanEmail);
    custPasswordInput?.focus();
    showStatusMessage(
      "One-time verification complete! You will not be asked for an OTP again — enter your password to log in.",
      "success"
    );
  });

  // Create Customer Account Modal Submit
  registerCustomerForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (
      !regCustNameInput ||
      !regCustAgeInput ||
      !regCustMobileInput ||
      !regCustAddressInput ||
      !regCustEmailInput ||
      !regCustPasswordInput
    ) {
      return;
    }
    clearErrors();

    const regData: CustomerRegistrationValues = {
      fullName: regCustNameInput.value,
      age: regCustAgeInput.value,
      completeAddress: regCustAddressInput.value,
      mobileNumber: regCustMobileInput.value,
      email: regCustEmailInput.value,
      password: regCustPasswordInput.value,
    };

    const validation = validateCustomerRegistration(regData);
    if (!validation.isValid) {
      if (validation.errors.fullName && regCustNameError) {
        regCustNameError.textContent = validation.errors.fullName;
      }
      if (validation.errors.age && regCustAgeError) {
        regCustAgeError.textContent = validation.errors.age;
      }
      if (validation.errors.mobileNumber && regCustMobileError) {
        regCustMobileError.textContent = validation.errors.mobileNumber;
      }
      if (validation.errors.completeAddress && regCustAddressError) {
        regCustAddressError.textContent = validation.errors.completeAddress;
      }
      if (validation.errors.email && regCustEmailError) {
        regCustEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.password && regCustPasswordError) {
        regCustPasswordError.textContent = validation.errors.password;
      }
      shakeEl(createCustomerModalCard);
      return;
    }

    setButtonLoading(
      registerCustomerBtn,
      true,
      "Creating Account...",
      "Create Account"
    );
    const regResult = await registerCustomerAsync(regData);
    setButtonLoading(
      registerCustomerBtn,
      false,
      "Creating Account...",
      "Create Account"
    );

    if (!regResult.success) {
      if (createAccountStatus) {
        createAccountStatus.textContent =
          regResult.error || "Unable to create customer account.";
        createAccountStatus.className = "status-banner status-error";
        createAccountStatus.hidden = false;
      }
      shakeEl(createCustomerModalCard);
      return;
    }

    const cleanEmail = regData.email.trim().toLowerCase();

    if (regResult.requiresOneTimeOtp) {
      pendingCustomerEmail = cleanEmail;
      pendingCustomerPassword = regData.password;
      closeCreateCustomerModal();
      setActiveTab("customer");
      setCustomerSubView("otp", cleanEmail);

      if (regResult.otpAlreadySent && regResult.otpMeta) {
        const meta = regResult.otpMeta;
        custOtpGrid.clear();
        const expirySecs = meta.expiresInSeconds || (meta.expiryMinutes || 3) * 60;
        startCodeExpiryBadge(
          custOtpExpiryBadge,
          meta.expiresAt,
          expirySecs,
          "customer"
        );
        if (meta.cooldownRemainingSeconds && meta.cooldownRemainingSeconds > 0) {
          startResendCooldown(
            sendCustOtpBtn,
            meta.cooldownRemainingSeconds,
            "Resend Verification Code",
            custOtpCooldownNote,
            `Maximum ${meta.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
          );
        } else {
          clearResendCooldown(
            sendCustOtpBtn,
            "Resend Verification Code",
            custOtpCooldownNote
          );
          if (custOtpCooldownNote) {
            const reqNum = meta.requestNumber || 1;
            const maxReqs = meta.maxRequests || MAX_OTP_REQUESTS;
            const rem = meta.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
            const expMin = meta.expiryMinutes || 3;
            custOtpCooldownNote.textContent = `One-time verification code #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
              rem === 1 ? "" : "s"
            } remaining before 10-minute cooldown.`;
            custOtpCooldownNote.hidden = false;
          }
        }
        showStatusMessage(
          regResult.message ||
            `One-time verification code sent to ${meta.maskedEmail || cleanEmail}. Enter the 6-digit code below to activate your Customer Account.`,
          "success"
        );
        custOtpGrid.focusFirst();
      } else {
        await sendCustomerOneTimeOtp(cleanEmail, true);
      }
      return;
    }

    if (regResult.session) {
      closeCreateCustomerModal();
      markLogin2FAVerified(regResult.session.email);
      showStatusMessage(
        `Customer account created! Welcome, ${regResult.session.ownerName}.`,
        "success"
      );
      window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 320);
    }
  });

  // ==========================================================================
  // OWNER TAB: TWO-STEP GMAIL OTP + PASSWORD + 3-SLOT CONCURRENT SESSION GUARD
  // ==========================================================================
  changeEmailLink?.addEventListener("click", (e) => {
    e.preventDefault();
    verifiedStep1Email = null;
    clearErrors();
    if (passwordInput) passwordInput.value = "";
    if (emailInput) emailInput.value = "";
    setOwnerSignInStep("otp");
    otpEmailInput?.select();
  });

  sendLoginOtpBtn?.addEventListener("click", async () => {
    if (!otpEmailInput) return;
    clearErrors();

    const cleanEmail = otpEmailInput.value.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (otpEmailError) {
        otpEmailError.textContent =
          "Please enter a valid registered Owner Gmail address.";
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      sendLoginOtpBtn,
      true,
      "Sending Code via SMTP...",
      "Send Verification Code"
    );

    const loginMode = await checkAccountLoginModeAsync(cleanEmail);
    if (loginMode.exists && loginMode.role === "customer") {
      setButtonLoading(
        sendLoginOtpBtn,
        false,
        "Sending Code via SMTP...",
        "Send Verification Code"
      );
      showStatusMessage(
        "This Gmail address belongs to a Customer account. Please switch to the Customer Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (loginMode.exists && loginMode.role === "staff") {
      setButtonLoading(
        sendLoginOtpBtn,
        false,
        "Sending Code via SMTP...",
        "Send Verification Code"
      );
      setStoreSubMode("staff");
      if (staffEmailInput) staffEmailInput.value = cleanEmail;
      showStatusMessage(
        "This email belongs to a Staff Account. Enter your Staff password below to sign in.",
        "success"
      );
      staffPasswordInput?.focus();
      return;
    }

    const res = await sendLoginEmailOtp(cleanEmail);
    setButtonLoading(
      sendLoginOtpBtn,
      false,
      "Sending Code via SMTP...",
      "Send Verification Code"
    );

    if (!res.success) {
      if (res.locked && res.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(res.lockedRemainingSeconds);
      } else if (res.cooldownRemainingSeconds) {
        loginOtpCooldownEmail = cleanEmail;
        startResendCooldown(
          sendLoginOtpBtn,
          res.cooldownRemainingSeconds,
          "Send Verification Code",
          otpCooldownNote,
          `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
        );
        showStatusMessage(
          res.error ||
            `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait 10 minutes before requesting another code.`,
          "error"
        );
      } else {
        showStatusMessage(
          res.error || "Failed to send six-digit verification code.",
          "error"
        );
      }
      shakeEl(loginCard);
      return;
    }

    saveOwner2FASettings({
      preferredMethod: "gmail",
      gmailAddress: cleanEmail,
      enabled: true,
    });
    loginOtpGrid.clear();
    const expirySecs = res.expiresInSeconds || (res.expiryMinutes || 3) * 60;
    startCodeExpiryBadge(
      loginOtpExpiryBadge,
      res.expiresAt,
      expirySecs,
      "owner"
    );
    loginOtpCooldownEmail = cleanEmail;
    if (res.cooldownRemainingSeconds && res.cooldownRemainingSeconds > 0) {
      startResendCooldown(
        sendLoginOtpBtn,
        res.cooldownRemainingSeconds,
        "Send Verification Code",
        otpCooldownNote,
        `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
      );
    } else {
      clearResendCooldown(
        sendLoginOtpBtn,
        "Resend Verification Code",
        otpCooldownNote
      );
      if (otpCooldownNote) {
        const reqNum = res.requestNumber || 1;
        const maxReqs = res.maxRequests || MAX_OTP_REQUESTS;
        const rem = res.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
        const expMin = res.expiryMinutes || 3;
        otpCooldownNote.textContent = `Request #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
          rem === 1 ? "" : "s"
        } remaining before 10-minute cooldown.`;
        otpCooldownNote.hidden = false;
      }
    }
    showStatusMessage(
      res.notice ||
        `Verification code sent to ${res.maskedEmail || cleanEmail}. Enter it below within ${
          res.expiryMinutes || 3
        } minutes.`,
      "success"
    );
    loginOtpGrid.focusFirst();
  });

  otpLoginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut || !otpEmailInput) return;
    if (otpEmailError) otpEmailError.textContent = "";
    if (otpCodeError) otpCodeError.textContent = "";
    hideStatusBanner();

    const cleanEmail = otpEmailInput.value.trim().toLowerCase();
    const code = loginOtpGrid.getCode();

    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (otpEmailError) {
        otpEmailError.textContent = "Please enter a valid Owner Gmail address.";
      }
      shakeEl(loginCard);
      return;
    }
    if (code.length !== 6) {
      if (otpCodeError) {
        otpCodeError.textContent =
          "Please enter all 6 numerical digits from your Gmail verification email.";
      }
      shakeEl(loginCard);
      return;
    }

    const loginMode = await checkAccountLoginModeAsync(cleanEmail);
    if (loginMode.exists && loginMode.role === "customer") {
      showStatusMessage(
        "This Gmail address belongs to a Customer account. Please switch to the Customer Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (loginMode.exists && loginMode.role === "staff") {
      setStoreSubMode("staff");
      if (staffEmailInput) staffEmailInput.value = cleanEmail;
      showStatusMessage(
        "This Gmail address belongs to a Staff Account. Please sign in using the Staff tab with your password.",
        "error"
      );
      staffPasswordInput?.focus();
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      verifyLoginOtpBtn,
      true,
      "Verifying Email...",
      "Verify Email"
    );
    const result = await verifyLoginEmailOtp(cleanEmail, code);
    setButtonLoading(
      verifyLoginOtpBtn,
      false,
      "Verifying Email...",
      "Verify Email"
    );

    if (!result.success) {
      shakeEl(loginCard);
      if (result.locked && result.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(result.lockedRemainingSeconds);
      } else {
        if (otpCodeError) {
          otpCodeError.textContent =
            result.error || "Invalid or expired 6-digit verification code.";
        }
        showStatusMessage(
          result.error || "Invalid or expired 6-digit verification code.",
          "error"
        );
      }
      if (result.expired) {
        loginOtpGrid.clear();
      }
      return;
    }

    stopAuthLockoutTimer();
    verifiedStep1Email = (result.email || cleanEmail).trim().toLowerCase();
    setOwnerSignInStep("password");
    showStatusMessage(
      "Owner email verified! Enter your password below to sign in.",
      "success"
    );
  });

  loginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut || !emailInput || !passwordInput) return;
    clearErrors();

    if (!verifiedStep1Email) {
      setOwnerSignInStep("otp");
      showStatusMessage(
        "Please verify your Owner Gmail address with a 6-digit verification code first.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    emailInput.value = verifiedStep1Email;

    const formData: LoginFormValues = {
      email: verifiedStep1Email,
      password: passwordInput.value,
      rememberMe: rememberMeCheckbox?.checked ?? false,
    };

    const validation = validateLoginForm(formData);
    if (!validation.isValid) {
      if (validation.errors.email && emailError) {
        emailError.textContent = validation.errors.email;
      }
      if (validation.errors.password && passwordError) {
        passwordError.textContent = validation.errors.password;
      }
      shakeEl(loginCard);
      return;
    }

    const cleanEmail = verifiedStep1Email;

    const preLimit = await fetchAuthLimitStatus(cleanEmail, "login_otp");
    const preLock = Math.max(
      preLimit.signinLockedSeconds,
      preLimit.verifyLockedSeconds
    );
    if (preLock > 0) {
      startProgressiveLockoutCountdown(preLock);
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(loginBtn, true, "Signing In...", "SIGN IN");
    const result = await signInOwnerAsync(formData);
    if (!result.authenticated || !result.session) {
      setButtonLoading(loginBtn, false, "Signing In...", "SIGN IN");
      const outcome = await recordAuthAttemptOutcome(cleanEmail, "signin", false);
      shakeEl(loginCard);

      if (outcome.locked && outcome.lockedRemainingSeconds > 0) {
        startProgressiveLockoutCountdown(outcome.lockedRemainingSeconds);
        return;
      }

      showStatusMessage(
        result.error ||
          "Invalid email or password. Please check your credentials and try again.",
        "error"
      );
      return;
    }

    if (isCustomerSession(result.session) || isStaffSession(result.session)) {
      const wasStaff = isStaffSession(result.session);
      setButtonLoading(loginBtn, false, "Signing In...", "SIGN IN");
      await signOutOwnerAsync();
      verifiedStep1Email = null;
      setOwnerSignInStep("otp");
      if (wasStaff) {
        setStoreSubMode("staff");
        if (staffEmailInput) staffEmailInput.value = cleanEmail;
      }
      showStatusMessage(
        wasStaff
          ? "Staff accounts sign in through the Staff Account section without Owner dashboard access."
          : "Customer accounts do not have Owner dashboard access. Please use the Customer Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    const sessionClaim = await claimActiveSessionAsync();
    setButtonLoading(loginBtn, false, "Signing In...", "SIGN IN");

    if (!sessionClaim.allowed) {
      await signOutOwnerAsync();
      shakeEl(loginCard);
      showStatusMessage(
        sessionClaim.error ||
          `Maximum simultaneous active users reached (${sessionClaim.activeCount}/${sessionClaim.maxAllowed} active). Please wait for another user to sign out or an inactive session to expire.`,
        "error"
      );
      return;
    }

    await recordAuthAttemptOutcome(cleanEmail, "signin", true);
    await recordAuthAttemptOutcome(cleanEmail, "verify_attempt", true);
    stopAuthLockoutTimer();
    markLogin2FAVerified(result.session.email);
    saveRememberedEmail(formData.email, Boolean(formData.rememberMe));
    saveOwnerSession(result.session);

    const sysState = loadSystemState();
    appendAuditLog(
      sysState,
      "Authentication",
      `${result.session.ownerName} signed in with email and password at ${formatTimeNow()}.`,
      {
        actorName: result.session.ownerName,
        actorRole: "owner_manager",
        actionType: "login",
      }
    );
    saveSystemState(sysState);

    showStatusMessage(
      `Welcome back, ${result.session.ownerName}! Opening Owner Dashboard...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 300);
  });

  // ==========================================================================
  // DEDICATED STAFF ACCOUNT SIGN-IN, 1x GMAIL OTP VERIFICATION & SELF-SIGNUP
  // Mirrors Customer Account flow: 1x 6-digit Gmail OTP -> Password-only login
  // ==========================================================================
  async function sendStaffOneTimeOtp(
    email: string,
    autoTriggered = false
  ): Promise<void> {
    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (staffOtpEmailError) {
        staffOtpEmailError.textContent = "Please enter a valid Gmail address.";
      }
      return;
    }

    setButtonLoading(
      sendStaffOtpBtn,
      true,
      "Sending Code via SMTP...",
      "Resend Verification Code"
    );
    const res = await sendLoginEmailOtp(cleanEmail);
    setButtonLoading(
      sendStaffOtpBtn,
      false,
      "Sending Code via SMTP...",
      "Resend Verification Code"
    );

    if (!res.success) {
      if (res.locked && res.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(res.lockedRemainingSeconds);
      } else if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          sendStaffOtpBtn,
          res.cooldownRemainingSeconds,
          "Resend Verification Code",
          staffOtpCooldownNote,
          `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
        );
        showStatusMessage(
          res.error ||
            `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait 10 minutes before requesting another code.`,
          "error"
        );
      } else {
        showStatusMessage(
          res.error || "Unable to send one-time verification code.",
          "error"
        );
      }
      if (!autoTriggered) shakeEl(loginCard);
      return;
    }

    staffOtpGrid.clear();
    const expirySecs = res.expiresInSeconds || (res.expiryMinutes || 3) * 60;
    startCodeExpiryBadge(
      staffOtpExpiryBadge,
      res.expiresAt,
      expirySecs,
      "staff"
    );

    if (res.cooldownRemainingSeconds && res.cooldownRemainingSeconds > 0) {
      startResendCooldown(
        sendStaffOtpBtn,
        res.cooldownRemainingSeconds,
        "Resend Verification Code",
        staffOtpCooldownNote,
        `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
      );
    } else {
      clearResendCooldown(
        sendStaffOtpBtn,
        "Resend Verification Code",
        staffOtpCooldownNote
      );
      if (staffOtpCooldownNote) {
        const reqNum = res.requestNumber || 1;
        const maxReqs = res.maxRequests || MAX_OTP_REQUESTS;
        const rem = res.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
        const expMin = res.expiryMinutes || 3;
        staffOtpCooldownNote.textContent = `One-time verification code #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
          rem === 1 ? "" : "s"
        } remaining before 10-minute cooldown.`;
        staffOtpCooldownNote.hidden = false;
      }
    }

    showStatusMessage(
      autoTriggered
        ? `One-time verification code sent to ${res.maskedEmail || cleanEmail}. Enter the 6-digit code below to activate your Staff Account.`
        : res.notice ||
            `One-time verification code sent to ${res.maskedEmail || cleanEmail}.`,
      "success"
    );
    staffOtpGrid.focusFirst();
  }

  sendStaffOtpBtn?.addEventListener("click", () => {
    const clean = (staffOtpEmailInput?.value || pendingStaffEmail || "")
      .trim()
      .toLowerCase();
    clearErrors();
    void sendStaffOneTimeOtp(clean, false);
  });

  backToStaffSignInLink?.addEventListener("click", (e) => {
    e.preventDefault();
    clearErrors();
    setStaffSubView("signin", staffOtpEmailInput?.value || pendingStaffEmail);
    staffPasswordInput?.focus();
  });

  // Staff Sign In (Direct Password once one-time verification is complete)
  staffLoginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut || !staffEmailInput || !staffPasswordInput) return;
    clearErrors();

    const cleanEmail = staffEmailInput.value.trim().toLowerCase();
    const formData: LoginFormValues = {
      email: cleanEmail,
      password: staffPasswordInput.value,
      rememberMe: false,
    };

    const validation = validateLoginForm(formData);
    if (!validation.isValid) {
      if (validation.errors.email && staffEmailError) {
        staffEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.password && staffPasswordError) {
        staffPasswordError.textContent = validation.errors.password;
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      staffSignInBtn,
      true,
      "Signing In...",
      "Sign In to Staff Portal"
    );

    const preLimit = await fetchAuthLimitStatus(cleanEmail, "login_otp");
    const preLock = Math.max(
      preLimit.signinLockedSeconds,
      preLimit.verifyLockedSeconds
    );
    if (preLock > 0) {
      setButtonLoading(
        staffSignInBtn,
        false,
        "Signing In...",
        "Sign In to Staff Portal"
      );
      startProgressiveLockoutCountdown(preLock);
      shakeEl(loginCard);
      return;
    }

    const loginMode = await checkAccountLoginModeAsync(cleanEmail);
    if (loginMode.exists && loginMode.role === "customer") {
      setButtonLoading(
        staffSignInBtn,
        false,
        "Signing In...",
        "Sign In to Staff Portal"
      );
      showStatusMessage(
        "This Gmail address belongs to a Customer account. Please switch to the Customer Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (loginMode.exists && loginMode.role === "owner_manager") {
      setButtonLoading(
        staffSignInBtn,
        false,
        "Signing In...",
        "Sign In to Staff Portal"
      );
      setStoreSubMode("owner");
      if (otpEmailInput) otpEmailInput.value = cleanEmail;
      showStatusMessage(
        "Owner accounts require two-step Owner Access verification. Send your 6-digit Owner verification code first.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (
      loginMode.exists &&
      loginMode.role === "staff" &&
      loginMode.accountStatus &&
      loginMode.accountStatus !== "Active"
    ) {
      setButtonLoading(
        staffSignInBtn,
        false,
        "Signing In...",
        "Sign In to Staff Portal"
      );
      showStatusMessage(
        "This Staff Account is currently inactive. Please ask the store owner to enable your account.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }
    if (loginMode.exists && loginMode.role === "staff" && loginMode.requiresOtp) {
      setButtonLoading(
        staffSignInBtn,
        false,
        "Signing In...",
        "Sign In to Staff Portal"
      );
      pendingStaffEmail = cleanEmail;
      pendingStaffPassword = staffPasswordInput.value;
      setStaffSubView("otp", cleanEmail);
      await sendStaffOneTimeOtp(cleanEmail, true);
      return;
    }

    const result = await signInOwnerAsync(formData);
    setButtonLoading(
      staffSignInBtn,
      false,
      "Signing In...",
      "Sign In to Staff Portal"
    );

    if (!result.authenticated || !result.session) {
      if (result.requiresOneTimeOtp) {
        pendingStaffEmail = cleanEmail;
        pendingStaffPassword = staffPasswordInput.value;
        setStaffSubView("otp", cleanEmail);
        await sendStaffOneTimeOtp(cleanEmail, true);
        return;
      }

      const outcome = await recordAuthAttemptOutcome(cleanEmail, "signin", false);
      shakeEl(loginCard);
      if (outcome.locked && outcome.lockedRemainingSeconds > 0) {
        startProgressiveLockoutCountdown(outcome.lockedRemainingSeconds);
        return;
      }
      showStatusMessage(
        result.error ||
          "Incorrect staff email or password. Check your credentials or click Create Staff Account.",
        "error"
      );
      return;
    }

    if (!isStaffSession(result.session)) {
      const wasOwner = isOwnerManager(result.session);
      await signOutOwnerAsync();
      showStatusMessage(
        wasOwner
          ? "Owner accounts must sign in using Owner Access with 6-digit verification."
          : "Customer accounts must sign in using the Customer Login tab.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    if (supabase) {
      await supabase.rpc("touch_staff_last_login");
    }
    await recordAuthAttemptOutcome(cleanEmail, "signin", true);
    stopAuthLockoutTimer();
    markLogin2FAVerified(result.session.email);
    saveOwnerSession(result.session);

    showStatusMessage(
      `Welcome, ${result.session.ownerName}! Opening Staff Operations Portal...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 260);
  });

  // Staff One-Time Verification Submit (1x only — all future sign-ins use password only)
  staffOtpVerifyForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut) return;
    if (staffOtpEmailError) staffOtpEmailError.textContent = "";
    if (staffOtpCodeError) staffOtpCodeError.textContent = "";
    hideStatusBanner();

    const cleanEmail = (staffOtpEmailInput?.value || pendingStaffEmail || "")
      .trim()
      .toLowerCase();
    const code = staffOtpGrid.getCode();

    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (staffOtpEmailError) {
        staffOtpEmailError.textContent = "Please enter a valid Gmail address.";
      }
      shakeEl(loginCard);
      return;
    }
    if (code.length !== 6) {
      if (staffOtpCodeError) {
        staffOtpCodeError.textContent =
          "Please enter all 6 numeric digits from your verification email.";
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      verifyStaffOtpBtn,
      true,
      "Verifying Staff Account...",
      "Verify Staff Account"
    );
    const verifyRes = await verifyLoginEmailOtp(cleanEmail, code);
    if (!verifyRes.success) {
      setButtonLoading(
        verifyStaffOtpBtn,
        false,
        "Verifying Staff Account...",
        "Verify Staff Account"
      );
      shakeEl(loginCard);
      if (verifyRes.locked && verifyRes.lockedRemainingSeconds) {
        startProgressiveLockoutCountdown(verifyRes.lockedRemainingSeconds);
      } else {
        if (staffOtpCodeError) {
          staffOtpCodeError.textContent =
            verifyRes.error || "Invalid or expired 6-digit verification code.";
        }
        showStatusMessage(
          verifyRes.error || "Invalid or expired 6-digit verification code.",
          "error"
        );
      }
      if (verifyRes.expired) {
        staffOtpGrid.clear();
      }
      return;
    }

    stopAuthLockoutTimer();

    // Automatically sign in the verified Staff member if password is in memory
    if (
      pendingStaffPassword &&
      pendingStaffEmail.toLowerCase() === cleanEmail
    ) {
      const pwdToUse = pendingStaffPassword;
      pendingStaffPassword = "";
      const signInRes = await signInOwnerAsync({
        email: cleanEmail,
        password: pwdToUse,
        rememberMe: false,
      });
      setButtonLoading(
        verifyStaffOtpBtn,
        false,
        "Verifying Staff Account...",
        "Verify Staff Account"
      );

      if (
        signInRes.authenticated &&
        signInRes.session &&
        isStaffSession(signInRes.session)
      ) {
        if (supabase) {
          await supabase.rpc("touch_staff_last_login");
        }
        await recordAuthAttemptOutcome(cleanEmail, "signin", true);
        markLogin2FAVerified(signInRes.session.email);
        saveOwnerSession(signInRes.session);
        showStatusMessage(
          `One-time verification complete! Welcome, ${signInRes.session.ownerName}. Opening Staff Operations Portal...`,
          "success"
        );
        window.setTimeout(
          () => callbacks.onAuthenticated(signInRes.session!),
          300
        );
        return;
      }

      setStaffSubView("signin", cleanEmail);
      if (staffPasswordInput) {
        staffPasswordInput.value = "";
        staffPasswordInput.focus();
      }
      showStatusMessage(
        "One-time email verification succeeded! Please enter your staff password below to sign in.",
        "success"
      );
      return;
    }

    setButtonLoading(
      verifyStaffOtpBtn,
      false,
      "Verifying Staff Account...",
      "Verify Staff Account"
    );
    setStaffSubView("signin", cleanEmail);
    staffPasswordInput?.focus();
    showStatusMessage(
      "One-time verification complete! You will not be asked for an OTP again — enter your password to sign in.",
      "success"
    );
  });

  // Create Staff Account Modal Submit
  registerStaffForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (
      !regStaffNameInput ||
      !regStaffAgeInput ||
      !regStaffMobileInput ||
      !regStaffAddressInput ||
      !regStaffEmailInput ||
      !regStaffPasswordInput
    ) {
      return;
    }
    clearErrors();

    const regData: StaffRegistrationValues = {
      fullName: regStaffNameInput.value,
      age: regStaffAgeInput.value,
      completeAddress: regStaffAddressInput.value,
      mobileNumber: regStaffMobileInput.value,
      email: regStaffEmailInput.value,
      password: regStaffPasswordInput.value,
    };

    const validation = validateStaffRegistration(regData);
    if (!validation.isValid) {
      if (validation.errors.fullName && regStaffNameError) {
        regStaffNameError.textContent = validation.errors.fullName;
      }
      if (validation.errors.age && regStaffAgeError) {
        regStaffAgeError.textContent = validation.errors.age;
      }
      if (validation.errors.mobileNumber && regStaffMobileError) {
        regStaffMobileError.textContent = validation.errors.mobileNumber;
      }
      if (validation.errors.completeAddress && regStaffAddressError) {
        regStaffAddressError.textContent = validation.errors.completeAddress;
      }
      if (validation.errors.email && regStaffEmailError) {
        regStaffEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.password && regStaffPasswordError) {
        regStaffPasswordError.textContent = validation.errors.password;
      }
      shakeEl(createStaffModalCard);
      return;
    }

    setButtonLoading(
      registerStaffBtn,
      true,
      "Creating Staff Account...",
      "Create Staff Account"
    );
    const regResult = await registerStaffAsync(regData);
    setButtonLoading(
      registerStaffBtn,
      false,
      "Creating Staff Account...",
      "Create Staff Account"
    );

    if (!regResult.success) {
      if (createStaffStatus) {
        createStaffStatus.textContent =
          regResult.error || "Unable to create staff account.";
        createStaffStatus.className = "status-banner status-error";
        createStaffStatus.hidden = false;
      }
      shakeEl(createStaffModalCard);
      return;
    }

    const cleanEmail = regData.email.trim().toLowerCase();

    if (regResult.requiresOneTimeOtp) {
      pendingStaffEmail = cleanEmail;
      pendingStaffPassword = regData.password;
      closeCreateStaffModal();
      setActiveTab("owner");
      setStoreSubMode("staff");
      setStaffSubView("otp", cleanEmail);

      if (regResult.otpAlreadySent && regResult.otpMeta) {
        const meta = regResult.otpMeta;
        staffOtpGrid.clear();
        const expirySecs = meta.expiresInSeconds || (meta.expiryMinutes || 3) * 60;
        startCodeExpiryBadge(
          staffOtpExpiryBadge,
          meta.expiresAt,
          expirySecs,
          "staff"
        );
        if (meta.cooldownRemainingSeconds && meta.cooldownRemainingSeconds > 0) {
          startResendCooldown(
            sendStaffOtpBtn,
            meta.cooldownRemainingSeconds,
            "Resend Verification Code",
            staffOtpCooldownNote,
            `Maximum ${meta.maxRequests || MAX_OTP_REQUESTS} OTP requests reached — 10-minute cooldown active. Next code available in`
          );
        } else {
          clearResendCooldown(
            sendStaffOtpBtn,
            "Resend Verification Code",
            staffOtpCooldownNote
          );
          if (staffOtpCooldownNote) {
            const reqNum = meta.requestNumber || 1;
            const maxReqs = meta.maxRequests || MAX_OTP_REQUESTS;
            const rem = meta.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
            const expMin = meta.expiryMinutes || 3;
            staffOtpCooldownNote.textContent = `One-time verification code #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
              rem === 1 ? "" : "s"
            } remaining before 10-minute cooldown.`;
            staffOtpCooldownNote.hidden = false;
          }
        }
        showStatusMessage(
          regResult.message ||
            `One-time verification code sent to ${meta.maskedEmail || cleanEmail}. Enter the 6-digit code below to activate your Staff Account.`,
          "success"
        );
        staffOtpGrid.focusFirst();
      } else {
        await sendStaffOneTimeOtp(cleanEmail, true);
      }
    }
  });

  // ==========================================================================
  // FORGOT PASSWORD MODAL (6-DIGIT SMTP RECOVERY OTP -> SET NEW PASSWORD)
  // ==========================================================================
  staffForgotPasswordLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request", staffEmailInput?.value || "");
  });
  custForgotPasswordLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request", custEmailInput?.value || "");
  });
  forgotPasswordLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request", verifiedStep1Email || emailInput?.value || "");
  });
  forgotPasswordOtpLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request", otpEmailInput?.value || "");
  });
  closeForgotModalBtn?.addEventListener("click", closeForgotModal);
  cancelForgotBtn?.addEventListener("click", closeForgotModal);
  cancelCompleteRecoveryBtn?.addEventListener("click", closeForgotModal);
  forgotModal?.addEventListener("click", (e) => {
    if (e.target === forgotModal) closeForgotModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (forgotModal && !forgotModal.hidden) closeForgotModal();
      if (createCustomerModal && !createCustomerModal.hidden) {
        closeCreateCustomerModal();
      }
      if (createStaffModal && !createStaffModal.hidden) {
        closeCreateStaffModal();
      }
    }
  });

  sendRecoveryBtn?.addEventListener("click", async () => {
    if (!recoveryEmailInput) return;
    if (recoveryError) recoveryError.textContent = "";
    if (recoveryCodeError) recoveryCodeError.textContent = "";
    if (recoverySuccess) recoverySuccess.hidden = true;

    const cleanEmail = recoveryEmailInput.value.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (recoveryError) {
        recoveryError.textContent = "Please enter your registered Gmail address.";
      }
      return;
    }

    setButtonLoading(
      sendRecoveryBtn,
      true,
      "Sending Reset Code...",
      "Send 6-Digit Reset Code"
    );
    const res = await sendRecoveryEmailOtp(cleanEmail);
    setButtonLoading(
      sendRecoveryBtn,
      false,
      "Sending Reset Code...",
      "Send 6-Digit Reset Code"
    );

    if (!res.success) {
      if (recoveryError) {
        recoveryError.textContent =
          res.error || "Unable to send six-digit password reset code.";
      }
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          sendRecoveryBtn,
          res.cooldownRemainingSeconds,
          "Send 6-Digit Reset Code",
          recoveryCooldownNote,
          `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} reset requests reached — 10-minute cooldown active. Next code available in`
        );
      }
      return;
    }

    recOtpGrid.clear();
    const recExpirySecs = res.expiresInSeconds || (res.expiryMinutes || 3) * 60;
    startCodeExpiryBadge(
      recOtpExpiryBadge,
      res.expiresAt,
      recExpirySecs,
      "recovery"
    );
    if (recoverySuccess) {
      recoverySuccess.textContent =
        res.notice ||
        `Six-digit password reset code sent to ${res.maskedEmail || cleanEmail}. Enter it below within ${
          res.expiryMinutes || 3
        } minutes.`;
      recoverySuccess.hidden = false;
    }
    if (res.cooldownRemainingSeconds && res.cooldownRemainingSeconds > 0) {
      startResendCooldown(
        sendRecoveryBtn,
        res.cooldownRemainingSeconds,
        "Send 6-Digit Reset Code",
        recoveryCooldownNote,
        `Maximum ${res.maxRequests || MAX_OTP_REQUESTS} reset requests reached — 10-minute cooldown active. Next code available in`
      );
    } else {
      clearResendCooldown(
        sendRecoveryBtn,
        "Resend 6-Digit Reset Code",
        recoveryCooldownNote
      );
      if (recoveryCooldownNote) {
        const reqNum = res.requestNumber || 1;
        const maxReqs = res.maxRequests || MAX_OTP_REQUESTS;
        const rem = res.requestsRemaining ?? Math.max(0, maxReqs - reqNum);
        const expMin = res.expiryMinutes || 3;
        recoveryCooldownNote.textContent = `Request #${reqNum} of ${maxReqs} sent (valid for ${expMin} min). ${rem} request${
          rem === 1 ? "" : "s"
        } remaining before 10-minute cooldown.`;
        recoveryCooldownNote.hidden = false;
      }
    }
    recOtpGrid.focusFirst();
  });

  forgotForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (!recoveryEmailInput) return;
    if (recoveryError) recoveryError.textContent = "";
    if (recoveryCodeError) recoveryCodeError.textContent = "";

    const cleanEmail = recoveryEmailInput.value.trim().toLowerCase();
    const code = recOtpGrid.getCode();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (recoveryError) recoveryError.textContent = "Enter a valid Gmail address.";
      return;
    }
    if (code.length !== 6) {
      if (recoveryCodeError) {
        recoveryCodeError.textContent =
          "Enter all 6 numeric digits from your reset email.";
      }
      return;
    }

    setButtonLoading(
      verifyRecoveryOtpBtn,
      true,
      "Verifying Code...",
      "Verify Code"
    );
    const res = await verifyRecoveryEmailOtp(cleanEmail, code);
    setButtonLoading(
      verifyRecoveryOtpBtn,
      false,
      "Verifying Code...",
      "Verify Code"
    );

    if (!res.success) {
      if (recoveryCodeError) {
        recoveryCodeError.textContent =
          res.error || "Invalid or expired reset code.";
      }
      if (res.expired) recOtpGrid.clear();
      return;
    }

    openForgotModal("complete", cleanEmail);
  });

  completeRecoveryForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (!recoveryNewPasswordInput || !recoveryConfirmPasswordInput) return;
    if (recoveryNewPasswordError) recoveryNewPasswordError.textContent = "";
    if (recoveryConfirmPasswordError)
      recoveryConfirmPasswordError.textContent = "";
    if (completeRecoverySuccess) completeRecoverySuccess.hidden = true;

    setButtonLoading(
      updatePasswordBtn,
      true,
      "Updating Password...",
      "Update Password"
    );
    const res = await completePasswordRecoveryAsync(
      recoveryNewPasswordInput.value,
      recoveryConfirmPasswordInput.value
    );
    setButtonLoading(
      updatePasswordBtn,
      false,
      "Updating Password...",
      "Update Password"
    );

    if (!res.success) {
      if (recoveryNewPasswordError) {
        recoveryNewPasswordError.textContent =
          res.error || "Unable to update password.";
      }
      return;
    }

    if (completeRecoverySuccess) {
      completeRecoverySuccess.textContent =
        "Password updated! You can now sign in with your new password.";
      completeRecoverySuccess.hidden = false;
    }
    window.setTimeout(() => {
      closeForgotModal();
      showStatusMessage(
        "Password updated! You can now sign in with your new password.",
        "success"
      );
    }, 1050);
  });

  return {
    resetToSignInMode: () => {
      verifiedStep1Email = null;
      pendingCustomerPassword = "";
      pendingStaffPassword = "";
      setCustomerSubView("signin");
      setStaffSubView("signin");
      setOwnerSignInStep("otp");
      loginOtpGrid.clear();
      custOtpGrid.clear();
      staffOtpGrid.clear();
      if (passwordInput) passwordInput.value = "";
      if (custPasswordInput) custPasswordInput.value = "";
      if (staffPasswordInput) staffPasswordInput.value = "";
    },
    showStatusMessage,
  };
}
