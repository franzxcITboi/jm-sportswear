// ============================================================================
// JM MAKER SPORTSWEAR — PRE-LOGIN MAGIC LINK GATE & OWNER LOGIN CONTROLLER
// Flow:
//   1. Pre-Login Verification Pop-Up (#siteOtpGate): Owner enters registered
//      Gmail and clicks "Send Magic Verification Link". Clicking the real
//      Supabase Magic Link in Gmail unlocks the Owner Login Page.
//   2. Owner Login Page (#authView): Owner signs in with Gmail + Password
//      (or creates an email-verified owner account / resets password via
//      Magic Reset Link). Zero 6-digit OTP inputs anywhere on the site.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  clearOwnerSession,
  completePasswordRecoveryAsync,
  evaluatePasswordStrength,
  getRememberedEmail,
  registerOwnerAsync,
  saveOwnerSession,
  saveRememberedEmail,
  signInOwnerAsync,
  validateLoginForm,
  validateOwnerRegistration,
} from "../services/authService";
import {
  clearLogin2FAVerified,
  getOwner2FASettings,
  getRecentMagicLinkLoginVerification,
  isLogin2FAVerified,
  MAGIC_LINK_LOGIN_VERIFIED_KEY,
  MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
  markLogin2FAVerified,
  recordMagicLinkLoginVerified,
  requestMagicLink,
  saveOwner2FASettings,
  VERIFICATION_BROADCAST_CHANNEL,
} from "../services/otpService";
import {
  appendAuditLog,
  loadSystemState,
  saveSystemState,
} from "../store/systemStore";
import type {
  LoginFormValues,
  OwnerRegistrationValues,
  OwnerSession,
} from "../types/auth.types";
import { formatTimeNow } from "../utils/formatters";
import { bindLivePhMobileValidation } from "../utils/phoneValidation";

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
  // ---------------- Pre-Login Magic Link Gate Pop-Up ----------------
  const siteOtpGate = document.querySelector<HTMLDivElement>("#siteOtpGate");
  const otpGateCard = document.querySelector<HTMLDivElement>("#otpGateCard");
  const otpGateStatus = document.querySelector<HTMLDivElement>("#otpGateStatus");
  const siteOtpGateForm =
    document.querySelector<HTMLFormElement>("#siteOtpGateForm");
  const gateGmailInput =
    document.querySelector<HTMLInputElement>("#gateGmailInput");
  const gateGmailError =
    document.querySelector<HTMLSpanElement>("#gateGmailError");
  const gateSendLinkBtn =
    document.querySelector<HTMLButtonElement>("#gateSendLinkBtn");
  const gateCooldownText =
    document.querySelector<HTMLSpanElement>("#gateCooldownText");
  const gateNoticeBox = document.querySelector<HTMLDivElement>("#gateNoticeBox");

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

  const authSwitchPrompt =
    document.querySelector<HTMLSpanElement>("#authSwitchPrompt");
  const toggleAuthModeLink = document.querySelector<HTMLAnchorElement>(
    "#toggleAuthModeLink"
  );

  // ---------------- Forgot Password Modal (Magic Reset Link + Set New Password) ----------------
  const forgotPasswordLink = document.querySelector<HTMLAnchorElement>(
    "#forgotPasswordLink"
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
  const sendRecoveryBtn =
    document.querySelector<HTMLButtonElement>("#sendRecoveryBtn");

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

  // ---------------- State ----------------
  let isRegisterMode = false;
  let failedAttempts = 0;
  let isLockedOut = false;
  let gateLinkSentAt = 0;

  // Live Philippine +63 mobile validation on Registration mobile contact field
  bindLivePhMobileValidation(regMobileInput, regMobileError, true);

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
      emailError,
      passwordError,
      regOwnerNameError,
      regEmailError,
      regMobileError,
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
    const labelSpan = btn.querySelector<HTMLSpanElement>(".btn-text");
    btn.disabled = true;
    if (labelSpan) labelSpan.textContent = `Resend Link (${left}s)`;
    else btn.textContent = `Resend Link (${left}s)`;

    const id = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        window.clearInterval(id);
        cooldownTimers.delete(btn);
        btn.disabled = false;
        if (labelSpan) labelSpan.textContent = defaultLabel;
        else btn.textContent = defaultLabel;
      } else if (labelSpan) {
        labelSpan.textContent = `Resend Link (${left}s)`;
      } else {
        btn.textContent = `Resend Link (${left}s)`;
      }
    }, 1000);
    cooldownTimers.set(btn, id);
  }

  // ---------------- PRE-LOGIN MAGIC LINK GATE LOGIC ----------------
  function showGateStatus(message: string, type: "error" | "success"): void {
    if (!otpGateStatus) return;
    otpGateStatus.textContent = message;
    otpGateStatus.className = `status-banner status-${type}`;
    otpGateStatus.hidden = false;
  }

  function openPreLoginMagicLinkGate(): void {
    const latest2fa = getOwner2FASettings();
    const remembered = getRememberedEmail();
    if (gateGmailInput) {
      gateGmailInput.value = latest2fa.gmailAddress || remembered || "";
    }
    if (gateNoticeBox) {
      gateNoticeBox.hidden = true;
      gateNoticeBox.textContent = "";
    }
    if (gateCooldownText) gateCooldownText.textContent = "";
    if (gateGmailError) gateGmailError.textContent = "";
    if (otpGateStatus) otpGateStatus.hidden = true;

    if (siteOtpGate) siteOtpGate.hidden = false;
    if (authView) authView.hidden = true;
    window.setTimeout(() => gateGmailInput?.focus(), 60);
  }

  function revealLoginPageAfterMagicLink(): void {
    if (siteOtpGate) siteOtpGate.hidden = true;
    if (authView) authView.hidden = false;
    emailInput?.focus();
  }

  function openForgotModal(mode: "request" | "complete" = "request"): void {
    if (!forgotModal) return;
    const saved = getOwner2FASettings();
    if (forgotModalTitle) {
      forgotModalTitle.textContent =
        mode === "complete" ? "Set New Owner Password" : "Reset Owner Password";
    }
    if (forgotForm) forgotForm.hidden = mode !== "request";
    if (completeRecoveryForm) completeRecoveryForm.hidden = mode !== "complete";

    if (recoveryEmailInput) {
      recoveryEmailInput.value =
        emailInput?.value.trim() || saved.gmailAddress || getRememberedEmail() || "";
    }
    if (recoveryNewPasswordInput) recoveryNewPasswordInput.value = "";
    if (recoveryConfirmPasswordInput) recoveryConfirmPasswordInput.value = "";
    [
      recoveryError,
      recoveryNewPasswordError,
      recoveryConfirmPasswordError,
    ].forEach((el) => {
      if (el) el.textContent = "";
    });
    if (recoverySuccess) recoverySuccess.hidden = true;
    if (completeRecoverySuccess) completeRecoverySuccess.hidden = true;

    forgotModal.hidden = false;
    if (mode === "complete") recoveryNewPasswordInput?.focus();
    else recoveryEmailInput?.focus();
  }

  function closeForgotModal(): void {
    if (forgotModal) forgotModal.hidden = true;
  }

  // Verify returning Supabase Email Verification / Signup Confirmation / Password Recovery URLs
  // strictly against a genuine Supabase Auth session on the exact originating page.
  const rawHash = typeof window !== "undefined" ? window.location.hash || "" : "";
  const rawSearch =
    typeof window !== "undefined" ? window.location.search || "" : "";
  const hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
  const searchParams = new URLSearchParams(rawSearch);
  const callbackErrorCode = (
    hashParams.get("error_code") ||
    searchParams.get("error_code") ||
    hashParams.get("error") ||
    searchParams.get("error") ||
    ""
  ).toLowerCase();
  const callbackErrorDesc =
    hashParams.get("error_description") ||
    searchParams.get("error_description") ||
    "";
  const verifyFlowParam = (searchParams.get("verify_flow") || "").toLowerCase();
  const isRecoveryCallback =
    /type=recovery/i.test(rawHash) ||
    searchParams.get("type") === "recovery" ||
    verifyFlowParam === "password_reset";

  const hasSupabaseCallback =
    typeof window !== "undefined" &&
    (Boolean(callbackErrorDesc) ||
      Boolean(callbackErrorCode) ||
      Boolean(verifyFlowParam) ||
      /access_token=|type=magiclink|type=signup|type=recovery|type=email/i.test(
        rawHash
      ) ||
      /[?&](code|token_hash)=/i.test(rawSearch));

  function formatVerificationCallbackError(code: string, desc: string): string {
    const cleanDesc = desc.replace(/\+/g, " ").trim();
    if (
      code.includes("expired") ||
      /expired/i.test(cleanDesc)
    ) {
      return "Your verification link has expired. Please request a fresh verification link below.";
    }
    if (
      code.includes("invalid") ||
      code.includes("access_denied") ||
      /invalid|already|used/i.test(cleanDesc)
    ) {
      return "This verification link is invalid or has already been used. If your email is already verified, request a new link or sign in.";
    }
    return cleanDesc
      ? `${cleanDesc}. Please request a fresh verification link below.`
      : "Verification link expired or invalid. Please request a fresh verification link below.";
  }

  if (hasSupabaseCallback) {
    openPreLoginMagicLinkGate();
    void (async () => {
      if (callbackErrorDesc || callbackErrorCode) {
        try {
          window.history.replaceState({}, document.title, window.location.pathname);
        } catch {
          // ignore
        }
        showGateStatus(
          formatVerificationCallbackError(callbackErrorCode, callbackErrorDesc),
          "error"
        );
        return;
      }

      let verifiedEmail = "";
      let detectedRecovery = isRecoveryCallback;

      if (isSupabaseConfigured() && supabase) {
        // Subscribe before getSession() so PASSWORD_RECOVERY events are never missed
        const { data: recoverySub } = supabase.auth.onAuthStateChange(
          (event) => {
            if (event === "PASSWORD_RECOVERY") {
              detectedRecovery = true;
            }
          }
        );

        const { data } = await supabase.auth.getSession();
        if (data.session?.user?.email) {
          verifiedEmail = data.session.user.email.trim().toLowerCase();
        } else {
          // Wait briefly for supabase-js async URL hash/code exchange (detectSessionInUrl)
          const res = await new Promise<{ email: string; recovery: boolean }>(
            (resolve) => {
              let settled = false;
              const finish = (email: string, recovery: boolean): void => {
                if (settled) return;
                settled = true;
                sub?.subscription.unsubscribe();
                resolve({ email, recovery });
              };
              const { data: sub } = supabase!.auth.onAuthStateChange(
                (event, sess) => {
                  if (event === "PASSWORD_RECOVERY") {
                    finish(sess?.user?.email?.trim().toLowerCase() || "", true);
                  } else if (sess?.user?.email) {
                    finish(
                      sess.user.email.trim().toLowerCase(),
                      detectedRecovery
                    );
                  }
                }
              );
              window.setTimeout(async () => {
                const retry = await supabase!.auth.getSession();
                finish(
                  retry.data.session?.user?.email?.trim().toLowerCase() || "",
                  detectedRecovery
                );
              }, 1800);
            }
          );
          verifiedEmail = res.email;
          detectedRecovery = res.recovery || detectedRecovery;
        }
        recoverySub?.subscription.unsubscribe();

        // For regular verification / signup confirmation, sign out the temporary
        // link-only session so Step 2 (Owner Gmail + Password) is still enforced.
        // For Password Recovery, keep the session momentarily so updateUser() succeeds.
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

      if (verifiedEmail) {
        markLogin2FAVerified(verifiedEmail);
        if (!detectedRecovery) {
          recordMagicLinkLoginVerified(verifiedEmail);
        }
        saveOwner2FASettings({
          preferredMethod: "gmail",
          gmailAddress: verifiedEmail,
          enabled: true,
        });
        if (emailInput) emailInput.value = verifiedEmail;
        revealLoginPageAfterMagicLink();

        if (detectedRecovery) {
          openForgotModal("complete");
          showStatusMessage(
            "Password reset link verified! Please set your new password.",
            "success"
          );
        } else if (verifyFlowParam === "owner_register") {
          showStatusMessage(
            "Owner account verified! Please sign in with your password to continue.",
            "success"
          );
        } else {
          showStatusMessage(
            "Email verified! Please sign in with your password to continue.",
            "success"
          );
        }
      } else if (isLogin2FAVerified()) {
        // Already verified in this session — avoid redirect loop or misleading error
        revealLoginPageAfterMagicLink();
        showStatusMessage(
          "Your email is already verified. Please sign in with your password.",
          "success"
        );
      } else {
        showGateStatus(
          "This verification link is invalid, expired, or has already been used. Please request a fresh verification link below.",
          "error"
        );
      }
    })();
  } else if (isLogin2FAVerified()) {
    revealLoginPageAfterMagicLink();
  } else {
    openPreLoginMagicLinkGate();
  }

  // Auto-unlock this tab immediately if the owner completes verification in another tab
  function checkCrossTabMagicLinkUnlock(): void {
    if (!gateLinkSentAt || isLogin2FAVerified()) return;
    const verifiedEmail = getRecentMagicLinkLoginVerification(gateLinkSentAt);
    if (!verifiedEmail) return;
    gateLinkSentAt = 0;
    markLogin2FAVerified(verifiedEmail);
    if (emailInput) emailInput.value = verifiedEmail;
    revealLoginPageAfterMagicLink();
    showStatusMessage(
      "Email verified! Please sign in with your password to continue.",
      "success"
    );
  }

  window.addEventListener("storage", (event) => {
    if (event.key === MAGIC_LINK_LOGIN_VERIFIED_KEY) {
      checkCrossTabMagicLinkUnlock();
    }
  });
  window.addEventListener("focus", checkCrossTabMagicLinkUnlock);
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const loginSyncChannel = new BroadcastChannel(
        VERIFICATION_BROADCAST_CHANNEL
      );
      loginSyncChannel.onmessage = (ev: MessageEvent) => {
        if (ev.data?.type === "login_verified") {
          checkCrossTabMagicLinkUnlock();
        }
      };
    }
  } catch {
    // Fallback to storage & focus events
  }

  reopenOtpGateLink?.addEventListener("click", (e) => {
    e.preventDefault();
    gateLinkSentAt = 0;
    clearLogin2FAVerified();
    openPreLoginMagicLinkGate();
  });

  // Send Magic Verification Link submit
  siteOtpGateForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (gateGmailError) gateGmailError.textContent = "";
    if (otpGateStatus) otpGateStatus.hidden = true;

    const destination = gateGmailInput?.value || "";

    setButtonLoading(
      gateSendLinkBtn,
      true,
      "Sending Verification Link...",
      "Send Verification Link"
    );

    const res = await requestMagicLink({
      email: destination,
      purpose: "login_gate",
      originPath: window.location.pathname,
    });

    setButtonLoading(
      gateSendLinkBtn,
      false,
      "Sending Verification Link...",
      "Send Verification Link"
    );

    if (!res.success) {
      if (gateCooldownText) gateCooldownText.textContent = "";
      if (gateGmailError) {
        gateGmailError.textContent =
          res.error || "Unable to send verification link.";
      }
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          gateSendLinkBtn,
          res.cooldownRemainingSeconds,
          "Resend Verification Link"
        );
      }
      shakeEl(otpGateCard);
      return;
    }

    gateLinkSentAt = Date.now();
    saveOwner2FASettings({
      preferredMethod: "gmail",
      gmailAddress: destination.trim().toLowerCase(),
      enabled: true,
    });

    if (gateCooldownText) {
      gateCooldownText.textContent = `Verification link sent to ${res.maskedEmail}`;
    }
    if (gateNoticeBox) {
      gateNoticeBox.hidden = false;
      gateNoticeBox.textContent =
        res.notice ||
        `Verification link sent to ${res.maskedEmail}. Open your Gmail inbox (or spam folder) and click the Sign In link to continue.`;
    }

    startResendCooldown(
      gateSendLinkBtn,
      MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
      "Resend Verification Link"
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

  // ---------------- SIGN-IN SUBMIT (After Pre-Login Magic Link Verification) ----------------
  loginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isLockedOut || !emailInput || !passwordInput) return;

    if (!isLogin2FAVerified()) {
      openPreLoginMagicLinkGate();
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
      `${result.session.ownerName} signed in after email verification at ${formatTimeNow()}.`,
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

  // ---------------- OWNER ACCOUNT REGISTRATION (Email Magic Link Verified) ----------------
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
      "Create Account & Send Verification Link"
    );
    const regResult = await registerOwnerAsync(regData);
    setButtonLoading(
      registerOwnerBtn,
      false,
      "Creating Account...",
      "Create Account & Send Verification Link"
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
      setAuthMode(false);
      if (emailInput) emailInput.value = regData.email.trim().toLowerCase();
      showStatusMessage(
        regResult.message ||
          "Owner account created! Click the verification link sent to your Gmail to activate and sign in.",
        "success"
      );
      return;
    }

    if (regResult.session) {
      markLogin2FAVerified(regResult.session.email);
      saveRememberedEmail(regResult.session.email, true);
      showStatusMessage(
        `Owner account created and verified! Welcome, ${regResult.session.ownerName}.`,
        "success"
      );
      window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 550);
    }
  });

  // ---------------- FORGOT PASSWORD MODAL (Magic Reset Link) ----------------
  forgotPasswordLink?.addEventListener("click", (e) => {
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

  // Mode A: Request Password Reset Magic Link
  forgotForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (!recoveryEmailInput) return;
    if (recoveryError) recoveryError.textContent = "";
    if (recoverySuccess) recoverySuccess.hidden = true;

    setButtonLoading(
      sendRecoveryBtn,
      true,
      "Sending Reset Link...",
      "Send Reset Link"
    );
    const res = await requestMagicLink({
      email: recoveryEmailInput.value,
      purpose: "password_reset",
      originPath: window.location.pathname,
    });
    setButtonLoading(
      sendRecoveryBtn,
      false,
      "Sending Reset Link...",
      "Send Reset Link"
    );

    if (!res.success) {
      if (recoveryError) {
        recoveryError.textContent =
          res.error || "Unable to send password reset link.";
      }
      if (res.cooldownRemainingSeconds) {
        startResendCooldown(
          sendRecoveryBtn,
          res.cooldownRemainingSeconds,
          "Resend Reset Link"
        );
      }
      return;
    }

    if (recoverySuccess) {
      recoverySuccess.textContent =
        res.notice ||
        "Password reset link sent! Check your Gmail inbox and click the link to set your new password.";
      recoverySuccess.hidden = false;
    }
    startResendCooldown(
      sendRecoveryBtn,
      MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
      "Resend Reset Link"
    );
  });

  // Mode B: Complete Password Recovery after clicking Recovery Magic Link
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
      "Update Owner Password"
    );
    const res = await completePasswordRecoveryAsync(
      recoveryNewPasswordInput.value,
      recoveryConfirmPasswordInput.value
    );
    setButtonLoading(
      updatePasswordBtn,
      false,
      "Updating Password...",
      "Update Owner Password"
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
        "Owner password updated! You can now sign in with your new password.";
      completeRecoverySuccess.hidden = false;
    }
    window.setTimeout(() => {
      closeForgotModal();
      showStatusMessage(
        "Password updated! Please sign in with your new password.",
        "success"
      );
    }, 1200);
  });

  return {
    resetToSignInMode: () => {
      setAuthMode(false);
      if (passwordInput) passwordInput.value = "";
    },
    showStatusMessage,
  };
}
