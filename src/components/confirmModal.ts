// ============================================================================
// JM MAKER SPORTSWEAR — GLOBAL CONFIRMATION & OWNER OTP VERIFICATION MODALS
// Provides:
//   1. showConfirmModal() — Uniform Confirm / Cancel pop-up for all important
//      system actions (placing orders, saving, restocking, updating, deleting).
//   2. showOwnerOtpModal() — 2FA OTP verification pop-up via Gmail or +63
//      Philippine mobile number for restricted owner operations.
// ============================================================================

import {
  getOwner2FASettings,
  OTP_RESEND_COOLDOWN_SECONDS,
  requestOtpCode,
  verifyOtpCode,
} from "../services/otpService";
import type { OtpChannel, OtpPurpose } from "../types/auth.types";
import { escapeHtml } from "../utils/dom";
import {
  bindLivePhMobileValidation,
  PH_MOBILE_EXAMPLE,
} from "../utils/phoneValidation";

export interface ConfirmModalOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "primary" | "danger" | "warning";
}

/**
 * Displays an accessible Confirmation Pop-Up modal and resolves to `true` only
 * when the owner explicitly clicks Confirm.
 */
export function showConfirmModal(options: ConfirmModalOptions): Promise<boolean> {
  if (typeof document === "undefined" || !document.body) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const existing = document.getElementById("jmConfirmModalBackdrop");
    if (existing) existing.remove();

    const confirmBtnClass = "btn btn-red";

    const backdrop = document.createElement("div");
    backdrop.id = "jmConfirmModalBackdrop";
    backdrop.className = "jm-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.innerHTML = `
      <div class="jm-modal-card jm-confirm-card">
        <div class="jm-modal-head">
          <h3>${escapeHtml(options.title)}</h3>
          <button type="button" class="modal-close-btn" id="jmConfirmCloseBtn" aria-label="Close">&times;</button>
        </div>
        <p class="jm-confirm-message">${escapeHtml(options.message)}</p>
        <div class="jm-modal-actions">
          <button type="button" class="btn btn-light" id="jmConfirmCancelBtn">
            ${escapeHtml(options.cancelLabel || "Cancel")}
          </button>
          <button type="button" class="${confirmBtnClass}" id="jmConfirmOkBtn">
            ${escapeHtml(options.confirmLabel || "Confirm")}
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const cleanup = (result: boolean): void => {
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolve(result);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") cleanup(false);
    };
    document.addEventListener("keydown", onKeyDown);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) cleanup(false);
    });

    backdrop
      .querySelector("#jmConfirmCloseBtn")
      ?.addEventListener("click", () => cleanup(false));
    backdrop
      .querySelector("#jmConfirmCancelBtn")
      ?.addEventListener("click", () => cleanup(false));
    backdrop
      .querySelector("#jmConfirmOkBtn")
      ?.addEventListener("click", () => cleanup(true));

    const okBtn = backdrop.querySelector<HTMLButtonElement>("#jmConfirmOkBtn");
    okBtn?.focus();
  });
}

export interface OwnerOtpModalOptions {
  title: string;
  subtitle?: string;
  purpose: OtpPurpose;
  ownerEmail: string;
  ownerMobile?: string;
}

/**
 * Prompts the owner to verify their identity via a 6-digit OTP sent to their
 * preferred Gmail address or Philippine mobile number (+63) before completing
 * restricted actions (replaces all legacy Owner Security PIN prompts).
 */
export function showOwnerOtpModal(
  options: OwnerOtpModalOptions
): Promise<boolean> {
  if (typeof document === "undefined" || !document.body) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const existing = document.getElementById("jmOtpModalBackdrop");
    if (existing) existing.remove();

    const saved = getOwner2FASettings();
    let selectedChannel: OtpChannel = saved.preferredMethod || "gmail";
    let activeChallengeId = "";

    const defaultGmail = options.ownerEmail || saved.gmailAddress || "";
    const defaultMobile = options.ownerMobile || saved.mobileNumber || "";

    const backdrop = document.createElement("div");
    backdrop.id = "jmOtpModalBackdrop";
    backdrop.className = "jm-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.innerHTML = `
      <div class="jm-modal-card jm-otp-card">
        <div class="jm-modal-head">
          <h3>${escapeHtml(options.title)}</h3>
          <button type="button" class="modal-close-btn" id="jmOtpCloseBtn" aria-label="Close">&times;</button>
        </div>
        <p class="jm-confirm-message" style="margin-bottom:10px;">
          ${escapeHtml(
            options.subtitle ||
              "Verify via 6-digit OTP using your registered Gmail or Philippine mobile number (+63)."
          )}
        </p>

        <div class="otp-channel-toggle" style="display:flex;gap:6px;margin-bottom:10px;">
          <button type="button" id="jmOtpUseGmailBtn" class="btn ${
            selectedChannel === "gmail" ? "btn-red" : "btn-light"
          } btn-sm" style="flex:1;">Gmail OTP</button>
          <button type="button" id="jmOtpUseMobileBtn" class="btn ${
            selectedChannel === "mobile" ? "btn-red" : "btn-light"
          } btn-sm" style="flex:1;">Mobile OTP (+63)</button>
        </div>

        <div class="field" id="jmOtpGmailWrap" ${selectedChannel === "gmail" ? "" : "hidden"}>
          <label for="jmOtpGmailInput">Registered Gmail Address</label>
          <input type="email" id="jmOtpGmailInput" value="${escapeHtml(defaultGmail)}" placeholder="owner@gmail.com" />
        </div>

        <div class="field" id="jmOtpMobileWrap" ${selectedChannel === "mobile" ? "" : "hidden"}>
          <label for="jmOtpMobileInput">Philippine Mobile Number (+63)</label>
          <input type="tel" id="jmOtpMobileInput" value="${escapeHtml(defaultMobile)}" placeholder="${PH_MOBILE_EXAMPLE}" maxlength="13" />
          <span id="jmOtpMobileError" class="field-error-text"></span>
        </div>

        <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;">
          <button type="button" id="jmOtpSendBtn" class="btn btn-light btn-sm">Send 6-Digit Code</button>
          <span id="jmOtpStatusText" style="font-size:0.76rem;color:var(--text-secondary);"></span>
        </div>

        <div id="jmOtpNoticeBox" class="otp-notice-banner" hidden></div>

        <div class="field" style="margin-top:8px;">
          <label for="jmOtpCodeInput">Enter 6-Digit Verification Code</label>
          <input type="text" id="jmOtpCodeInput" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="one-time-code" />
          <span id="jmOtpCodeError" class="field-error-text"></span>
        </div>

        <div class="jm-modal-actions">
          <button type="button" class="btn btn-light" id="jmOtpCancelBtn">Cancel</button>
          <button type="button" class="btn btn-red" id="jmOtpVerifyBtn" disabled>Verify &amp; Proceed</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const gmailBtn = backdrop.querySelector<HTMLButtonElement>("#jmOtpUseGmailBtn");
    const mobileBtn = backdrop.querySelector<HTMLButtonElement>("#jmOtpUseMobileBtn");
    const gmailWrap = backdrop.querySelector<HTMLDivElement>("#jmOtpGmailWrap");
    const mobileWrap = backdrop.querySelector<HTMLDivElement>("#jmOtpMobileWrap");
    const gmailInput = backdrop.querySelector<HTMLInputElement>("#jmOtpGmailInput");
    const mobileInput = backdrop.querySelector<HTMLInputElement>("#jmOtpMobileInput");
    const mobileErr = backdrop.querySelector<HTMLSpanElement>("#jmOtpMobileError");
    const sendBtn = backdrop.querySelector<HTMLButtonElement>("#jmOtpSendBtn");
    const statusText = backdrop.querySelector<HTMLSpanElement>("#jmOtpStatusText");
    const noticeBox = backdrop.querySelector<HTMLDivElement>("#jmOtpNoticeBox");
    const codeInput = backdrop.querySelector<HTMLInputElement>("#jmOtpCodeInput");
    const codeErr = backdrop.querySelector<HTMLSpanElement>("#jmOtpCodeError");
    const verifyBtn = backdrop.querySelector<HTMLButtonElement>("#jmOtpVerifyBtn");

    bindLivePhMobileValidation(mobileInput, mobileErr, true);

    const setChannel = (ch: OtpChannel): void => {
      selectedChannel = ch;
      if (gmailWrap) gmailWrap.hidden = ch !== "gmail";
      if (mobileWrap) mobileWrap.hidden = ch !== "mobile";
      gmailBtn?.classList.toggle("btn-red", ch === "gmail");
      gmailBtn?.classList.toggle("btn-light", ch !== "gmail");
      mobileBtn?.classList.toggle("btn-red", ch === "mobile");
      mobileBtn?.classList.toggle("btn-light", ch !== "mobile");
      if (codeErr) codeErr.textContent = "";
    };

    gmailBtn?.addEventListener("click", () => setChannel("gmail"));
    mobileBtn?.addEventListener("click", () => setChannel("mobile"));

    let cooldownTimerId: number | undefined;
    const startModalResendCooldown = (seconds: number): void => {
      if (!sendBtn) return;
      if (cooldownTimerId) window.clearInterval(cooldownTimerId);
      let left = Math.max(1, seconds);
      sendBtn.disabled = true;
      sendBtn.textContent = `Resend (${left}s)`;
      cooldownTimerId = window.setInterval(() => {
        left -= 1;
        if (left <= 0) {
          if (cooldownTimerId) window.clearInterval(cooldownTimerId);
          cooldownTimerId = undefined;
          sendBtn.disabled = false;
          sendBtn.textContent = "Resend Code";
        } else {
          sendBtn.textContent = `Resend (${left}s)`;
        }
      }, 1000);
    };

    sendBtn?.addEventListener("click", async () => {
      if (!sendBtn) return;
      if (codeErr) codeErr.textContent = "";
      if (statusText) statusText.textContent = "Sending...";
      sendBtn.disabled = true;

      const dest =
        selectedChannel === "gmail"
          ? gmailInput?.value || ""
          : mobileInput?.value || "";

      const res = await requestOtpCode({
        channel: selectedChannel,
        destination: dest,
        purpose: options.purpose,
      });

      if (!res.success || !res.challengeId) {
        sendBtn.disabled = false;
        if (statusText) statusText.textContent = "";
        if (codeErr) codeErr.textContent = res.error || "Unable to send OTP.";
        if (res.cooldownRemainingSeconds) {
          startModalResendCooldown(res.cooldownRemainingSeconds);
        }
        return;
      }

      activeChallengeId = res.challengeId;
      if (verifyBtn) verifyBtn.disabled = false;
      if (statusText) {
        statusText.textContent = `Sent to ${res.maskedDestination}`;
      }
      if (noticeBox) {
        noticeBox.hidden = false;
        noticeBox.textContent =
          res.notice ||
          `A 6-digit verification code has been sent to ${res.maskedDestination}. Check your ${
            selectedChannel === "gmail" ? "Gmail inbox" : "SMS messages"
          } and enter the code below.`;
      }
      startModalResendCooldown(OTP_RESEND_COOLDOWN_SECONDS);
      codeInput?.focus();
    });

    const cleanup = (result: boolean): void => {
      if (cooldownTimerId) window.clearInterval(cooldownTimerId);
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolve(result);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") cleanup(false);
    };
    document.addEventListener("keydown", onKeyDown);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) cleanup(false);
    });
    backdrop
      .querySelector("#jmOtpCloseBtn")
      ?.addEventListener("click", () => cleanup(false));
    backdrop
      .querySelector("#jmOtpCancelBtn")
      ?.addEventListener("click", () => cleanup(false));

    verifyBtn?.addEventListener("click", async () => {
      if (!activeChallengeId) {
        if (codeErr) codeErr.textContent = "Please click Send 6-Digit Code first.";
        return;
      }
      const res = await verifyOtpCode({
        challengeId: activeChallengeId,
        code: codeInput?.value || "",
      });
      if (!res.success) {
        if (codeErr) codeErr.textContent = res.error || "Invalid verification code.";
        return;
      }
      cleanup(true);
    });
  });
}
