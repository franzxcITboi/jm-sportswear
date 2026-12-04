// ============================================================================
// JM MAKER SPORTSWEAR — GLOBAL CONFIRMATION & OWNER PASSWORD RE-AUTH MODALS
// Provides:
//   1. showConfirmModal() — Uniform Confirm / Cancel pop-up for all important
//      system actions (placing orders, saving, restocking, updating, deleting).
//   2. showOwnerMagicLinkModal() — Secure owner password re-verification modal
//      for restricted dashboard actions (Restore Backup, Reset Store Data).
//      Verifies directly against Supabase Auth (`signInWithPassword`), so it
//      works reliably even when Supabase Magic Link is disabled.
// ============================================================================

import { verifyOwnerPasswordAsync } from "../services/authService";
import { getOwner2FASettings } from "../services/otpService";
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
 * Verifies the owner's identity for restricted dashboard actions by confirming
 * their Owner Password directly against Supabase Auth (works with Magic Link OFF).
 */
export function showOwnerMagicLinkModal(
  options: OwnerMagicLinkModalOptions
): Promise<boolean> {
  if (typeof document === "undefined" || !document.body) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const existing = document.getElementById("jmMagicLinkModalBackdrop");
    if (existing) existing.remove();

    const saved = getOwner2FASettings();
    const defaultGmail = (options.ownerEmail || saved.gmailAddress || "")
      .trim()
      .toLowerCase();

    const backdrop = document.createElement("div");
    backdrop.id = "jmMagicLinkModalBackdrop";
    backdrop.className = "jm-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.innerHTML = `
      <div class="jm-modal-card jm-otp-card">
        <div class="jm-modal-head">
          <h3>${escapeHtml(options.title)}</h3>
          <button type="button" class="modal-close-btn" id="jmReauthCloseBtn" aria-label="Close">&times;</button>
        </div>
        <p class="jm-confirm-message" style="margin-bottom:10px;">
          ${escapeHtml(
            options.subtitle ||
              "Confirm your owner password to authorize this restricted action."
          )}
        </p>

        <form id="jmOwnerReauthForm" novalidate>
          <div class="field">
            <label for="jmReauthEmailInput">Owner Email</label>
            <input type="email" id="jmReauthEmailInput" value="${escapeHtml(
              defaultGmail
            )}" readonly style="background:var(--bg-subtle);" />
          </div>

          <div class="field">
            <label for="jmReauthPasswordInput">Owner Password *</label>
            <input type="password" id="jmReauthPasswordInput" placeholder="Enter your owner password" autocomplete="current-password" required />
            <span id="jmReauthError" class="field-error-text"></span>
          </div>

          <div class="jm-modal-actions">
            <button type="button" class="btn btn-light" id="jmReauthCancelBtn">Cancel</button>
            <button type="submit" class="btn btn-red" id="jmReauthConfirmBtn">Verify &amp; Proceed</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(backdrop);

    const form = backdrop.querySelector<HTMLFormElement>("#jmOwnerReauthForm");
    const emailInput =
      backdrop.querySelector<HTMLInputElement>("#jmReauthEmailInput");
    const passwordInput = backdrop.querySelector<HTMLInputElement>(
      "#jmReauthPasswordInput"
    );
    const errEl = backdrop.querySelector<HTMLSpanElement>("#jmReauthError");
    const confirmBtn =
      backdrop.querySelector<HTMLButtonElement>("#jmReauthConfirmBtn");

    let isVerifying = false;

    const cleanup = (result: boolean): void => {
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolve(result);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !isVerifying) cleanup(false);
    };
    document.addEventListener("keydown", onKeyDown);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop && !isVerifying) cleanup(false);
    });
    backdrop
      .querySelector("#jmReauthCloseBtn")
      ?.addEventListener("click", () => {
        if (!isVerifying) cleanup(false);
      });
    backdrop
      .querySelector("#jmReauthCancelBtn")
      ?.addEventListener("click", () => {
        if (!isVerifying) cleanup(false);
      });

    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (isVerifying) return;
      const email = (emailInput?.value || defaultGmail).trim().toLowerCase();
      const password = passwordInput?.value || "";

      if (!password) {
        if (errEl) errEl.textContent = "Please enter your owner password.";
        passwordInput?.focus();
        return;
      }

      isVerifying = true;
      if (errEl) errEl.textContent = "";
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Verifying...";
      }

      const check = await verifyOwnerPasswordAsync(email, password);
      isVerifying = false;

      if (!check.valid) {
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = "Verify & Proceed";
        }
        if (errEl) {
          errEl.textContent =
            check.error || "Incorrect owner password. Please try again.";
        }
        passwordInput?.focus();
        return;
      }

      cleanup(true);
    });

    passwordInput?.focus();
  });
}
