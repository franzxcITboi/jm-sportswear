// ============================================================================
// JM MAKER SPORTSWEAR — PRE-LOGIN 2FA OTP GATE & OWNER LOGIN CONTROLLER
// Flow:
//   1. Pre-Login Verification Pop-Up (#siteOtpGate): Owner verifies Gmail or
//      Philippine Mobile (+63) via 6-digit OTP BEFORE entering the Login Page.
//   2. Owner Login Page (#authView): Owner signs in with Gmail + Password
//      (or creates an OTP-verified owner account / resets password via OTP).
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  clearOwnerSession,
  evaluatePasswordStrength,
  getRememberedEmail,
  registerOwnerAsync,
  resetOwnerPasswordAsync,
  saveOwnerSession,
  saveRememberedEmail,
  signInOwnerAsync,
  validateLoginForm,
  validateOwnerRegistration,
} from "../services/authService";
import {
  clearLogin2FAVerified,
  getOwner2FASettings,
  isLogin2FAVerified,
  markLogin2FAVerified,
  OTP_RESEND_COOLDOWN_SECONDS,
  requestOtpCode,
  saveOwner2FASettings,
  verifyOtpCode,
} from "../services/otpService";
import {
  appendAuditLog,
  loadSystemState,
  saveSystemState,
} from "../store/systemStore";
import type {
  LoginFormValues,
  OtpChannel,
  OwnerRegistrationValues,
  OwnerSession,
} from "../types/auth.types";
import { formatTimeNow } from "../utils/formatters";
import {
  bindLivePhMobileValidation,
  validatePhMobileNumber,
} from "../utils/phoneValidation";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 15;

export interface LoginControllerCallbacks {
  onAuthenticated: (session: OwnerSession) => void;
}

export interface LoginControllerAPI {
  resetToSignInMode: () => void;
  showStatusMessage: (message: string, type: "error" | "success") => void;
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

export function initLoginController(
  callbacks: LoginControllerCallbacks
): LoginControllerAPI {
  // ---------------- Pre-Login 2FA OTP Gate Pop-Up ----------------
  const siteOtpGate = document.querySelector<HTMLDivElement>("#siteOtpGate");
  const otpGateCard = document.querySelector<HTMLDivElement>("#otpGateCard");
  const otpGateStatus = document.querySelector<HTMLDivElement>("#otpGateStatus");
  const siteOtpGateForm =
    document.querySelector<HTMLFormElement>("#siteOtpGateForm");
  const gateGmailTab =
    document.querySelector<HTMLButtonElement>("#gateGmailTab");
  const gateMobileTab =
    document.querySelector<HTMLButtonElement>("#gateMobileTab");
  const gateGmailWrap = document.querySelector<HTMLDivElement>("#gateGmailWrap");
  const gateMobileWrap =
    document.querySelector<HTMLDivElement>("#gateMobileWrap");
  const gateGmailInput =
    document.querySelector<HTMLInputElement>("#gateGmailInput");
  const gateMobileInput =
    document.querySelector<HTMLInputElement>("#gateMobileInput");
  const gateGmailError =
    document.querySelector<HTMLSpanElement>("#gateGmailError");
  const gateMobileError =
    document.querySelector<HTMLSpanElement>("#gateMobileError");
  const gateSendOtpBtn =
    document.querySelector<HTMLButtonElement>("#gateSendOtpBtn");
  const gateCooldownText =
    document.querySelector<HTMLSpanElement>("#gateCooldownText");
  const gateNoticeBox = document.querySelector<HTMLDivElement>("#gateNoticeBox");
  const gateOtpCodeInput =
    document.querySelector<HTMLInputElement>("#gateOtpCodeInput");
  const gateOtpCodeError =
    document.querySelector<HTMLSpanElement>("#gateOtpCodeError");
  const gateVerifyBtn =
    document.querySelector<HTMLButtonElement>("#gateVerifyBtn");

  // ---------------- Login Page Elements ----------------
  const authView = document.querySelector<HTMLDivElement>("#authView");
  const loginCard = document.querySelector<HTMLDivElement>(".login-card");
  const statusBanner = document.querySelector<HTMLDivElement>("#statusBanner");

  const loginForm = document.querySelector<HTMLFormElement>("#loginForm");
  const emailInput = document.querySelector<HTMLInputElement>("#email");
  const passwordInput = document.querySelector<HTMLInputElement>("#password");
  const rememberMeCheckbox =
    document.querySelector<HTMLInputElement>("#rememberMe");
  const reopenOtpGateLink =
    document.querySelector<HTMLAnchorElement>("#reopenOtpGateLink");
  const togglePasswordBtn =
    document.querySelector<HTMLButtonElement>("#togglePasswordBtn");
  const capsLockWarning =
    document.querySelector<HTMLSpanElement>("#capsLockWarning");
  const emailError = document.querySelector<HTMLSpanElement>("#emailError");
  const passwordError =
    document.querySelector<HTMLSpanElement>("#passwordError");
  const loginBtn = document.querySelector<HTMLButtonElement>("#loginBtn");
  const loginBtnText = loginBtn?.querySelector<HTMLSpanElement>(".btn-text");

  // Registration Form (OTP-Verified)
  const registerForm =
    document.querySelector<HTMLFormElement>("#registerOwnerForm");
  const regOwnerNameInput =
    document.querySelector<HTMLInputElement>("#regOwnerName");
  const regEmailInput = document.querySelector<HTMLInputElement>("#regEmail");
  const regMobileInput = document.querySelector<HTMLInputElement>("#regMobile");
  const regChannelGmailBtn = document.querySelector<HTMLButtonElement>(
    "#regChannelGmailBtn"
  );
  const regChannelMobileBtn = document.querySelector<HTMLButtonElement>(
    "#regChannelMobileBtn"
  );
  const regSendOtpBtn =
    document.querySelector<HTMLButtonElement>("#regSendOtpBtn");
  const regOtpStatusText =
    document.querySelector<HTMLSpanElement>("#regOtpStatusText");
  const regOtpNoticeBox =
    document.querySelector<HTMLDivElement>("#regOtpNoticeBox");
  const regOtpCodeInput =
    document.querySelector<HTMLInputElement>("#regOtpCode");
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
  const regOtpError = document.querySelector<HTMLSpanElement>("#regOtpError");
  const regPasswordError =
    document.querySelector<HTMLSpanElement>("#regPasswordError");
  const regConfirmPasswordError = document.querySelector<HTMLSpanElement>(
    "#regConfirmPasswordError"
  );
  const registerOwnerBtn =
    document.querySelector<HTMLButtonElement>("#registerOwnerBtn");

  const authSwitchPrompt =
    document.querySelector<HTMLSpanElement>("#authSwitchPrompt");
  const toggleAuthModeLink = document.querySelector<HTMLAnchorElement>(
    "#toggleAuthModeLink"
  );

  // Forgot Password Modal (OTP-Verified)
  const forgotPasswordLink = document.querySelector<HTMLAnchorElement>(
    "#forgotPasswordLink"
  );
  const forgotModal = document.querySelector<HTMLDivElement>("#forgotModal");
  const closeForgotModalBtn = document.querySelector<HTMLButtonElement>(
    "#closeForgotModalBtn"
  );
  const cancelForgotBtn =
    document.querySelector<HTMLButtonElement>("#cancelForgotBtn");
  const forgotForm = document.querySelector<HTMLFormElement>("#forgotForm");
  const forgotChannelGmailBtn = document.querySelector<HTMLButtonElement>(
    "#forgotChannelGmailBtn"
  );
  const forgotChannelMobileBtn = document.querySelector<HTMLButtonElement>(
    "#forgotChannelMobileBtn"
  );
  const recoveryEmailInput =
    document.querySelector<HTMLInputElement>("#recoveryEmail");
  const recoveryMobileWrap =
    document.querySelector<HTMLDivElement>("#recoveryMobileWrap");
  const recoveryMobileInput =
    document.querySelector<HTMLInputElement>("#recoveryMobile");
  const recoveryMobileError = document.querySelector<HTMLSpanElement>(
    "#recoveryMobileError"
  );
  const recoverySendOtpBtn =
    document.querySelector<HTMLButtonElement>("#recoverySendOtpBtn");
  const recoveryOtpStatus =
    document.querySelector<HTMLSpanElement>("#recoveryOtpStatus");
  const recoveryOtpNoticeBox = document.querySelector<HTMLDivElement>(
    "#recoveryOtpNoticeBox"
  );
  const recoveryOtpCodeInput =
    document.querySelector<HTMLInputElement>("#recoveryOtpCode");
  const recoveryOtpError =
    document.querySelector<HTMLSpanElement>("#recoveryOtpError");
  const recoveryNewPasswordInput = document.querySelector<HTMLInputElement>(
    "#recoveryNewPassword"
  );
  const toggleRecoveryPasswordBtn = document.querySelector<HTMLButtonElement>(
    "#toggleRecoveryPasswordBtn"
  );
  const recoveryError =
    document.querySelector<HTMLSpanElement>("#recoveryError");
  const recoveryNewPasswordError = document.querySelector<HTMLSpanElement>(
    "#recoveryNewPasswordError"
  );
  const recoverySuccess =
    document.querySelector<HTMLDivElement>("#recoverySuccess");

  // ---------------- State ----------------
  const saved2fa = getOwner2FASettings();
  let gateChannel: OtpChannel = saved2fa.preferredMethod || "gmail";
  let gateChallengeId = "";

  let isRegisterMode = false;
  let failedAttempts = 0;
  let isLockedOut = false;

  let regChannel: OtpChannel = "gmail";
  let regChallengeId = "";

  let forgotChannel: OtpChannel = "gmail";
  let forgotChallengeId = "";

  // ---------------- Live Philippine +63 Phone & OTP Numeric Sanitization ----------------
  bindLivePhMobileValidation(gateMobileInput, gateMobileError, true);
  bindLivePhMobileValidation(regMobileInput, regMobileError, true);
  bindLivePhMobileValidation(recoveryMobileInput, recoveryMobileError, true);

  [gateOtpCodeInput, regOtpCodeInput, recoveryOtpCodeInput].forEach((input) => {
    input?.addEventListener("input", () => {
      const digitsOnly = input.value.replace(/\D/g, "").slice(0, 6);
      if (digitsOnly !== input.value) {
        input.value = digitsOnly;
      }
    });
  });

  // ---------------- Helper Functions ----------------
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
      emailError,
      passwordError,
      regOwnerNameError,
      regEmailError,
      regMobileError,
      regOtpError,
      regPasswordError,
      regConfirmPasswordError,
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

  const cooldownTimers = new Map<HTMLButtonElement, number>();
  function startResendCooldown(
    btn: HTMLButtonElement | null,
    seconds: number,
    defaultLabel: string
  ): void {
    if (!btn) return;
    const prev = cooldownTimers.get(btn);
    if (prev) window.clearInterval(prev);
    let left = Math.max(1, seconds);
    btn.disabled = true;
    btn.textContent = `Resend (${left}s)`;
    const id = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        window.clearInterval(id);
        cooldownTimers.delete(btn);
        btn.disabled = false;
        btn.textContent = defaultLabel;
      } else {
        btn.textContent = `Resend (${left}s)`;
      }
    }, 1000);
    cooldownTimers.set(btn, id);
  }

  // ---------------- PRE-LOGIN OTP GATE LOGIC ----------------
  function setGateChannel(ch: OtpChannel): void {
    gateChannel = ch;
    gateGmailTab?.classList.toggle("active", ch === "gmail");
    gateMobileTab?.classList.toggle("active", ch === "mobile");
    if (gateGmailWrap) gateGmailWrap.hidden = ch !== "gmail";
    if (gateMobileWrap) gateMobileWrap.hidden = ch !== "mobile";
    if (gateGmailError) gateGmailError.textContent = "";
    if (gateMobileError) gateMobileError.textContent = "";
    if (gateOtpCodeError) gateOtpCodeError.textContent = "";
  }

  function showGateStatus(message: string, type: "error" | "success"): void {
    if (!otpGateStatus) return;
    otpGateStatus.textContent = message;
    otpGateStatus.className = `status-banner status-${type}`;
    otpGateStatus.hidden = false;
  }

  function openPreLoginOtpGate(): void {
    const latest2fa = getOwner2FASettings();
    const remembered = getRememberedEmail();
    if (gateGmailInput) {
      gateGmailInput.value = latest2fa.gmailAddress || remembered || "";
    }
    if (gateMobileInput) {
      gateMobileInput.value = latest2fa.mobileNumber || "";
    }
    if (gateOtpCodeInput) gateOtpCodeInput.value = "";
    if (gateNoticeBox) {
      gateNoticeBox.hidden = true;
      gateNoticeBox.textContent = "";
    }
    if (gateCooldownText) gateCooldownText.textContent = "";
    if (otpGateStatus) otpGateStatus.hidden = true;
    gateChallengeId = "";
    setGateChannel(latest2fa.preferredMethod || "gmail");

    if (siteOtpGate) siteOtpGate.hidden = false;
    if (authView) authView.hidden = true;
    window.setTimeout(() => {
      if (gateChannel === "gmail") gateGmailInput?.focus();
      else gateMobileInput?.focus();
    }, 60);
  }

  function revealLoginPageAfterOtp(): void {
    if (siteOtpGate) siteOtpGate.hidden = true;
    if (authView) authView.hidden = false;
    emailInput?.focus();
  }

  // Verify returning Supabase email verification links strictly against a real Supabase session
  // (prevents forged ?code= query strings from bypassing Pre-Login 2FA while cleanly supporting
  // Supabase Free Plan magic links AND Custom SMTP 6-digit email OTPs).
  const rawHash = typeof window !== "undefined" ? window.location.hash || "" : "";
  const rawSearch = typeof window !== "undefined" ? window.location.search || "" : "";
  const hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
  const searchParams = new URLSearchParams(rawSearch);
  const callbackErrorDesc =
    hashParams.get("error_description") || searchParams.get("error_description") || "";

  const hasSupabaseCallback =
    typeof window !== "undefined" &&
    (Boolean(callbackErrorDesc) ||
      /access_token=|type=magiclink|type=signup|type=recovery/i.test(rawHash) ||
      /[?&]code=/i.test(rawSearch));

  if (hasSupabaseCallback) {
    openPreLoginOtpGate();
    void (async () => {
      if (callbackErrorDesc) {
        try {
          window.history.replaceState({}, document.title, window.location.pathname);
        } catch {
          // ignore
        }
        showGateStatus(
          `${callbackErrorDesc.replace(/\+/g, " ")}. Please request a fresh verification email below.`,
          "error"
        );
        return;
      }

      let verifiedEmail = "";
      if (isSupabaseConfigured() && supabase) {
        const { data } = await supabase.auth.getSession();
        if (data.session?.user?.email) {
          verifiedEmail = data.session.user.email.trim().toLowerCase();
        } else {
          // Wait briefly for supabase-js async URL hash/code exchange (detectSessionInUrl)
          verifiedEmail = await new Promise<string>((resolve) => {
            let settled = false;
            const finish = (val: string): void => {
              if (settled) return;
              settled = true;
              sub?.subscription.unsubscribe();
              resolve(val);
            };
            const { data: sub } = supabase!.auth.onAuthStateChange(
              (_event, sess) => {
                if (sess?.user?.email) {
                  finish(sess.user.email.trim().toLowerCase());
                }
              }
            );
            window.setTimeout(async () => {
              const retry = await supabase!.auth.getSession();
              finish(retry.data.session?.user?.email?.trim().toLowerCase() || "");
            }, 1800);
          });
        }

        if (verifiedEmail) {
          // Clear temporary OTP-only session so Step 2 (Gmail + Password) is still enforced
          await supabase.auth.signOut({ scope: "local" });
          clearOwnerSession();
        }
      }
      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch {
        // ignore
      }
      if (verifiedEmail) {
        markLogin2FAVerified(verifiedEmail, "gmail");
        saveOwner2FASettings({
          preferredMethod: "gmail",
          gmailAddress: verifiedEmail,
          enabled: true,
        });
        if (emailInput) emailInput.value = verifiedEmail;
        revealLoginPageAfterOtp();
        showStatusMessage(
          "Email verification confirmed! Please sign in with your password to continue.",
          "success"
        );
      } else {
        showGateStatus(
          "Verification link expired or invalid. Please request a fresh verification email below.",
          "error"
        );
      }
    })();
  } else if (isLogin2FAVerified()) {
    revealLoginPageAfterOtp();
  } else {
    openPreLoginOtpGate();
  }

  gateGmailTab?.addEventListener("click", () => setGateChannel("gmail"));
  gateMobileTab?.addEventListener("click", () => setGateChannel("mobile"));

  reopenOtpGateLink?.addEventListener("click", (e) => {
    e.preventDefault();
    clearLogin2FAVerified();
    openPreLoginOtpGate();
  });

  gateSendOtpBtn?.addEventListener("click", async () => {
    if (!gateSendOtpBtn) return;
    if (gateGmailError) gateGmailError.textContent = "";
    if (gateMobileError) gateMobileError.textContent = "";
    if (gateOtpCodeError) gateOtpCodeError.textContent = "";
    if (otpGateStatus) otpGateStatus.hidden = true;

    const destination =
      gateChannel === "gmail"
        ? gateGmailInput?.value || ""
        : gateMobileInput?.value || "";

    if (gateChannel === "mobile") {
      const check = validatePhMobileNumber(destination, true);
      if (!check.valid) {
        if (gateMobileError) {
          gateMobileError.textContent = check.error || "Invalid mobile number.";
        }
        shakeEl(otpGateCard);
        return;
      }
    }

    gateSendOtpBtn.disabled = true;
    if (gateCooldownText) gateCooldownText.textContent = "Sending...";

    const res = await requestOtpCode({
      channel: gateChannel,
      destination,
      purpose: "login_2fa",
    });

    if (!res.success || !res.challengeId) {
      gateSendOtpBtn.disabled = false;
      if (gateCooldownText) gateCooldownText.textContent = "";
      if (gateChannel === "gmail" && gateGmailError) {
        gateGmailError.textContent = res.error || "Invalid Gmail address.";
      } else if (gateOtpCodeError) {
        gateOtpCodeError.textContent = res.error || "Unable to send code.";
      }
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          gateSendOtpBtn,
          res.cooldownRemainingSeconds,
          "Resend 6-Digit Code"
        );
      }
      shakeEl(otpGateCard);
      return;
    }

    gateChallengeId = res.challengeId;
    if (gateCooldownText) {
      gateCooldownText.textContent = `Sent to ${res.maskedDestination}`;
    }
    if (gateNoticeBox) {
      gateNoticeBox.hidden = false;
      gateNoticeBox.textContent =
        res.notice ||
        `A 6-digit verification code has been sent to ${res.maskedDestination}. Check your ${
          gateChannel === "gmail" ? "Gmail inbox" : "SMS messages"
        } and enter it below.`;
    }
    startResendCooldown(
      gateSendOtpBtn,
      OTP_RESEND_COOLDOWN_SECONDS,
      "Resend 6-Digit Code"
    );
    gateOtpCodeInput?.focus();
  });

  siteOtpGateForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (gateOtpCodeError) gateOtpCodeError.textContent = "";
    if (otpGateStatus) otpGateStatus.hidden = true;

    if (!gateChallengeId) {
      if (gateOtpCodeError) {
        gateOtpCodeError.textContent = "Click 'Send 6-Digit Code' first.";
      }
      shakeEl(otpGateCard);
      return;
    }

    setButtonLoading(
      gateVerifyBtn,
      true,
      "Verifying...",
      "Verify & Continue to Login"
    );
    const verifyRes = await verifyOtpCode({
      challengeId: gateChallengeId,
      code: gateOtpCodeInput?.value || "",
    });
    setButtonLoading(
      gateVerifyBtn,
      false,
      "Verifying...",
      "Verify & Continue to Login"
    );

    if (!verifyRes.success) {
      if (gateOtpCodeError) {
        gateOtpCodeError.textContent =
          verifyRes.error || "Invalid verification code.";
      }
      shakeEl(otpGateCard);
      return;
    }

    // Clear the temporary OTP-only Supabase session so the owner must still
    // complete Step 2 (Gmail + Password) on the Login Page before entering dashboard.html.
    if (isSupabaseConfigured() && supabase) {
      await supabase.auth.signOut({ scope: "local" });
    }
    clearOwnerSession();

    const verifiedDest =
      gateChannel === "gmail"
        ? (gateGmailInput?.value || "").trim().toLowerCase()
        : validatePhMobileNumber(gateMobileInput?.value || "", false).normalized;

    saveOwner2FASettings({
      preferredMethod: gateChannel,
      gmailAddress:
        gateChannel === "gmail"
          ? verifiedDest
          : getOwner2FASettings().gmailAddress,
      mobileNumber:
        gateChannel === "mobile"
          ? verifiedDest
          : getOwner2FASettings().mobileNumber,
      enabled: true,
    });

    markLogin2FAVerified(verifiedDest, gateChannel);

    // Pre-fill verified Gmail on Login Form for convenience
    if (gateChannel === "gmail" && emailInput && verifiedDest) {
      emailInput.value = verifiedDest;
    }

    revealLoginPageAfterOtp();
    showStatusMessage(
      `${gateChannel === "gmail" ? "Gmail" : "Mobile (+63)"} verified! Please sign in to continue.`,
      "success"
    );
  });

  // ---------------- LOGIN & ACCOUNT MODE SWITCHING ----------------
  function setAuthMode(registerMode: boolean): void {
    isRegisterMode = registerMode;
    clearErrors();
    if (loginForm) loginForm.hidden = registerMode;
    if (registerForm) registerForm.hidden = !registerMode;

    if (authSwitchPrompt && toggleAuthModeLink) {
      if (registerMode) {
        authSwitchPrompt.textContent = "Already have an owner account?";
        toggleAuthModeLink.textContent = "Back to Sign In";
        regOwnerNameInput?.focus();
      } else {
        authSwitchPrompt.textContent = "Setting up your owner login?";
        toggleAuthModeLink.textContent = "Create Account";
        emailInput?.focus();
      }
    }
  }

  function startLockoutCountdown(): void {
    isLockedOut = true;
    let remaining = LOCKOUT_SECONDS;
    if (loginBtn) loginBtn.disabled = true;

    const tick = (): void => {
      if (loginBtnText) loginBtnText.textContent = `Locked (${remaining}s)`;
      showStatusMessage(
        `Too many failed sign-in attempts. Please wait ${remaining} seconds.`,
        "error"
      );

      if (remaining <= 0) {
        isLockedOut = false;
        failedAttempts = 0;
        if (loginBtn) loginBtn.disabled = false;
        if (loginBtnText) loginBtnText.textContent = "Sign In";
        hideStatusBanner();
        return;
      }
      remaining -= 1;
      window.setTimeout(tick, 1000);
    };
    tick();
  }

  const savedEmail = getRememberedEmail();
  if (savedEmail && emailInput && rememberMeCheckbox && !emailInput.value) {
    emailInput.value = savedEmail;
    rememberMeCheckbox.checked = true;
  }

  bindPasswordToggle(passwordInput, togglePasswordBtn);
  bindPasswordToggle(regPasswordInput, toggleRegPasswordBtn);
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
    if (!passwordStrengthBox || !passwordStrengthText) return;
    const strength = evaluatePasswordStrength(regPasswordInput.value);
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

  toggleAuthModeLink?.addEventListener("click", (e) => {
    e.preventDefault();
    setAuthMode(!isRegisterMode);
  });

  // ---------------- SIGN-IN SUBMIT (After Pre-Login OTP Verification) ----------------
  loginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isLockedOut || !emailInput || !passwordInput) return;

    // Extra safety check: ensure pre-login OTP verification was completed
    if (!isLogin2FAVerified()) {
      openPreLoginOtpGate();
      return;
    }

    clearErrors();

    const formData: LoginFormValues = {
      email: emailInput.value,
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

    setButtonLoading(loginBtn, true, "Signing In...", "Sign In");
    const result = await signInOwnerAsync(formData);
    setButtonLoading(loginBtn, false, "Signing In...", "Sign In");

    if (!result.authenticated || !result.session) {
      failedAttempts += 1;
      shakeEl(loginCard);
      if (failedAttempts >= MAX_FAILED_ATTEMPTS) {
        startLockoutCountdown();
        return;
      }
      const attemptsLeft = MAX_FAILED_ATTEMPTS - failedAttempts;
      showStatusMessage(
        `${result.error || "Invalid credentials."} (${attemptsLeft} attempt${
          attemptsLeft === 1 ? "" : "s"
        } left)`,
        "error"
      );
      return;
    }

    failedAttempts = 0;
    saveRememberedEmail(formData.email, Boolean(formData.rememberMe));
    saveOwnerSession(result.session);

    const sysState = loadSystemState();
    appendAuditLog(
      sysState,
      "Authentication",
      `${result.session.ownerName} signed in after 2FA OTP verification at ${formatTimeNow()}.`,
      {
        actorName: result.session.ownerName,
        actorRole: "owner_manager",
        actionType: "login",
      }
    );
    saveSystemState(sysState);

    showStatusMessage(
      `Welcome back, ${result.session.ownerName}! Opening dashboard...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 350);
  });

  // ---------------- OWNER ACCOUNT REGISTRATION (OTP-VERIFIED) ----------------
  function setRegChannel(ch: OtpChannel): void {
    regChannel = ch;
    regChannelGmailBtn?.classList.toggle("active", ch === "gmail");
    regChannelMobileBtn?.classList.toggle("active", ch === "mobile");
    if (regOtpError) regOtpError.textContent = "";
  }
  regChannelGmailBtn?.addEventListener("click", () => setRegChannel("gmail"));
  regChannelMobileBtn?.addEventListener("click", () => setRegChannel("mobile"));

  regSendOtpBtn?.addEventListener("click", async () => {
    if (!regSendOtpBtn) return;
    if (regOtpError) regOtpError.textContent = "";
    if (regEmailError) regEmailError.textContent = "";
    if (regMobileError) regMobileError.textContent = "";

    const dest =
      regChannel === "gmail"
        ? regEmailInput?.value || ""
        : regMobileInput?.value || "";

    regSendOtpBtn.disabled = true;
    if (regOtpStatusText) regOtpStatusText.textContent = "Sending...";

    const res = await requestOtpCode({
      channel: regChannel,
      destination: dest,
      purpose: "owner_register",
    });

    if (!res.success || !res.challengeId) {
      regSendOtpBtn.disabled = false;
      if (regOtpStatusText) regOtpStatusText.textContent = "";
      if (regOtpError) regOtpError.textContent = res.error || "Unable to send OTP.";
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          regSendOtpBtn,
          res.cooldownRemainingSeconds,
          "Resend Verification Code"
        );
      }
      return;
    }

    regChallengeId = res.challengeId;
    if (regOtpStatusText) {
      regOtpStatusText.textContent = `Sent to ${res.maskedDestination}`;
    }
    if (regOtpNoticeBox) {
      regOtpNoticeBox.hidden = false;
      regOtpNoticeBox.textContent =
        res.notice ||
        `A 6-digit verification code has been sent to ${res.maskedDestination}. Check your ${
          regChannel === "gmail" ? "Gmail inbox" : "SMS messages"
        } and enter it below.`;
    }
    startResendCooldown(
      regSendOtpBtn,
      OTP_RESEND_COOLDOWN_SECONDS,
      "Resend Verification Code"
    );
    regOtpCodeInput?.focus();
  });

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

    let otpVerified = false;
    if (regChallengeId && regOtpCodeInput?.value.trim()) {
      const otpCheck = await verifyOtpCode({
        challengeId: regChallengeId,
        code: regOtpCodeInput.value,
      });
      if (otpCheck.success) {
        otpVerified = true;
      } else if (regOtpError) {
        regOtpError.textContent = otpCheck.error || "Invalid OTP code.";
        shakeEl(loginCard);
        return;
      }
    }

    const regData: OwnerRegistrationValues = {
      ownerName: regOwnerNameInput.value,
      email: regEmailInput.value,
      mobileNumber: regMobileInput.value,
      preferred2faMethod: regChannel,
      password: regPasswordInput.value,
      confirmPassword: regConfirmPasswordInput.value,
      otpVerified,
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
      if (validation.errors.otp && regOtpError) {
        regOtpError.textContent = validation.errors.otp;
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
      "Verify OTP & Create Owner Account"
    );
    const regResult = await registerOwnerAsync(regData);
    setButtonLoading(
      registerOwnerBtn,
      false,
      "Creating Account...",
      "Verify OTP & Create Owner Account"
    );

    if (!regResult.success || !regResult.session) {
      showStatusMessage(
        regResult.error || "Unable to create owner account.",
        "error"
      );
      shakeEl(loginCard);
      return;
    }

    markLogin2FAVerified(regResult.session.email, regChannel);
    saveRememberedEmail(regResult.session.email, true);
    showStatusMessage(
      `Owner account created and verified! Welcome, ${regResult.session.ownerName}.`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 550);
  });

  // ---------------- FORGOT PASSWORD MODAL (OTP-VERIFIED) ----------------
  function setForgotChannel(ch: OtpChannel): void {
    forgotChannel = ch;
    forgotChannelGmailBtn?.classList.toggle("active", ch === "gmail");
    forgotChannelMobileBtn?.classList.toggle("active", ch === "mobile");
    if (recoveryMobileWrap) recoveryMobileWrap.hidden = ch !== "mobile";
    if (recoveryOtpError) recoveryOtpError.textContent = "";
  }
  forgotChannelGmailBtn?.addEventListener("click", () => setForgotChannel("gmail"));
  forgotChannelMobileBtn?.addEventListener("click", () => setForgotChannel("mobile"));

  function openForgotModal(): void {
    if (!forgotModal) return;
    forgotChallengeId = "";
    const saved = getOwner2FASettings();
    setForgotChannel(saved.preferredMethod || "gmail");
    if (recoveryEmailInput && emailInput?.value.trim()) {
      recoveryEmailInput.value = emailInput.value.trim();
    } else if (recoveryEmailInput && saved.gmailAddress) {
      recoveryEmailInput.value = saved.gmailAddress;
    }
    if (recoveryMobileInput) recoveryMobileInput.value = saved.mobileNumber || "";
    if (recoveryOtpCodeInput) recoveryOtpCodeInput.value = "";
    if (recoveryNewPasswordInput) recoveryNewPasswordInput.value = "";
    if (recoveryOtpStatus) recoveryOtpStatus.textContent = "";
    if (recoveryOtpNoticeBox) {
      recoveryOtpNoticeBox.hidden = true;
      recoveryOtpNoticeBox.textContent = "";
    }
    [
      recoveryError,
      recoveryMobileError,
      recoveryOtpError,
      recoveryNewPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
    if (recoverySuccess) recoverySuccess.hidden = true;
    forgotModal.hidden = false;
    recoveryEmailInput?.focus();
  }

  function closeForgotModal(): void {
    if (forgotModal) forgotModal.hidden = true;
  }

  forgotPasswordLink?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotModal();
  });
  closeForgotModalBtn?.addEventListener("click", closeForgotModal);
  cancelForgotBtn?.addEventListener("click", closeForgotModal);
  forgotModal?.addEventListener("click", (e) => {
    if (e.target === forgotModal) closeForgotModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && forgotModal && !forgotModal.hidden) {
      closeForgotModal();
    }
  });

  recoverySendOtpBtn?.addEventListener("click", async () => {
    if (!recoverySendOtpBtn) return;
    if (recoveryOtpError) recoveryOtpError.textContent = "";
    if (recoveryError) recoveryError.textContent = "";
    if (recoveryMobileError) recoveryMobileError.textContent = "";

    const dest =
      forgotChannel === "gmail"
        ? recoveryEmailInput?.value || ""
        : recoveryMobileInput?.value || "";

    recoverySendOtpBtn.disabled = true;
    if (recoveryOtpStatus) recoveryOtpStatus.textContent = "Sending...";

    const res = await requestOtpCode({
      channel: forgotChannel,
      destination: dest,
      purpose: "password_reset",
    });

    if (!res.success || !res.challengeId) {
      recoverySendOtpBtn.disabled = false;
      if (recoveryOtpStatus) recoveryOtpStatus.textContent = "";
      if (recoveryOtpError) {
        recoveryOtpError.textContent = res.error || "Unable to send OTP.";
      }
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          recoverySendOtpBtn,
          res.cooldownRemainingSeconds,
          "Resend 6-Digit Code"
        );
      }
      return;
    }

    forgotChallengeId = res.challengeId;
    if (recoveryOtpStatus) {
      recoveryOtpStatus.textContent = `Sent to ${res.maskedDestination}`;
    }
    if (recoveryOtpNoticeBox) {
      recoveryOtpNoticeBox.hidden = false;
      recoveryOtpNoticeBox.textContent =
        res.notice ||
        `A 6-digit recovery code has been sent to ${res.maskedDestination}. Check your ${
          forgotChannel === "gmail" ? "Gmail inbox" : "SMS messages"
        } and enter it below.`;
    }
    startResendCooldown(
      recoverySendOtpBtn,
      OTP_RESEND_COOLDOWN_SECONDS,
      "Resend 6-Digit Code"
    );
    recoveryOtpCodeInput?.focus();
  });

  forgotForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (!recoveryEmailInput || !recoveryNewPasswordInput) return;

    [
      recoveryError,
      recoveryMobileError,
      recoveryOtpError,
      recoveryNewPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
    if (recoverySuccess) recoverySuccess.hidden = true;

    let otpVerified = false;
    if (forgotChallengeId && recoveryOtpCodeInput?.value.trim()) {
      const otpCheck = await verifyOtpCode({
        challengeId: forgotChallengeId,
        code: recoveryOtpCodeInput.value,
      });
      if (otpCheck.success) {
        otpVerified = true;
      } else if (recoveryOtpError) {
        recoveryOtpError.textContent = otpCheck.error || "Invalid OTP code.";
        return;
      }
    }

    const result = await resetOwnerPasswordAsync({
      email: recoveryEmailInput.value,
      mobileNumber: recoveryMobileInput?.value || "",
      verificationChannel: forgotChannel,
      newPassword: recoveryNewPasswordInput.value,
      otpVerified,
    });

    if (!result.success) {
      if (result.errorFields?.email && recoveryError) {
        recoveryError.textContent = result.errorFields.email;
      }
      if (result.errorFields?.mobileNumber && recoveryMobileError) {
        recoveryMobileError.textContent = result.errorFields.mobileNumber;
      }
      if (result.errorFields?.otp && recoveryOtpError) {
        recoveryOtpError.textContent = result.errorFields.otp;
      }
      if (result.errorFields?.newPassword && recoveryNewPasswordError) {
        recoveryNewPasswordError.textContent = result.errorFields.newPassword;
      }
      return;
    }

    if (recoverySuccess) {
      recoverySuccess.textContent =
        result.message || "Owner password updated! You can now sign in.";
      recoverySuccess.hidden = false;
    }
  });

  return {
    resetToSignInMode: () => {
      setAuthMode(false);
      if (passwordInput) passwordInput.value = "";
    },
    showStatusMessage,
  };
}
