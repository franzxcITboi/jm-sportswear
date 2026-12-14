// ============================================================================
// JM MAKER SPORTSWEAR — OWNER PORTAL AUTHENTICATION CONTROLLER
//
// Features:
//   - Primary Sign-In: Six-Digit Gmail OTP delivered via backend SMTP (`auth-otp`),
//     5-minute single-use code, genuine Supabase Auth session on originating PC,
//     seamless PC-to-mobile Gmail workflow (zero token transfer).
//   - Secondary Sign-In: Direct Owner Email + Password via Supabase Auth.
//   - Password Recovery: Six-Digit Gmail Reset OTP -> Set New Owner Password.
//   - Server-Enforced Security Controls (strictly separate):
//       * 30-minute (1800s) verification resend cooldown (persists across refresh,
//         never triggered on failed SMTP delivery, never blocks valid code entry).
//       * Progressive temporary lockout (1m -> 5m -> 10m -> 15m -> 30m cap) on
//         repeated failed OTP or password attempts; resets to 0 on success.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  fetchAuthLimitStatus,
  formatDurationCompact,
  MAX_OTP_REQUESTS,
  recordAuthAttemptOutcome,
} from "../services/authRateLimitService";
import {
  clearOwnerSession,
  completePasswordRecoveryAsync,
  evaluatePasswordStrength,
  getRememberedEmail,
  hydrateOwnerSessionAsync,
  isAnyAccountAuthenticated,
  isCustomerSession,
  registerCustomerAsync,
  registerOwnerAsync,
  saveOwnerSession,
  saveRememberedEmail,
  signInOwnerAsync,
  signOutOwnerAsync,
  validateCustomerRegistration,
  validateLoginForm,
  validateOwnerRegistration,
} from "../services/authService";
import { claimActiveSessionAsync } from "../services/sessionLimitService";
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
import {
  appendAuditLog,
  loadSystemState,
  saveSystemState,
} from "../store/systemStore";
import type {
  CustomerRegistrationValues,
  LoginFormValues,
  OwnerRegistrationValues,
  OwnerSession,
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

/**
 * Wires a 6-box numeric OTP grid with smooth auto-advance, backspace handling,
 * arrow-key navigation, and full 6-digit clipboard paste support.
 */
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
  // ---------------- Login Card ----------------
  const authView = document.querySelector<HTMLDivElement>("#authView");
  const loginCard = document.querySelector<HTMLDivElement>(".login-card");
  const statusBanner = document.querySelector<HTMLDivElement>("#statusBanner");

  // ---------------- Step 1: 6-Digit Email Verification Gatekeeper ----------------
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

  // ---------------- Step 2: Password Sign-In ----------------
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

  // ---------------- Owner Account Creation Form ----------------
  const registerForm =
    document.querySelector<HTMLFormElement>("#registerOwnerForm");
  const regOwnerNameInput =
    document.querySelector<HTMLInputElement>("#regOwnerName");
  const regEmailInput = document.querySelector<HTMLInputElement>("#regEmail");
  const regMobileInput = document.querySelector<HTMLInputElement>("#regMobile");
  const regPasswordInput =
    document.querySelector<HTMLInputElement>("#regPassword");
  const regConfirmPasswordInput = document.querySelector<HTMLInputElement>(
    "#regConfirmPassword"
  );
  const toggleRegPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleRegPasswordBtn"
  );
  const passwordStrengthBox = document.querySelector<HTMLDivElement>(
    "#passwordStrengthBox"
  );
  const passwordStrengthText = document.querySelector<HTMLSpanElement>(
    "#passwordStrengthText"
  );
  const regOwnerNameError =
    document.querySelector<HTMLSpanElement>("#regOwnerNameError");
  const regEmailError =
    document.querySelector<HTMLSpanElement>("#regEmailError");
  const regMobileError =
    document.querySelector<HTMLSpanElement>("#regMobileError");
  const regPasswordError =
    document.querySelector<HTMLSpanElement>("#regPasswordError");
  const regConfirmPasswordError = document.querySelector<HTMLSpanElement>(
    "#regConfirmPasswordError"
  );
  const registerOwnerBtn =
    document.querySelector<HTMLButtonElement>("#registerOwnerBtn");

  // ---------------- Customer Account Creation Form ----------------
  const registerCustomerForm = document.querySelector<HTMLFormElement>(
    "#registerCustomerForm"
  );
  const regCustNameInput =
    document.querySelector<HTMLInputElement>("#regCustName");
  const regCustCompanyInput =
    document.querySelector<HTMLInputElement>("#regCustCompany");
  const regCustEmailInput =
    document.querySelector<HTMLInputElement>("#regCustEmail");
  const regCustMobileInput =
    document.querySelector<HTMLInputElement>("#regCustMobile");
  const regCustPasswordInput =
    document.querySelector<HTMLInputElement>("#regCustPassword");
  const regCustConfirmPasswordInput = document.querySelector<HTMLInputElement>(
    "#regCustConfirmPassword"
  );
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
  const regCustCompanyError = document.querySelector<HTMLSpanElement>(
    "#regCustCompanyError"
  );
  const regCustEmailError =
    document.querySelector<HTMLSpanElement>("#regCustEmailError");
  const regCustMobileError =
    document.querySelector<HTMLSpanElement>("#regCustMobileError");
  const regCustPasswordError = document.querySelector<HTMLSpanElement>(
    "#regCustPasswordError"
  );
  const regCustConfirmPasswordError = document.querySelector<HTMLSpanElement>(
    "#regCustConfirmPasswordError"
  );
  const registerCustomerBtn = document.querySelector<HTMLButtonElement>(
    "#registerCustomerBtn"
  );

  // ---------------- Footer Account Mode Controls ----------------
  const authCreateBar =
    document.querySelector<HTMLDivElement>("#authCreateBar");
  const openRegisterCustomerBtn = document.querySelector<HTMLButtonElement>(
    "#openRegisterCustomerBtn"
  );
  const openRegisterOwnerBtn = document.querySelector<HTMLButtonElement>(
    "#openRegisterOwnerBtn"
  );
  const authBackToSignInBar = document.querySelector<HTMLParagraphElement>(
    "#authBackToSignInBar"
  );
  const authSwitchPrompt =
    document.querySelector<HTMLSpanElement>("#authSwitchPrompt");
  const backToSignInLink =
    document.querySelector<HTMLAnchorElement>("#backToSignInLink");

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
  type AuthViewMode = "signin" | "register-owner" | "register-customer";
  let authViewMode: AuthViewMode = "signin";
  let authStep: "otp" | "password" = "otp";
  let verifiedStep1Email: string | null = null;
  let loginOtpCooldownEmail = "";
  let isAuthLockedOut = false;
  let lockoutTimerId: number | null = null;
  let loginOtpExpiryTimerId: number | null = null;
  let recOtpExpiryTimerId: number | null = null;

  bindLivePhMobileValidation(regMobileInput, regMobileError, true);
  bindLivePhMobileValidation(regCustMobileInput, regCustMobileError, true);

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

  // ---------------- Helpers ----------------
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
      otpEmailError,
      otpCodeError,
      emailError,
      passwordError,
      regOwnerNameError,
      regEmailError,
      regMobileError,
      regPasswordError,
      regConfirmPasswordError,
      regCustNameError,
      regCustCompanyError,
      regCustEmailError,
      regCustMobileError,
      regCustPasswordError,
      regCustConfirmPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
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
  }

  function stopLoginOtpExpiryBadge(): void {
    if (loginOtpExpiryTimerId !== null) {
      window.clearInterval(loginOtpExpiryTimerId);
      loginOtpExpiryTimerId = null;
    }
    if (loginOtpExpiryBadge) {
      loginOtpExpiryBadge.hidden = true;
      loginOtpExpiryBadge.classList.remove("is-expired");
    }
  }

  function startCodeExpiryBadge(
    badgeEl: HTMLSpanElement | null,
    expiresAtIso: string | undefined,
    fallbackSeconds: number,
    isRecovery: boolean
  ): void {
    if (isRecovery && recOtpExpiryTimerId !== null) {
      window.clearInterval(recOtpExpiryTimerId);
      recOtpExpiryTimerId = null;
    } else if (!isRecovery && loginOtpExpiryTimerId !== null) {
      window.clearInterval(loginOtpExpiryTimerId);
      loginOtpExpiryTimerId = null;
    }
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
        if (isRecovery && recOtpExpiryTimerId !== null) {
          window.clearInterval(recOtpExpiryTimerId);
          recOtpExpiryTimerId = null;
        } else if (!isRecovery && loginOtpExpiryTimerId !== null) {
          window.clearInterval(loginOtpExpiryTimerId);
          loginOtpExpiryTimerId = null;
        }
      } else {
        badgeEl.textContent = `Expires in ${formatDurationCompact(rem)}`;
        badgeEl.classList.remove("is-expired");
      }
    };

    tick();
    const timer = window.setInterval(tick, 1000);
    if (isRecovery) recOtpExpiryTimerId = timer;
    else loginOtpExpiryTimerId = timer;
  }

  // ---------------- 30-Minute Server-Synced Resend Cooldown Timer ----------------
  // Strictly SEPARATE from progressive lockout — NEVER disables entering a valid code!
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
        noteEl.textContent = `${notePrefix} ${compact}. You can still enter your existing 6-digit code below if it has not expired.`;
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

  // ---------------- Progressive Temporary Lockout Timer (1m -> 30m) ----------------
  function stopAuthLockoutTimer(): void {
    if (lockoutTimerId !== null) {
      window.clearInterval(lockoutTimerId);
      lockoutTimerId = null;
    }
    isAuthLockedOut = false;
    if (loginBtn) loginBtn.disabled = false;
    if (loginBtnText) loginBtnText.textContent = "SIGN IN";
    if (verifyLoginOtpBtn) {
      verifyLoginOtpBtn.disabled = loginOtpGrid.getCode().length !== 6;
    }
    if (verifyLoginOtpBtnText) {
      verifyLoginOtpBtnText.textContent = "Verify Email";
    }
  }

  function startProgressiveLockoutCountdown(seconds: number): void {
    stopAuthLockoutTimer();
    let remaining = Math.max(1, Math.ceil(seconds));
    isAuthLockedOut = true;
    if (loginBtn) loginBtn.disabled = true;
    if (verifyLoginOtpBtn) verifyLoginOtpBtn.disabled = true;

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
      checkLoginOtpCooldown?: boolean;
      checkRecoveryCooldown?: boolean;
    }
  ): Promise<void> {
    const clean = rawEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(clean)) return;

    if (options?.checkLockout || options?.checkLoginOtpCooldown) {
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
      if (options?.checkLoginOtpCooldown) {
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

  // ---------------- Two-Step Sign-In & Register Mode Switching ----------------
  function setSignInStep(step: "otp" | "password"): void {
    const resolvedStep: "otp" | "password" =
      step === "password" && verifiedStep1Email ? "password" : "otp";
    authStep = resolvedStep;
    if (authViewMode !== "signin") return;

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
      stopLoginOtpExpiryBadge();
      loginOtpGrid.clear();
      if (otpEmailInput) {
        otpEmailInput.readOnly = false;
        const currentEmail = otpEmailInput.value.trim();
        if (currentEmail) {
          void syncPersistedLimitsForEmail(currentEmail, {
            checkLockout: true,
            checkLoginOtpCooldown: true,
          });
        }
        otpEmailInput.focus();
      }
    }
  }

  function setAuthMode(mode: AuthViewMode): void {
    authViewMode = mode;
    clearErrors();

    const isOwnerReg = mode === "register-owner";
    const isCustomerReg = mode === "register-customer";
    const isSignIn = mode === "signin";

    if (registerForm) registerForm.hidden = !isOwnerReg;
    if (registerCustomerForm) registerCustomerForm.hidden = !isCustomerReg;

    if (!isSignIn) {
      if (otpLoginForm) otpLoginForm.hidden = true;
      if (loginForm) loginForm.hidden = true;
    } else {
      setSignInStep(verifiedStep1Email ? authStep : "otp");
    }

    if (authCreateBar) authCreateBar.hidden = !isSignIn;
    if (authBackToSignInBar) authBackToSignInBar.hidden = isSignIn;

    if (authSwitchPrompt) {
      authSwitchPrompt.textContent = isCustomerReg
        ? "Already have a customer account?"
        : "Already have an account?";
    }

    if (isOwnerReg) {
      regOwnerNameInput?.focus();
    } else if (isCustomerReg) {
      regCustNameInput?.focus();
    } else if (authStep === "password" && verifiedStep1Email) {
      passwordInput?.focus();
    } else {
      otpEmailInput?.focus();
    }
  }

  // ---------------- Forgot Password Modal ----------------
  function openForgotModal(mode: "request" | "complete" = "request"): void {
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
        verifiedStep1Email ||
        emailInput?.value.trim() ||
        otpEmailInput?.value.trim() ||
        saved.gmailAddress ||
        getRememberedEmail() ||
        "";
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

  // Show Owner Login View immediately
  if (authView) authView.hidden = false;

  // Handle legacy signup email confirmation / recovery callback URLs cleanly
  const rawHash = typeof window !== "undefined" ? window.location.hash || "" : "";
  const rawSearch =
    typeof window !== "undefined" ? window.location.search || "" : "";
  const hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
  const searchParams = new URLSearchParams(rawSearch);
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
      let detectedRecovery =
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
          "This confirmation link expired or is invalid. Verify your Gmail address below using a 6-digit verification code.",
          "error"
        );
      } else if (verifiedEmail && detectedRecovery) {
        if (otpEmailInput) otpEmailInput.value = verifiedEmail;
        openForgotModal("complete");
      } else if (verifiedEmail) {
        if (otpEmailInput) otpEmailInput.value = verifiedEmail;
        showStatusMessage(
          "Owner email confirmed! Verify your Gmail address below with a 6-digit code to continue.",
          "success"
        );
      }
    })();
  } else if (isSupabaseConfigured()) {
    void (async () => {
      const existing = await hydrateOwnerSessionAsync();
      if (isAnyAccountAuthenticated(existing) && existing) {
        if (!isCustomerSession(existing)) {
          const claim = await claimActiveSessionAsync();
          if (!claim.allowed) {
            await signOutOwnerAsync();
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

  // Prefill remembered email (if user previously opted in) & restore persisted server-side limits
  const savedEmail = getRememberedEmail();
  if (savedEmail) {
    if (otpEmailInput && !otpEmailInput.value) otpEmailInput.value = savedEmail;
    if (rememberMeCheckbox) rememberMeCheckbox.checked = true;
    void syncPersistedLimitsForEmail(savedEmail, {
      checkLockout: true,
      checkLoginOtpCooldown: true,
    });
  }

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
          checkLoginOtpCooldown: true,
        });
      }
    } else {
      otpEmailInput.classList.remove("input-valid", "input-error");
    }
  });

  recoveryEmailInput?.addEventListener("input", () => {
    if (recoveryError) recoveryError.textContent = "";
    const typed = recoveryEmailInput.value.trim().toLowerCase();
    const valid = EMAIL_PATTERN.test(typed);
    recoveryEmailInput.classList.toggle("input-valid", valid);
    if (valid || !typed) recoveryEmailInput.classList.remove("input-error");
  });

  recoveryEmailInput?.addEventListener("blur", () => {
    const typed = recoveryEmailInput.value.trim().toLowerCase();
    if (typed) {
      const valid = EMAIL_PATTERN.test(typed);
      recoveryEmailInput.classList.toggle("input-valid", valid);
      recoveryEmailInput.classList.toggle("input-error", !valid);
      if (valid) {
        void syncPersistedLimitsForEmail(typed, {
          checkRecoveryCooldown: true,
        });
      }
    } else {
      recoveryEmailInput.classList.remove("input-valid", "input-error");
    }
  });

  // Live green validation for registration & password fields (no red errors while typing)
  passwordInput?.addEventListener("input", () => {
    if (passwordError) passwordError.textContent = "";
    const valid = passwordInput.value.length >= 6;
    passwordInput.classList.toggle("input-valid", valid);
    if (valid || !passwordInput.value) {
      passwordInput.classList.remove("input-error");
    }
  });

  regOwnerNameInput?.addEventListener("input", () => {
    if (regOwnerNameError) regOwnerNameError.textContent = "";
    const valid = regOwnerNameInput.value.trim().length >= 2;
    regOwnerNameInput.classList.toggle("input-valid", valid);
    if (valid || !regOwnerNameInput.value.trim()) {
      regOwnerNameInput.classList.remove("input-error");
    }
  });
  regOwnerNameInput?.addEventListener("blur", () => {
    const val = regOwnerNameInput.value.trim();
    const valid = val.length >= 2;
    regOwnerNameInput.classList.toggle("input-valid", valid);
    regOwnerNameInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regEmailInput?.addEventListener("input", () => {
    if (regEmailError) regEmailError.textContent = "";
    const valid = EMAIL_PATTERN.test(regEmailInput.value.trim().toLowerCase());
    regEmailInput.classList.toggle("input-valid", valid);
    if (valid || !regEmailInput.value.trim()) {
      regEmailInput.classList.remove("input-error");
    }
  });
  regEmailInput?.addEventListener("blur", () => {
    const val = regEmailInput.value.trim().toLowerCase();
    const valid = EMAIL_PATTERN.test(val);
    regEmailInput.classList.toggle("input-valid", valid);
    regEmailInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regConfirmPasswordInput?.addEventListener("input", () => {
    if (regConfirmPasswordError) regConfirmPasswordError.textContent = "";
    const pwd = regPasswordInput?.value || "";
    const confirm = regConfirmPasswordInput.value;
    const valid = confirm.length >= 8 && confirm === pwd;
    regConfirmPasswordInput.classList.toggle("input-valid", valid);
    if (valid || !confirm) {
      regConfirmPasswordInput.classList.remove("input-error");
    }
  });
  regConfirmPasswordInput?.addEventListener("blur", () => {
    const pwd = regPasswordInput?.value || "";
    const confirm = regConfirmPasswordInput.value;
    const valid = confirm.length >= 8 && confirm === pwd;
    regConfirmPasswordInput.classList.toggle("input-valid", valid);
    regConfirmPasswordInput.classList.toggle(
      "input-error",
      confirm.length > 0 && !valid
    );
  });

  changeEmailLink?.addEventListener("click", (e) => {
    e.preventDefault();
    verifiedStep1Email = null;
    clearErrors();
    if (passwordInput) passwordInput.value = "";
    if (emailInput) emailInput.value = "";
    setSignInStep("otp");
    otpEmailInput?.select();
  });

  bindPasswordToggle(passwordInput, togglePasswordBtn);
  bindPasswordToggle(regPasswordInput, toggleRegPasswordBtn);
  bindPasswordToggle(regCustPasswordInput, toggleRegCustPasswordBtn);
  bindPasswordToggle(recoveryNewPasswordInput, toggleRecoveryPasswordBtn);

  function handleCapsLock(event: KeyboardEvent): void {
    if (!capsLockWarning) return;
    if (typeof event.getModifierState === "function") {
      capsLockWarning.hidden = !event.getModifierState("CapsLock");
    }
  }
  passwordInput?.addEventListener("keydown", handleCapsLock);
  passwordInput?.addEventListener("keyup", handleCapsLock);
  passwordInput?.addEventListener("blur", () => {
    if (capsLockWarning) capsLockWarning.hidden = true;
  });

  regPasswordInput?.addEventListener("input", () => {
    if (regPasswordError) regPasswordError.textContent = "";
    const strength = evaluatePasswordStrength(regPasswordInput.value);
    const strongEnough =
      regPasswordInput.value.length >= 8 &&
      (strength.level === "fair" || strength.level === "strong");
    regPasswordInput.classList.toggle("input-valid", strongEnough);
    if (strongEnough || !regPasswordInput.value) {
      regPasswordInput.classList.remove("input-error");
    }
    if (!passwordStrengthBox || !passwordStrengthText) return;
    if (strength.level === "empty") {
      passwordStrengthBox.hidden = true;
      passwordStrengthBox.removeAttribute("data-level");
      passwordStrengthText.textContent = "";
    } else {
      passwordStrengthBox.hidden = false;
      passwordStrengthBox.setAttribute("data-level", strength.level);
      passwordStrengthText.textContent = strength.label;
    }
  });

  // Live green validation for Customer Registration inputs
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

  regCustCompanyInput?.addEventListener("input", () => {
    if (regCustCompanyError) regCustCompanyError.textContent = "";
    const val = regCustCompanyInput.value.trim();
    regCustCompanyInput.classList.toggle("input-valid", val.length >= 2);
  });

  regCustEmailInput?.addEventListener("input", () => {
    if (regCustEmailError) regCustEmailError.textContent = "";
    const valid = EMAIL_PATTERN.test(regCustEmailInput.value.trim().toLowerCase());
    regCustEmailInput.classList.toggle("input-valid", valid);
    if (valid || !regCustEmailInput.value.trim()) {
      regCustEmailInput.classList.remove("input-error");
    }
  });
  regCustEmailInput?.addEventListener("blur", () => {
    const val = regCustEmailInput.value.trim().toLowerCase();
    const valid = EMAIL_PATTERN.test(val);
    regCustEmailInput.classList.toggle("input-valid", valid);
    regCustEmailInput.classList.toggle("input-error", val.length > 0 && !valid);
  });

  regCustPasswordInput?.addEventListener("input", () => {
    if (regCustPasswordError) regCustPasswordError.textContent = "";
    const strength = evaluatePasswordStrength(regCustPasswordInput.value);
    const strongEnough =
      regCustPasswordInput.value.length >= 8 &&
      (strength.level === "fair" || strength.level === "strong");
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

  regCustConfirmPasswordInput?.addEventListener("input", () => {
    if (regCustConfirmPasswordError) regCustConfirmPasswordError.textContent = "";
    const pwd = regCustPasswordInput?.value || "";
    const confirm = regCustConfirmPasswordInput.value;
    const valid = confirm.length >= 8 && confirm === pwd;
    regCustConfirmPasswordInput.classList.toggle("input-valid", valid);
    if (valid || !confirm) {
      regCustConfirmPasswordInput.classList.remove("input-error");
    }
  });
  regCustConfirmPasswordInput?.addEventListener("blur", () => {
    const pwd = regCustPasswordInput?.value || "";
    const confirm = regCustConfirmPasswordInput.value;
    const valid = confirm.length >= 8 && confirm === pwd;
    regCustConfirmPasswordInput.classList.toggle("input-valid", valid);
    regCustConfirmPasswordInput.classList.toggle(
      "input-error",
      confirm.length > 0 && !valid
    );
  });

  openRegisterCustomerBtn?.addEventListener("click", () => {
    setAuthMode("register-customer");
  });
  openRegisterOwnerBtn?.addEventListener("click", () => {
    setAuthMode("register-owner");
  });
  backToSignInLink?.addEventListener("click", (e) => {
    e.preventDefault();
    setAuthMode("signin");
  });

  // ==========================================================================
  // TAB 1: SEND & VERIFY 6-DIGIT GMAIL OTP (SMTP BACKEND + SUPABASE SESSION)
  // ==========================================================================
  sendLoginOtpBtn?.addEventListener("click", async () => {
    if (!otpEmailInput) return;
    clearErrors();

    const cleanEmail = otpEmailInput.value.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (otpEmailError) {
        otpEmailError.textContent =
          "Please enter a valid registered Gmail address (e.g., owner@gmail.com).";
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
        // Failed SMTP delivery NEVER triggers a false cooldown!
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
      false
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
        otpEmailError.textContent = "Please enter a valid Gmail address.";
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

    // Step 1 verified: unlock Step 2 (Password Sign In) — do NOT redirect to dashboard yet
    stopAuthLockoutTimer();
    verifiedStep1Email = (result.email || cleanEmail).trim().toLowerCase();
    setSignInStep("password");
    showStatusMessage(
      "Email verified! Enter your password below to sign in.",
      "success"
    );
  });

  // ==========================================================================
  // STEP 2: PASSWORD SIGN-IN (Requires Verified Email from Step 1)
  // ==========================================================================
  loginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isAuthLockedOut || !emailInput || !passwordInput) return;

    clearErrors();

    if (!verifiedStep1Email) {
      setSignInStep("otp");
      showStatusMessage(
        "Please verify your Gmail address with a 6-digit verification code first.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    // Enforce the exact Gmail address verified in Step 1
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

      const isOperationalErr = /not confirmed|not configured|connect|network/i.test(
        result.error || ""
      );
      showStatusMessage(
        isOperationalErr && result.error
          ? result.error
          : "Invalid email or password. Please check your credentials and try again.",
        "error"
      );
      return;
    }

    // Owner accounts enforce the 3-slot concurrent session cap; Customer accounts route to Customer Portal
    const isCustomer = isCustomerSession(result.session);
    if (!isCustomer) {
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
    } else {
      setButtonLoading(loginBtn, false, "Signing In...", "SIGN IN");
    }

    await recordAuthAttemptOutcome(cleanEmail, "signin", true);
    await recordAuthAttemptOutcome(cleanEmail, "verify_attempt", true);
    stopAuthLockoutTimer();
    markLogin2FAVerified(result.session.email);
    saveRememberedEmail(formData.email, Boolean(formData.rememberMe));
    saveOwnerSession(result.session);

    if (!isCustomer) {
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
    }

    showStatusMessage(
      isCustomer
        ? `Welcome back, ${result.session.ownerName}! Opening Customer Account Portal...`
        : `Welcome back, ${result.session.ownerName}! Opening dashboard...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 300);
  });

  // ==========================================================================
  // OWNER ACCOUNT REGISTRATION
  // ==========================================================================
  registerForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (
      !regOwnerNameInput ||
      !regEmailInput ||
      !regMobileInput ||
      !regPasswordInput ||
      !regConfirmPasswordInput
    ) {
      return;
    }
    clearErrors();

    const regData: OwnerRegistrationValues = {
      ownerName: regOwnerNameInput.value,
      email: regEmailInput.value,
      mobileNumber: regMobileInput.value,
      password: regPasswordInput.value,
      confirmPassword: regConfirmPasswordInput.value,
    };

    const validation = validateOwnerRegistration(regData);
    if (!validation.isValid) {
      if (validation.errors.ownerName && regOwnerNameError) {
        regOwnerNameError.textContent = validation.errors.ownerName;
      }
      if (validation.errors.email && regEmailError) {
        regEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.mobileNumber && regMobileError) {
        regMobileError.textContent = validation.errors.mobileNumber;
      }
      if (validation.errors.password && regPasswordError) {
        regPasswordError.textContent = validation.errors.password;
      }
      if (validation.errors.confirmPassword && regConfirmPasswordError) {
        regConfirmPasswordError.textContent = validation.errors.confirmPassword;
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      registerOwnerBtn,
      true,
      "Creating Account...",
      "Create Owner Account"
    );
    const regResult = await registerOwnerAsync(regData);
    setButtonLoading(
      registerOwnerBtn,
      false,
      "Creating Account...",
      "Create Owner Account"
    );

    if (!regResult.success) {
      showStatusMessage(
        regResult.error || "Unable to create owner account.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    if (regResult.needsEmailConfirmation) {
      saveRememberedEmail(regData.email, true);
      verifiedStep1Email = null;
      setAuthMode("signin");
      if (otpEmailInput) otpEmailInput.value = regData.email.trim().toLowerCase();
      showStatusMessage(
        regResult.message ||
          "Owner account created! Check your Gmail inbox to activate your account.",
        "success"
      );
      return;
    }

    if (regResult.session) {
      const claim = await claimActiveSessionAsync();
      if (!claim.allowed) {
        await signOutOwnerAsync();
        setAuthMode("signin");
        showStatusMessage(
          claim.error ||
            `Owner account created, but maximum simultaneous active users reached (${claim.activeCount}/${claim.maxAllowed}). Please sign in once a slot opens.`,
          "error"
        );
        return;
      }
      markLogin2FAVerified(regResult.session.email);
      saveRememberedEmail(regResult.session.email, true);
      showStatusMessage(
        `Owner account created! Welcome, ${regResult.session.ownerName}.`,
        "success"
      );
      window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 450);
    }
  });

  // ==========================================================================
  // CUSTOMER ACCOUNT REGISTRATION
  // ==========================================================================
  registerCustomerForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (
      !regCustNameInput ||
      !regCustEmailInput ||
      !regCustMobileInput ||
      !regCustPasswordInput ||
      !regCustConfirmPasswordInput
    ) {
      return;
    }
    clearErrors();

    const regData: CustomerRegistrationValues = {
      fullName: regCustNameInput.value,
      companyName: regCustCompanyInput?.value || "",
      email: regCustEmailInput.value,
      mobileNumber: regCustMobileInput.value,
      password: regCustPasswordInput.value,
      confirmPassword: regCustConfirmPasswordInput.value,
    };

    const validation = validateCustomerRegistration(regData);
    if (!validation.isValid) {
      if (validation.errors.fullName && regCustNameError) {
        regCustNameError.textContent = validation.errors.fullName;
      }
      if (validation.errors.companyName && regCustCompanyError) {
        regCustCompanyError.textContent = validation.errors.companyName;
      }
      if (validation.errors.email && regCustEmailError) {
        regCustEmailError.textContent = validation.errors.email;
      }
      if (validation.errors.mobileNumber && regCustMobileError) {
        regCustMobileError.textContent = validation.errors.mobileNumber;
      }
      if (validation.errors.password && regCustPasswordError) {
        regCustPasswordError.textContent = validation.errors.password;
      }
      if (validation.errors.confirmPassword && regCustConfirmPasswordError) {
        regCustConfirmPasswordError.textContent = validation.errors.confirmPassword;
      }
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(
      registerCustomerBtn,
      true,
      "Creating Customer Account...",
      "Create Customer Account"
    );
    const regResult = await registerCustomerAsync(regData);
    setButtonLoading(
      registerCustomerBtn,
      false,
      "Creating Customer Account...",
      "Create Customer Account"
    );

    if (!regResult.success) {
      showStatusMessage(
        regResult.error || "Unable to create customer account.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    if (regResult.needsEmailConfirmation) {
      saveRememberedEmail(regData.email, true);
      verifiedStep1Email = null;
      setAuthMode("signin");
      if (otpEmailInput) otpEmailInput.value = regData.email.trim().toLowerCase();
      showStatusMessage(
        regResult.message ||
          "Customer account created! Check your Gmail inbox to activate your account.",
        "success"
      );
      return;
    }

    if (regResult.session) {
      markLogin2FAVerified(regResult.session.email);
      saveRememberedEmail(regResult.session.email, true);
      showStatusMessage(
        `Customer account created! Welcome, ${regResult.session.ownerName}. Opening your Customer Account Portal...`,
        "success"
      );
      window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 450);
    }
  });

  // ==========================================================================
  // FORGOT PASSWORD MODAL (6-DIGIT SMTP RECOVERY OTP -> SET NEW PASSWORD)
  // ==========================================================================
  forgotPasswordLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request");
  });
  forgotPasswordOtpLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal("request");
  });
  closeForgotModalBtn?.addEventListener("click", closeForgotModal);
  cancelForgotBtn?.addEventListener("click", closeForgotModal);
  cancelCompleteRecoveryBtn?.addEventListener("click", closeForgotModal);
  forgotModal?.addEventListener("click", (e) => {
    if (e.target === forgotModal) closeForgotModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && forgotModal && !forgotModal.hidden) {
      closeForgotModal();
    }
  });

  // Send 6-Digit Password Reset Code via SMTP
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
      true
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

  // Verify 6-Digit Password Reset Code -> Open Set New Password Form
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

    openForgotModal("complete");
  });

  // Mode B: Complete Password Recovery after 6-Digit Reset Code Verified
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
        res.message ||
        "Password updated! You can now sign in with your new password.";
      completeRecoverySuccess.hidden = false;
    }
    window.setTimeout(() => {
      closeForgotModal();
      showStatusMessage(
        "Password updated! You can now sign in with your new password.",
        "success"
      );
    }, 1100);
  });

  return {
    resetToSignInMode: () => {
      verifiedStep1Email = null;
      setAuthMode("signin");
      setSignInStep("otp");
      loginOtpGrid.clear();
      if (passwordInput) passwordInput.value = "";
    },
    showStatusMessage,
  };
}
