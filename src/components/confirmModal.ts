// ============================================================================
// JM MAKER SPORTSWEAR — GLOBAL CONFIRMATION & MAGIC LINK VERIFICATION MODALS
// Provides:
//   1. showConfirmModal() — Uniform Confirm / Cancel pop-up for all important
//      system actions (placing orders, saving, restocking, updating, deleting).
//   2. showOwnerMagicLinkModal() — Pure Magic Link owner verification pop-up
//      for restricted dashboard actions (Restore Backup, Reset Store Data).
//      Zero 6-digit OTP inputs and zero Security PIN prompts.
// ============================================================================

import { isSupabaseConfigured } from "../lib/supabaseClient";
import {
  clearMagicLinkActionVerified,
  getOwner2FASettings,
  hasRecentMagicLinkActionVerification,
  MAGIC_LINK_ACTION_VERIFIED_KEY,
  MAGIC_LINK_RESEND_COOLDOWN_SECONDS,
  requestMagicLink,
  VERIFICATION_BROADCAST_CHANNEL,
} from "../services/otpService";
import type { MagicLinkPurpose } from "../types/auth.types";
import type { PageId } from "../types/system.types";
import { escapeHtml } from "../utils/dom";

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
          <button type="button" class="btn btn-red" id="jmConfirmOkBtn">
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

export interface OwnerMagicLinkModalOptions {
  title: string;
  subtitle?: string;
  purpose?: MagicLinkPurpose;
  ownerEmail: string;
  returnPage?: PageId;
}

/**
 * Verifies the owner's identity for restricted dashboard actions using a real
 * Supabase Magic Link sent to their Gmail address. Automatically unlocks as
 * soon as the owner clicks the Magic Link in Gmail (cross-tab detection).
 */
export function showOwnerMagicLinkModal(
  options: OwnerMagicLinkModalOptions
): Promise<boolean> {
  if (typeof document === "undefined" || !document.body) {
    return Promise.resolve(true);
  }

  // Offline local-only fallback when Supabase isn't configured
  if (!isSupabaseConfigured()) {
    return showConfirmModal({
      title: options.title,
      message:
        options.subtitle ||
        "Confirm that you are the authorized JM Maker owner before proceeding.",
      confirmLabel: "Confirm as Owner",
      tone: "warning",
    });
  }

  return new Promise<boolean>((resolve) => {
    const existing = document.getElementById("jmMagicLinkModalBackdrop");
    if (existing) existing.remove();

    const saved = getOwner2FASettings();
    const defaultGmail = (options.ownerEmail || saved.gmailAddress || "")
      .trim()
      .toLowerCase();
    const requestStartedAt = Date.now();
    clearMagicLinkActionVerified();

    const backdrop = document.createElement("div");
    backdrop.id = "jmMagicLinkModalBackdrop";
    backdrop.className = "jm-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.innerHTML = `
      <div class="jm-modal-card jm-otp-card">
        <div class="jm-modal-head">
          <h3>${escapeHtml(options.title)}</h3>
          <button type="button" class="modal-close-btn" id="jmMagicCloseBtn" aria-label="Close">&times;</button>
        </div>
        <p class="jm-confirm-message" style="margin-bottom:10px;">
          ${escapeHtml(
            options.subtitle ||
              "Verify your owner identity by clicking the verification link sent to your Gmail."
          )}
        </p>

        <div class="field">
          <label for="jmMagicGmailInput">Owner Gmail Address</label>
          <input type="email" id="jmMagicGmailInput" value="${escapeHtml(defaultGmail)}" placeholder="owner@gmail.com" />
          <span id="jmMagicError" class="field-error-text"></span>
        </div>

        <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;">
          <button type="button" id="jmMagicSendBtn" class="btn btn-red btn-sm">Send Verification Link</button>
          <span id="jmMagicStatusText" style="font-size:0.76rem;color:var(--text-secondary);"></span>
        </div>

        <div id="jmMagicNoticeBox" class="otp-notice-banner" hidden></div>

        <div class="jm-modal-actions">
          <button type="button" class="btn btn-light" id="jmMagicCancelBtn">Cancel</button>
          <button type="button" class="btn btn-red" id="jmMagicProceedBtn" disabled>I Clicked the Link &mdash; Proceed</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const gmailInput =
      backdrop.querySelector<HTMLInputElement>("#jmMagicGmailInput");
    const errEl = backdrop.querySelector<HTMLSpanElement>("#jmMagicError");
    const sendBtn = backdrop.querySelector<HTMLButtonElement>("#jmMagicSendBtn");
    const statusText =
      backdrop.querySelector<HTMLSpanElement>("#jmMagicStatusText");
    const noticeBox =
      backdrop.querySelector<HTMLDivElement>("#jmMagicNoticeBox");
    const proceedBtn =
      backdrop.querySelector<HTMLButtonElement>("#jmMagicProceedBtn");

    let cooldownTimerId: number | undefined;
    let pollTimerId: number | undefined;
    let bc: BroadcastChannel | null = null;

    const cleanup = (result: boolean): void => {
      if (cooldownTimerId) window.clearInterval(cooldownTimerId);
      if (pollTimerId) window.clearInterval(pollTimerId);
      if (bc) {
        try {
          bc.close();
        } catch {
          // ignore
        }
        bc = null;
      }
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolve(result);
    };

    const checkVerified = (): boolean => {
      const targetEmail = (gmailInput?.value || defaultGmail)
        .trim()
        .toLowerCase();
      if (hasRecentMagicLinkActionVerification(targetEmail, requestStartedAt)) {
        clearMagicLinkActionVerified();
        cleanup(true);
        return true;
      }
      return false;
    };

    const onStorage = (e: StorageEvent): void => {
      if (e.key === MAGIC_LINK_ACTION_VERIFIED_KEY) {
        checkVerified();
      }
    };
    window.addEventListener("storage", onStorage);

    try {
      if (typeof BroadcastChannel !== "undefined") {
        bc = new BroadcastChannel(VERIFICATION_BROADCAST_CHANNEL);
        bc.onmessage = (ev: MessageEvent) => {
          if (ev.data?.type === "action_verified") {
            checkVerified();
          }
        };
      }
    } catch {
      bc = null;
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") cleanup(false);
    };
    document.addEventListener("keydown", onKeyDown);

    const startCooldown = (seconds: number): void => {
      if (!sendBtn) return;
      if (cooldownTimerId) window.clearInterval(cooldownTimerId);
      let left = Math.max(1, seconds);
      sendBtn.disabled = true;
      sendBtn.textContent = `Resend Link (${left}s)`;
      cooldownTimerId = window.setInterval(() => {
        left -= 1;
        if (left <= 0) {
          if (cooldownTimerId) window.clearInterval(cooldownTimerId);
          cooldownTimerId = undefined;
          sendBtn.disabled = false;
          sendBtn.textContent = "Resend Verification Link";
        } else {
          sendBtn.textContent = `Resend Link (${left}s)`;
        }
      }, 1000);
    };

    sendBtn?.addEventListener("click", async () => {
      if (!sendBtn) return;
      if (errEl) errEl.textContent = "";
      if (statusText) statusText.textContent = "Sending...";
      sendBtn.disabled = true;

      const dest = (gmailInput?.value || "").trim().toLowerCase();
      const res = await requestMagicLink({
        email: dest,
        purpose: options.purpose || "restricted_action",
        returnPage: options.returnPage,
      });

      if (!res.success) {
        sendBtn.disabled = false;
        if (statusText) statusText.textContent = "";
        if (errEl) {
          errEl.textContent =
            res.error || "Unable to send verification link.";
        }
        if (res.cooldownRemainingSeconds) {
          startCooldown(res.cooldownRemainingSeconds);
        }
        return;
      }

      if (proceedBtn) proceedBtn.disabled = false;
      if (statusText) statusText.textContent = `Sent to ${res.maskedEmail}`;
      if (noticeBox) {
        noticeBox.hidden = false;
        noticeBox.textContent =
          res.notice ||
          `Verification link sent to ${res.maskedEmail}. Open Gmail and click the verification link — this dialog will unlock automatically.`;
      }
      startCooldown(MAGIC_LINK_RESEND_COOLDOWN_SECONDS);

      // Gentle poll fallback in case browser blocks storage events across contexts
      if (!pollTimerId) {
        pollTimerId = window.setInterval(checkVerified, 1200);
      }
    });

    proceedBtn?.addEventListener("click", () => {
      if (!checkVerified() && errEl) {
        errEl.textContent =
          "Email verification click not detected yet. Please open your Gmail and click the verification link first.";
      }
    });

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) cleanup(false);
    });
    backdrop
      .querySelector("#jmMagicCloseBtn")
      ?.addEventListener("click", () => cleanup(false));
    backdrop
      .querySelector("#jmMagicCancelBtn")
      ?.addEventListener("click", () => cleanup(false));
  });
}
