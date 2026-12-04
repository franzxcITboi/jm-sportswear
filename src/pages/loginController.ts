// ============================================================================
// JM MAKER SPORTSWEAR — OWNER LOGIN, RATE LIMITING, PROGRESSIVE LOCKOUT &
// CROSS-DEVICE AUTHENTICATION HANDOFF CONTROLLER
//
// Features:
//   - Direct Email + Password Auth (works immediately when Magic Link is OFF)
//   - Server-enforced 30-minute verification resend cooldown (separate from lockout,
//     survives refreshes, never triggered on failed sends, never blocks valid codes)
//   - Server-enforced progressive lockout (1m -> 5m -> 10m -> 15m -> 30m cap)
//   - Secure Cross-Device Authentication Handoff (PC <-> Mobile Gmail):
//     Zero token sharing across devices; single-use hashed 6-char pairing code;
//     mobile temporary link session signed out immediately upon approval;
//     PC establishes its own genuine Supabase Auth session.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  approveCrossDeviceHandoffFromMobile,
  cancelCrossDeviceHandoff,
  claimCrossDeviceHandoffOnOrigin,
  clearPcHandoffContext,
  completeSameDeviceHandoff,
  createCrossDeviceHandoff,
  fetchAuthLimitStatus,
  formatDurationCompact,
  loadPcHandoffContext,
  type PcHandoffSessionContext,
  pollCrossDeviceHandoffStatus,
  recordAuthAttemptOutcome,
} from "../services/authRateLimitService";
import {
  clearOwnerSession,
  completePasswordRecoveryAsync,
  evaluatePasswordStrength,
  getRememberedEmail,
  hydrateOwnerSessionAsync,
  isSessionAuthenticated,
  registerOwnerAsync,
  saveOwnerSession,
  saveRememberedEmail,
  signInOwnerAsync,
  validateLoginForm,
  validateOwnerRegistration,
} from "../services/authService";
import {
  getOwner2FASettings,
  MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
  markLogin2FAVerified,
  requestMagicLink,
  saveOwner2FASettings,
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

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HANDOFF_POLL_INTERVAL_MS = 3000;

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

function formatPairingCodeDisplay(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (clean.length === 6) {
    return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  }
  return clean;
}

export function initLoginController(
  callbacks: LoginControllerCallbacks
): LoginControllerAPI {
  // ---------------- Login Page Elements ----------------
  const authView = document.querySelector<HTMLDivElement>("#authView");
  const loginCard = document.querySelector<HTMLDivElement>(".login-card");
  const statusBanner = document.querySelector<HTMLDivElement>("#statusBanner");

  const loginForm = document.querySelector<HTMLFormElement>("#loginForm");
  const emailInput = document.querySelector<HTMLInputElement>("#email");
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

  // ---------------- Cross-Device Email Link Handoff (PC Panel) ----------------
  const toggleHandoffPanelBtn = document.querySelector<HTMLButtonElement>(
    "#toggleHandoffPanelBtn"
  );
  const emailHandoffPanel =
    document.querySelector<HTMLDivElement>("#emailHandoffPanel");
  const closeHandoffPanelBtn = document.querySelector<HTMLButtonElement>(
    "#closeHandoffPanelBtn"
  );
  const handoffEmailInput =
    document.querySelector<HTMLInputElement>("#handoffEmailInput");
  const handoffEmailError =
    document.querySelector<HTMLSpanElement>("#handoffEmailError");
  const handoffStatusBox =
    document.querySelector<HTMLDivElement>("#handoffStatusBox");
  const handoffCooldownNote = document.querySelector<HTMLDivElement>(
    "#handoffCooldownNote"
  );
  const sendHandoffLinkBtn = document.querySelector<HTMLButtonElement>(
    "#sendHandoffLinkBtn"
  );
  const cancelHandoffBtn =
    document.querySelector<HTMLButtonElement>("#cancelHandoffBtn");

  const pcPairingBox = document.querySelector<HTMLDivElement>("#pcPairingBox");
  const pcPairingCodeInput = document.querySelector<HTMLInputElement>(
    "#pcPairingCodeInput"
  );
  const pcPairingPasswordInput = document.querySelector<HTMLInputElement>(
    "#pcPairingPasswordInput"
  );
  const pcPairingError =
    document.querySelector<HTMLSpanElement>("#pcPairingError");
  const pcClaimHandoffBtn =
    document.querySelector<HTMLButtonElement>("#pcClaimHandoffBtn");
  const pcCancelPairingBtn = document.querySelector<HTMLButtonElement>(
    "#pcCancelPairingBtn"
  );

  // ---------------- Mobile Cross-Device Approval Modal ----------------
  const mobileHandoffBackdrop = document.querySelector<HTMLDivElement>(
    "#mobileHandoffBackdrop"
  );
  const closeMobileHandoffBtn = document.querySelector<HTMLButtonElement>(
    "#closeMobileHandoffBtn"
  );
  const mobileHandoffEmail = document.querySelector<HTMLElement>(
    "#mobileHandoffEmail"
  );
  const mobileHandoffStatus = document.querySelector<HTMLDivElement>(
    "#mobileHandoffStatus"
  );
  const mobileHandoffConfirmStep = document.querySelector<HTMLDivElement>(
    "#mobileHandoffConfirmStep"
  );
  const mobileApproveHandoffBtn = document.querySelector<HTMLButtonElement>(
    "#mobileApproveHandoffBtn"
  );
  const mobileDenyHandoffBtn = document.querySelector<HTMLButtonElement>(
    "#mobileDenyHandoffBtn"
  );
  const mobilePairingResultBox = document.querySelector<HTMLDivElement>(
    "#mobilePairingResultBox"
  );
  const mobilePairingCodeValue = document.querySelector<HTMLDivElement>(
    "#mobilePairingCodeValue"
  );
  const mobilePairingExpiryText = document.querySelector<HTMLParagraphElement>(
    "#mobilePairingExpiryText"
  );
  const mobileHandoffDoneBtn = document.querySelector<HTMLButtonElement>(
    "#mobileHandoffDoneBtn"
  );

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

  // ---------------- Forgot Password Modal ----------------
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
  const recoveryCooldownNote = document.querySelector<HTMLDivElement>(
    "#recoveryCooldownNote"
  );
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

  // ---------------- Controller State ----------------
  let isRegisterMode = false;
  let isLockedOut = false;
  let signinLockoutTimerId: number | null = null;
  let pcHandoffPollTimerId: number | null = null;
  let mobileExpiryTimerId: number | null = null;
  let activeMobileHandoffId: string | null = null;
  let activeMobileSessionOpen = false;
  let verifiedHandoffEmailInMemory: string | null = null;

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

  function setHandoffStatus(
    message: string,
    tone: "info" | "success" | "error" = "info"
  ): void {
    if (!handoffStatusBox) return;
    if (!message) {
      handoffStatusBox.hidden = true;
      handoffStatusBox.textContent = "";
      handoffStatusBox.className = "handoff-status-box";
      return;
    }
    handoffStatusBox.textContent = message;
    handoffStatusBox.className =
      tone === "success"
        ? "handoff-status-box is-success"
        : tone === "error"
        ? "handoff-status-box is-error"
        : "handoff-status-box";
    handoffStatusBox.hidden = false;
  }

  function setMobileHandoffStatus(
    message: string,
    type: "error" | "success" | ""
  ): void {
    if (!mobileHandoffStatus) return;
    if (!message || !type) {
      mobileHandoffStatus.hidden = true;
      mobileHandoffStatus.textContent = "";
      return;
    }
    mobileHandoffStatus.textContent = message;
    mobileHandoffStatus.className = `status-banner status-${type}`;
    mobileHandoffStatus.hidden = false;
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
      handoffEmailError,
      pcPairingError,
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

  // ---------------- 30-Minute Server-Synced Resend Cooldown Timer ----------------
  // Strictly SEPARATE from progressive lockout — only disables the resend button,
  // never disables entering an existing pairing code, OTP, or password.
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
    notePrefix = "Next resend available in"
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
      if (labelSpan) labelSpan.textContent = `Resend (${compact})`;
      else btn.textContent = `Resend (${compact})`;
      if (noteEl) {
        noteEl.textContent = `${notePrefix} ${compact}. You can still use the verification email or pairing code already sent.`;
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
  function stopSigninLockoutTimer(): void {
    if (signinLockoutTimerId !== null) {
      window.clearInterval(signinLockoutTimerId);
      signinLockoutTimerId = null;
    }
    isLockedOut = false;
    if (loginBtn) loginBtn.disabled = false;
    if (loginBtnText) loginBtnText.textContent = "Sign In";
  }

  function startProgressiveLockoutCountdown(seconds: number): void {
    stopSigninLockoutTimer();
    let remaining = Math.max(1, Math.ceil(seconds));
    isLockedOut = true;
    if (loginBtn) loginBtn.disabled = true;

    const renderTick = (): void => {
      const compact = formatDurationCompact(remaining);
      if (loginBtnText) loginBtnText.textContent = `Locked (${compact})`;
      showStatusMessage(
        `Too many failed sign-in attempts. Please wait ${compact} before trying again.`,
        "error"
      );
    };

    renderTick();
    signinLockoutTimerId = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        stopSigninLockoutTimer();
        hideStatusBanner();
      } else {
        renderTick();
      }
    }, 1000);
  }

  async function syncPersistedLimitsForEmail(
    rawEmail: string,
    options?: {
      checkSigninLockout?: boolean;
      checkHandoffCooldown?: boolean;
      checkRecoveryCooldown?: boolean;
    }
  ): Promise<void> {
    const clean = rawEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(clean)) return;

    if (options?.checkSigninLockout || options?.checkHandoffCooldown) {
      const status = await fetchAuthLimitStatus(clean, "login_gate");
      if (options?.checkSigninLockout) {
        if (status.signinLockedSeconds > 0) {
          startProgressiveLockoutCountdown(status.signinLockedSeconds);
        } else if (isLockedOut) {
          stopSigninLockoutTimer();
        }
      }
      if (options?.checkHandoffCooldown) {
        if (status.cooldownRemainingSeconds > 0) {
          startResendCooldown(
            sendHandoffLinkBtn,
            status.cooldownRemainingSeconds,
            "Send Verification Link",
            handoffCooldownNote,
            "30-minute resend cooldown active — next verification link available in"
          );
        } else {
          clearResendCooldown(
            sendHandoffLinkBtn,
            "Send Verification Link",
            handoffCooldownNote
          );
        }
      }
    }

    if (options?.checkRecoveryCooldown) {
      const recStatus = await fetchAuthLimitStatus(clean, "password_reset");
      if (recStatus.cooldownRemainingSeconds > 0) {
        startResendCooldown(
          sendRecoveryBtn,
          recStatus.cooldownRemainingSeconds,
          "Send Reset Link",
          recoveryCooldownNote,
          "30-minute resend cooldown active — next password reset link available in"
        );
      } else {
        clearResendCooldown(
          sendRecoveryBtn,
          "Send Reset Link",
          recoveryCooldownNote
        );
      }
    }
  }

  // ---------------- PC Cross-Device Handoff Polling ----------------
  function stopPcHandoffPolling(): void {
    if (pcHandoffPollTimerId !== null) {
      window.clearInterval(pcHandoffPollTimerId);
      pcHandoffPollTimerId = null;
    }
  }

  function showPcPairingBox(ctx: PcHandoffSessionContext): void {
    if (emailHandoffPanel) emailHandoffPanel.hidden = false;
    if (handoffEmailInput && !handoffEmailInput.value) {
      handoffEmailInput.value = ctx.email;
    }
    if (cancelHandoffBtn) cancelHandoffBtn.hidden = true;
    if (pcPairingBox) pcPairingBox.hidden = false;
    if (pcPairingError) pcPairingError.textContent = "";
    setHandoffStatus(
      "Mobile verification approved! Enter the 6-character pairing code shown on your phone and your Owner Password below to complete sign-in on this PC.",
      "success"
    );
    pcPairingCodeInput?.focus();
  }

  async function pollActivePcHandoffOnce(): Promise<void> {
    const ctx = loadPcHandoffContext();
    if (!ctx) {
      stopPcHandoffPolling();
      return;
    }

    const res = await pollCrossDeviceHandoffStatus(
      ctx.handoffId,
      ctx.deviceNonce
    );

    if (res.status === "mobile_verified") {
      stopPcHandoffPolling();
      showPcPairingBox(ctx);
      return;
    }

    if (res.status === "completed") {
      stopPcHandoffPolling();
      clearPcHandoffContext();
      if (pcPairingBox) pcPairingBox.hidden = true;
      if (cancelHandoffBtn) cancelHandoffBtn.hidden = true;
      if (emailInput && !emailInput.value) emailInput.value = ctx.email;
      setHandoffStatus(
        "Email verification completed! Sign in with your Owner Password above.",
        "success"
      );
      return;
    }

    if (res.status === "cancelled") {
      stopPcHandoffPolling();
      clearPcHandoffContext();
      verifiedHandoffEmailInMemory = null;
      if (pcPairingBox) pcPairingBox.hidden = true;
      if (cancelHandoffBtn) cancelHandoffBtn.hidden = true;
      setHandoffStatus(
        "Verification request was cancelled. You may sign in directly with your Owner Password above.",
        "error"
      );
      return;
    }

    if (res.status === "expired" || res.status === "invalid") {
      stopPcHandoffPolling();
      clearPcHandoffContext();
      verifiedHandoffEmailInMemory = null;
      if (pcPairingBox) pcPairingBox.hidden = true;
      if (cancelHandoffBtn) cancelHandoffBtn.hidden = true;
      setHandoffStatus(
        "This verification request has expired. Please sign in with your password or start a new request when available.",
        "error"
      );
    }
  }

  function startPcHandoffPolling(ctx: PcHandoffSessionContext): void {
    stopPcHandoffPolling();
    if (emailHandoffPanel) emailHandoffPanel.hidden = false;
    if (handoffEmailInput) handoffEmailInput.value = ctx.email;
    if (cancelHandoffBtn) cancelHandoffBtn.hidden = false;
    setHandoffStatus(
      `Waiting for Gmail verification for ${ctx.email}. Open the link on this PC or in your mobile Gmail app — this PC updates automatically.`,
      "info"
    );
    void pollActivePcHandoffOnce();
    pcHandoffPollTimerId = window.setInterval(() => {
      void pollActivePcHandoffOnce();
    }, HANDOFF_POLL_INTERVAL_MS);
  }

  // Trigger an instant status poll whenever the owner switches back to the PC browser tab
  window.addEventListener("focus", () => {
    if (loadPcHandoffContext() && pcHandoffPollTimerId !== null) {
      void pollActivePcHandoffOnce();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      loadPcHandoffContext() &&
      pcHandoffPollTimerId !== null
    ) {
      void pollActivePcHandoffOnce();
    }
  });

  // ---------------- Mobile Cross-Device Approval Modal ----------------
  function stopMobileExpiryTimer(): void {
    if (mobileExpiryTimerId !== null) {
      window.clearInterval(mobileExpiryTimerId);
      mobileExpiryTimerId = null;
    }
  }

  async function signOutTemporaryMobileLinkSession(): Promise<void> {
    activeMobileSessionOpen = false;
    if (isSupabaseConfigured() && supabase) {
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // ignore
      }
    }
    clearOwnerSession();
  }

  function openMobileHandoffApprovalModal(
    handoffId: string,
    verifiedEmail: string
  ): void {
    activeMobileHandoffId = handoffId;
    activeMobileSessionOpen = true;
    stopMobileExpiryTimer();
    if (mobileHandoffEmail) mobileHandoffEmail.textContent = verifiedEmail;
    if (mobileHandoffConfirmStep) mobileHandoffConfirmStep.hidden = false;
    if (mobilePairingResultBox) mobilePairingResultBox.hidden = true;
    setMobileHandoffStatus("", "");
    if (mobileHandoffBackdrop) mobileHandoffBackdrop.hidden = false;
  }

  async function closeMobileHandoffModal(): Promise<void> {
    stopMobileExpiryTimer();
    if (activeMobileSessionOpen) {
      await signOutTemporaryMobileLinkSession();
    }
    activeMobileHandoffId = null;
    if (mobileHandoffBackdrop) mobileHandoffBackdrop.hidden = true;
  }

  closeMobileHandoffBtn?.addEventListener("click", () => {
    void closeMobileHandoffModal();
  });
  mobileHandoffDoneBtn?.addEventListener("click", () => {
    void closeMobileHandoffModal();
  });

  mobileApproveHandoffBtn?.addEventListener("click", async () => {
    if (!activeMobileHandoffId) return;
    setMobileHandoffStatus("", "");
    setButtonLoading(
      mobileApproveHandoffBtn,
      true,
      "Approving...",
      "Approve PC Sign-In"
    );

    const res = await approveCrossDeviceHandoffFromMobile(activeMobileHandoffId);

    // Security requirement: immediately sign out this mobile device's temporary
    // magic-link session so both devices are NOT silently left signed in.
    await signOutTemporaryMobileLinkSession();

    setButtonLoading(
      mobileApproveHandoffBtn,
      false,
      "Approving...",
      "Approve PC Sign-In"
    );

    if (!res.success || !res.pairingCode) {
      setMobileHandoffStatus(
        res.error ||
          "Unable to approve this PC sign-in request. It may have expired or been cancelled.",
        "error"
      );
      return;
    }

    if (mobileHandoffConfirmStep) mobileHandoffConfirmStep.hidden = true;
    if (mobilePairingResultBox) mobilePairingResultBox.hidden = false;
    if (mobilePairingCodeValue) {
      mobilePairingCodeValue.textContent = formatPairingCodeDisplay(
        res.pairingCode
      );
    }

    const expMs = res.pairingExpiresAt
      ? new Date(res.pairingExpiresAt).getTime()
      : Date.now() + 5 * 60 * 1000;
    const renderExpiry = (): void => {
      const remSec = Math.max(0, Math.ceil((expMs - Date.now()) / 1000));
      if (!mobilePairingExpiryText) return;
      if (remSec <= 0) {
        stopMobileExpiryTimer();
        mobilePairingExpiryText.textContent =
          "Pairing code expired. Request a new verification link on your PC.";
      } else {
        mobilePairingExpiryText.textContent = `Expires in ${formatDurationCompact(
          remSec
        )} • Single-use only`;
      }
    };
    renderExpiry();
    mobileExpiryTimerId = window.setInterval(renderExpiry, 1000);
    setMobileHandoffStatus(
      "PC sign-in approved! Enter this single-use code on your PC browser.",
      "success"
    );
  });

  mobileDenyHandoffBtn?.addEventListener("click", async () => {
    if (activeMobileHandoffId) {
      await cancelCrossDeviceHandoff(activeMobileHandoffId);
    }
    await signOutTemporaryMobileLinkSession();
    if (mobileHandoffConfirmStep) mobileHandoffConfirmStep.hidden = true;
    setMobileHandoffStatus(
      "Sign-in request denied and cancelled. Your PC request has been revoked and this phone has been signed out.",
      "success"
    );
    window.setTimeout(() => {
      void closeMobileHandoffModal();
    }, 1600);
  });

  // ---------------- Forgot Password Modal Helpers ----------------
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

  // Always show the direct Owner Login view immediately (works with Magic Link OFF)
  if (authView) authView.hidden = false;

  // ---------------- Handle Returning Supabase Callbacks (Same PC / Mobile / Recovery) ----------------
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
  const handoffParam = (searchParams.get("handoff") || "").trim();
  const isRecoveryCallback =
    /type=recovery/i.test(rawHash) ||
    searchParams.get("type") === "recovery" ||
    verifyFlowParam === "password_reset";

  const hasSupabaseCallback =
    typeof window !== "undefined" &&
    (Boolean(callbackErrorDesc) ||
      Boolean(callbackErrorCode) ||
      Boolean(verifyFlowParam) ||
      Boolean(handoffParam) ||
      /access_token=|type=magiclink|type=signup|type=recovery|type=email/i.test(
        rawHash
      ) ||
      /[?&](code|token_hash)=/i.test(rawSearch));

  function formatCallbackError(code: string, desc: string): string {
    const cleanDesc = desc.replace(/\+/g, " ").trim();
    if (code.includes("expired") || /expired/i.test(cleanDesc)) {
      return "This verification link has expired. You can sign in directly with your password or request a new link once available.";
    }
    if (
      code.includes("invalid") ||
      code.includes("access_denied") ||
      /invalid|already|used/i.test(cleanDesc)
    ) {
      return "This verification link is invalid or has already been used. Please sign in with your password below.";
    }
    return cleanDesc
      ? `${cleanDesc}. Please sign in with your password below.`
      : "Verification link expired or invalid. Please sign in with your password below.";
  }

  if (hasSupabaseCallback) {
    void (async () => {
      if (callbackErrorDesc || callbackErrorCode) {
        try {
          window.history.replaceState({}, document.title, window.location.pathname);
        } catch {
          // ignore
        }
        showStatusMessage(
          formatCallbackError(callbackErrorCode, callbackErrorDesc),
          "error"
        );
        return;
      }

      let verifiedEmail = "";
      let detectedRecovery = isRecoveryCallback;

      if (isSupabaseConfigured() && supabase) {
        const { data: recoverySub } = supabase.auth.onAuthStateChange((event) => {
          if (event === "PASSWORD_RECOVERY") {
            detectedRecovery = true;
          }
        });

        const { data } = await supabase.auth.getSession();
        if (data.session?.user?.email) {
          verifiedEmail = data.session.user.email.trim().toLowerCase();
        } else {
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
      }

      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch {
        // ignore
      }

      if (!verifiedEmail) {
        showStatusMessage(
          "This verification or reset link is expired or has already been used. Please sign in directly with your password.",
          "error"
        );
        return;
      }

      markLogin2FAVerified(verifiedEmail);
      saveOwner2FASettings({
        preferredMethod: "gmail",
        gmailAddress: verifiedEmail,
        enabled: true,
      });
      if (emailInput) emailInput.value = verifiedEmail;

      if (detectedRecovery) {
        openForgotModal("complete");
        showStatusMessage(
          "Password reset link verified! Please set your new owner password.",
          "success"
        );
        return;
      }

      // Cross-device vs Same-device handoff discrimination using originating PC's private device_nonce
      if (handoffParam) {
        const localPcCtx = loadPcHandoffContext();
        const isOriginatingPc =
          Boolean(localPcCtx) && localPcCtx?.handoffId === handoffParam;

        if (isOriginatingPc && localPcCtx) {
          await completeSameDeviceHandoff(handoffParam, localPcCtx.deviceNonce);
          clearPcHandoffContext();
          await signOutTemporaryMobileLinkSession();
          showStatusMessage(
            "Email verified on this PC! Enter your Owner Password below to sign in.",
            "success"
          );
          passwordInput?.focus();
          return;
        }

        // Separate Device (e.g., Mobile Gmail app): show explicit approval card
        // and keep the temporary session ONLY until Approve / Deny is clicked.
        openMobileHandoffApprovalModal(handoffParam, verifiedEmail);
        return;
      }

      // Standard email confirmation callback (non-handoff): sign out temp session
      await signOutTemporaryMobileLinkSession();
      showStatusMessage(
        "Owner email confirmed! Please sign in with your password to continue.",
        "success"
      );
      passwordInput?.focus();
    })();
  } else {
    // Check if an active PC handoff request exists in sessionStorage (survives page refresh)
    const existingPcHandoff = loadPcHandoffContext();
    if (existingPcHandoff) {
      startPcHandoffPolling(existingPcHandoff);
      void syncPersistedLimitsForEmail(existingPcHandoff.email, {
        checkSigninLockout: true,
        checkHandoffCooldown: true,
      });
    }

    // If the owner already has a genuine active Supabase session, open dashboard directly
    if (isSupabaseConfigured()) {
      void (async () => {
        const existing = await hydrateOwnerSessionAsync();
        if (isSessionAuthenticated(existing) && existing) {
          markLogin2FAVerified(existing.email);
          callbacks.onAuthenticated(existing);
        }
      })();
    }
  }

  // ---------------- LOGIN & ACCOUNT MODE SWITCHING ----------------
  function setAuthMode(registerMode: boolean): void {
    isRegisterMode = registerMode;
    clearErrors();
    if (loginForm) loginForm.hidden = registerMode;
    if (registerForm) registerForm.hidden = !registerMode;
    if (registerMode && emailHandoffPanel) {
      emailHandoffPanel.hidden = true;
    }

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

  const savedEmail = getRememberedEmail();
  if (savedEmail && emailInput && rememberMeCheckbox && !emailInput.value) {
    emailInput.value = savedEmail;
    rememberMeCheckbox.checked = true;
  }

  // Restore server-persisted lockout & cooldown across page refreshes for remembered email
  if (emailInput?.value) {
    void syncPersistedLimitsForEmail(emailInput.value, {
      checkSigninLockout: true,
      checkHandoffCooldown: true,
    });
  }

  emailInput?.addEventListener("blur", () => {
    if (emailInput.value.trim()) {
      void syncPersistedLimitsForEmail(emailInput.value, {
        checkSigninLockout: true,
        checkHandoffCooldown: true,
      });
    }
  });

  handoffEmailInput?.addEventListener("blur", () => {
    if (handoffEmailInput.value.trim()) {
      void syncPersistedLimitsForEmail(handoffEmailInput.value, {
        checkHandoffCooldown: true,
      });
    }
  });

  recoveryEmailInput?.addEventListener("blur", () => {
    if (recoveryEmailInput.value.trim()) {
      void syncPersistedLimitsForEmail(recoveryEmailInput.value, {
        checkRecoveryCooldown: true,
      });
    }
  });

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

  // ---------------- CROSS-DEVICE EMAIL LINK HANDOFF PANEL EVENTS ----------------
  toggleHandoffPanelBtn?.addEventListener("click", () => {
    if (!emailHandoffPanel) return;
    const willOpen = emailHandoffPanel.hidden;
    emailHandoffPanel.hidden = !willOpen;
    if (willOpen) {
      const prefill =
        emailInput?.value.trim() ||
        getOwner2FASettings().gmailAddress ||
        getRememberedEmail() ||
        "";
      if (handoffEmailInput && !handoffEmailInput.value && prefill) {
        handoffEmailInput.value = prefill;
      }
      if (handoffEmailInput?.value) {
        void syncPersistedLimitsForEmail(handoffEmailInput.value, {
          checkHandoffCooldown: true,
        });
      }
      handoffEmailInput?.focus();
    }
  });

  closeHandoffPanelBtn?.addEventListener("click", () => {
    if (emailHandoffPanel) emailHandoffPanel.hidden = true;
  });

  pcPairingCodeInput?.addEventListener("input", () => {
    const clean = pcPairingCodeInput.value
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase()
      .slice(0, 6);
    pcPairingCodeInput.value =
      clean.length > 3 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean;
    if (pcPairingError) pcPairingError.textContent = "";
  });

  sendHandoffLinkBtn?.addEventListener("click", async () => {
    if (!handoffEmailInput) return;
    if (handoffEmailError) handoffEmailError.textContent = "";
    setHandoffStatus("", "info");

    const cleanEmail = handoffEmailInput.value.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      if (handoffEmailError) {
        handoffEmailError.textContent =
          "Please enter a valid Gmail address (e.g., owner@gmail.com).";
      }
      return;
    }

    setButtonLoading(
      sendHandoffLinkBtn,
      true,
      "Sending Link...",
      "Send Verification Link"
    );

    const handoffRes = await createCrossDeviceHandoff(cleanEmail, "login_gate");
    if (!handoffRes.success || !handoffRes.context) {
      setButtonLoading(
        sendHandoffLinkBtn,
        false,
        "Sending Link...",
        "Send Verification Link"
      );
      if (handoffRes.reason === "cooldown" && handoffRes.cooldownRemainingSeconds) {
        startResendCooldown(
          sendHandoffLinkBtn,
          handoffRes.cooldownRemainingSeconds,
          "Send Verification Link",
          handoffCooldownNote,
          "30-minute resend cooldown active — next verification link available in"
        );
      }
      setHandoffStatus(
        handoffRes.error || "Unable to create verification link request.",
        "error"
      );
      return;
    }

    const linkRes = await requestMagicLink({
      email: cleanEmail,
      purpose: "login_gate",
      originPath: window.location.pathname,
      handoffId: handoffRes.context.handoffId,
    });

    setButtonLoading(
      sendHandoffLinkBtn,
      false,
      "Sending Link...",
      "Send Verification Link"
    );

    if (!linkRes.success) {
      // Delivery failed -> cancel pending handoff so NO false cooldown or stale request remains
      await cancelCrossDeviceHandoff(
        handoffRes.context.handoffId,
        handoffRes.context.deviceNonce
      );
      clearPcHandoffContext();
      if (linkRes.cooldownRemainingSeconds) {
        startResendCooldown(
          sendHandoffLinkBtn,
          linkRes.cooldownRemainingSeconds,
          "Send Verification Link",
          handoffCooldownNote,
          "30-minute resend cooldown active — next verification link available in"
        );
      }
      setHandoffStatus(
        linkRes.error || "Unable to send email verification link.",
        "error"
      );
      return;
    }

    // Success -> start 30-minute server-enforced resend cooldown & 3s PC status polling
    startResendCooldown(
      sendHandoffLinkBtn,
      linkRes.cooldownRemainingSeconds || MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
      "Send Verification Link",
      handoffCooldownNote,
      "30-minute resend cooldown active — next verification link available in"
    );
    startPcHandoffPolling(handoffRes.context);
  });

  async function handleCancelPcHandoff(): Promise<void> {
    stopPcHandoffPolling();
    const ctx = loadPcHandoffContext();
    if (ctx) {
      await cancelCrossDeviceHandoff(ctx.handoffId, ctx.deviceNonce);
    }
    clearPcHandoffContext();
    verifiedHandoffEmailInMemory = null;
    if (pcPairingBox) pcPairingBox.hidden = true;
    if (cancelHandoffBtn) cancelHandoffBtn.hidden = true;
    if (pcPairingCodeInput) pcPairingCodeInput.value = "";
    if (pcPairingPasswordInput) pcPairingPasswordInput.value = "";
    if (pcPairingError) pcPairingError.textContent = "";
    setHandoffStatus("Verification request cancelled.", "info");
  }

  cancelHandoffBtn?.addEventListener("click", () => {
    void handleCancelPcHandoff();
  });
  pcCancelPairingBtn?.addEventListener("click", () => {
    void handleCancelPcHandoff();
  });

  pcClaimHandoffBtn?.addEventListener("click", async () => {
    if (!pcPairingCodeInput || !pcPairingPasswordInput) return;
    if (pcPairingError) pcPairingError.textContent = "";

    const ctx = loadPcHandoffContext();
    const targetEmail = (
      ctx?.email ||
      verifiedHandoffEmailInMemory ||
      handoffEmailInput?.value ||
      ""
    )
      .trim()
      .toLowerCase();

    const cleanCode = pcPairingCodeInput.value
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase();
    const password = pcPairingPasswordInput.value;

    if (!targetEmail) {
      if (pcPairingError) {
        pcPairingError.textContent =
          "No active PC verification request found. Please start a new request.";
      }
      return;
    }

    if (verifiedHandoffEmailInMemory !== targetEmail && cleanCode.length !== 6) {
      if (pcPairingError) {
        pcPairingError.textContent =
          "Enter the 6-character pairing code shown on your mobile device.";
      }
      pcPairingCodeInput.focus();
      return;
    }

    if (!password.trim()) {
      if (pcPairingError) {
        pcPairingError.textContent =
          "Enter your Owner Password to establish your PC session.";
      }
      pcPairingPasswordInput.focus();
      return;
    }

    // Check server-side sign-in progressive lockout before attempting sign-in
    const limits = await fetchAuthLimitStatus(targetEmail, "signin");
    if (limits.signinLockedSeconds > 0) {
      startProgressiveLockoutCountdown(limits.signinLockedSeconds);
      if (pcPairingError) {
        pcPairingError.textContent = `Too many failed sign-in attempts. Please wait ${formatDurationCompact(
          limits.signinLockedSeconds
        )} before trying again.`;
      }
      return;
    }

    setButtonLoading(
      pcClaimHandoffBtn,
      true,
      "Completing Sign-In...",
      "Complete PC Sign-In"
    );

    // Step 1: Atomically verify & consume the single-use pairing code bound to THIS PC's device_nonce
    if (verifiedHandoffEmailInMemory !== targetEmail) {
      if (!ctx) {
        setButtonLoading(
          pcClaimHandoffBtn,
          false,
          "Completing Sign-In...",
          "Complete PC Sign-In"
        );
        if (pcPairingError) {
          pcPairingError.textContent =
            "PC session context expired. Please request a fresh verification link.";
        }
        return;
      }

      const claimRes = await claimCrossDeviceHandoffOnOrigin({
        handoffId: ctx.handoffId,
        deviceNonce: ctx.deviceNonce,
        pairingCode: cleanCode,
        email: targetEmail,
      });

      if (!claimRes.success) {
        setButtonLoading(
          pcClaimHandoffBtn,
          false,
          "Completing Sign-In...",
          "Complete PC Sign-In"
        );
        if (pcPairingError) {
          pcPairingError.textContent =
            claimRes.locked && claimRes.lockedRemainingSeconds
              ? `Too many invalid verification attempts. Please wait ${formatDurationCompact(
                  claimRes.lockedRemainingSeconds
                )} before trying again.`
              : claimRes.error || "Invalid or expired pairing code.";
        }
        shakeEl(pcPairingBox);
        return;
      }

      // Single-use pairing code consumed cleanly; hold verified email in-tab so a password typo doesn't waste it
      verifiedHandoffEmailInMemory = targetEmail;
      clearPcHandoffContext();
    }

    // Step 2: Establish THIS PC's own genuine Supabase Auth JWT session directly
    const signInResult = await signInOwnerAsync({
      email: targetEmail,
      password,
      rememberMe: rememberMeCheckbox?.checked ?? true,
    });

    setButtonLoading(
      pcClaimHandoffBtn,
      false,
      "Completing Sign-In...",
      "Complete PC Sign-In"
    );

    if (!signInResult.authenticated || !signInResult.session) {
      const outcome = await recordAuthAttemptOutcome(targetEmail, "signin", false);
      shakeEl(pcPairingBox);
      if (outcome.locked && outcome.lockedRemainingSeconds > 0) {
        startProgressiveLockoutCountdown(outcome.lockedRemainingSeconds);
        if (pcPairingError) {
          pcPairingError.textContent = `Too many failed sign-in attempts. Please wait ${formatDurationCompact(
            outcome.lockedRemainingSeconds
          )} before trying again.`;
        }
      } else if (pcPairingError) {
        pcPairingError.textContent =
          "Invalid owner password. Your mobile pairing code is already verified — re-enter your password to continue.";
      }
      return;
    }

    verifiedHandoffEmailInMemory = null;
    await recordAuthAttemptOutcome(targetEmail, "signin", true);
    stopSigninLockoutTimer();
    markLogin2FAVerified(signInResult.session.email);
    saveRememberedEmail(targetEmail, rememberMeCheckbox?.checked ?? true);
    saveOwnerSession(signInResult.session);

    const sysState = loadSystemState();
    appendAuditLog(
      sysState,
      "Authentication",
      `${signInResult.session.ownerName} signed in on PC via cross-device mobile email verification at ${formatTimeNow()}.`,
      {
        actorName: signInResult.session.ownerName,
        actorRole: "owner_manager",
        actionType: "login",
      }
    );
    saveSystemState(sysState);

    showStatusMessage(
      `PC sign-in verified! Welcome back, ${signInResult.session.ownerName}. Opening dashboard...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(signInResult.session!), 300);
  });

  // ---------------- DIRECT EMAIL + PASSWORD SIGN-IN (Works with Magic Link OFF) ----------------
  loginForm?.addEventListener("submit", async (e: SubmitEvent) => {
    e.preventDefault();
    if (isLockedOut || !emailInput || !passwordInput) return;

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

    const cleanEmail = formData.email.trim().toLowerCase();

    // Check server-side progressive lockout FIRST (persists across refreshes & tabs)
    const preLimit = await fetchAuthLimitStatus(cleanEmail, "login_gate");
    if (preLimit.signinLockedSeconds > 0) {
      startProgressiveLockoutCountdown(preLimit.signinLockedSeconds);
      shakeEl(loginCard);
      return;
    }

    setButtonLoading(loginBtn, true, "Signing In...", "Sign In");
    const result = await signInOwnerAsync(formData);
    setButtonLoading(loginBtn, false, "Signing In...", "Sign In");

    if (!result.authenticated || !result.session) {
      const outcome = await recordAuthAttemptOutcome(cleanEmail, "signin", false);
      shakeEl(loginCard);

      if (outcome.locked && outcome.lockedRemainingSeconds > 0) {
        startProgressiveLockoutCountdown(outcome.lockedRemainingSeconds);
        return;
      }

      // Never expose whether an account exists; preserve operational messages (e.g., network/unconfirmed)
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

    // Successful sign-in resets progressive lockout counter to 0 cleanly
    await recordAuthAttemptOutcome(cleanEmail, "signin", true);
    stopSigninLockoutTimer();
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
      `Welcome back, ${result.session.ownerName}! Opening dashboard...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 300);
  });

  // ---------------- OWNER ACCOUNT REGISTRATION ----------------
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
      setAuthMode(false);
      if (emailInput) emailInput.value = regData.email.trim().toLowerCase();
      showStatusMessage(
        regResult.message ||
          "Owner account created! Check your Gmail inbox and click the confirmation link to activate your account.",
        "success"
      );
      return;
    }

    if (regResult.session) {
      markLogin2FAVerified(regResult.session.email);
      saveRememberedEmail(regResult.session.email, true);
      showStatusMessage(
        `Owner account created! Welcome, ${regResult.session.ownerName}.`,
        "success"
      );
      window.setTimeout(() => callbacks.onAuthenticated(regResult.session!), 450);
    }
  });

  // ---------------- FORGOT PASSWORD MODAL ----------------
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

  // Mode A: Request Password Reset Email (30-minute server-side resend cooldown)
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
          "Send Reset Link",
          recoveryCooldownNote,
          "30-minute resend cooldown active — next password reset link available in"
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
      res.cooldownRemainingSeconds || MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
      "Send Reset Link",
      recoveryCooldownNote,
      "30-minute resend cooldown active — next password reset link available in"
    );
  });

  // Mode B: Complete Password Recovery after clicking Recovery Link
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
    }, 1100);
  });

  return {
    resetToSignInMode: () => {
      setAuthMode(false);
      if (passwordInput) passwordInput.value = "";
    },
    showStatusMessage,
  };
}
