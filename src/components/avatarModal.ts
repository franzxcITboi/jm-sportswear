// ============================================================================
// JM MAKER SPORTSWEAR — OWNER PROFILE, AVATAR & MAGIC LINK SETTINGS MODAL
// Combines Avatar Customization and Owner Magic Link / Contact Preferences
// inside one clean modal accessible from the upper-right header dropdown.
// ============================================================================

import {
  AVATAR_COLORS,
  CHARACTER_ACCESSORIES,
  CHARACTER_HAIR_COLORS,
  CHARACTER_HAIR_STYLES,
  CHARACTER_JERSEY_COLORS,
  CHARACTER_SKIN_TONES,
  DEFAULT_LOGO_PATH,
} from "../config/constants";
import { getOwnerSession, saveOwnerSession } from "../services/authService";
import { formatDurationCompact } from "../services/authRateLimitService";
import {
  getOwner2FASettings,
  saveOwner2FASettings,
} from "../services/otpService";
import { updateOwnerProfileInSupabase } from "../services/supabaseRepository";
import {
  addOwnerVerificationMethod,
  confirmVerificationMethodChallenge,
  getVerificationMethodCounts,
  listOwnerVerificationMethods,
  MAX_VERIFICATION_EMAILS,
  MAX_VERIFICATION_PHONES,
  removeOwnerVerificationMethod,
  startVerificationMethodChallenge,
  updateOwnerVerificationMethod,
  type VerificationChallengeStartResult,
} from "../services/verificationMethodsService";
import type {
  CharacterAccessory,
  CharacterHairStyle,
  OwnerAvatarConfig,
  OwnerVerificationMethod,
} from "../types/system.types";
import { escapeHtml } from "../utils/dom";
import { compressImageFile } from "../utils/imageCompressor";
import { logError } from "../utils/logger";
import {
  bindLivePhMobileValidation,
  PH_MOBILE_EXAMPLE,
  sanitizePhMobileInput,
  validatePhMobileNumber,
} from "../utils/phoneValidation";
import {
  buildCharacterAvatarDataUrl,
  getOwnerAvatar,
  getOwnerAvatarConfig,
  saveOwnerAvatarConfig,
} from "./avatarBuilder";
import { showConfirmModal } from "./confirmModal";

function renderSwatchButtons(
  items: Array<{ label: string; hex: string }>,
  activeHex: string | undefined,
  isCustomMode: boolean,
  dataAttr: string
): string {
  const current = (activeHex || "").toLowerCase();
  return items
    .map((item) => {
      const isSelected = isCustomMode && current === item.hex.toLowerCase();
      return `
        <button
          type="button"
          class="avatar-color-swatch ${isSelected ? "active" : ""}"
          style="background:${item.hex};"
          ${dataAttr}="${item.hex}"
          title="${item.label}"
        ></button>
      `;
    })
    .join("");
}

export function initAvatarCustomizationModal(
  showToast: (message: string) => void
): { openTab: (tab: "avatar" | "2fa") => void } {
  const modal = document.getElementById("profileAvatarModal");
  const avatarImg = document.getElementById(
    "ownerAvatarImg"
  ) as HTMLImageElement | null;
  const modalPreviewImg = document.getElementById(
    "avatarModalPreviewImg"
  ) as HTMLImageElement | null;
  const hairStyleGrid = document.getElementById("charHairStyleGrid");
  const accessoryGrid = document.getElementById("charAccessoryGrid");
  const skinColorGrid = document.getElementById("charSkinColorGrid");
  const hairColorGrid = document.getElementById("charHairColorGrid");
  const jerseyColorGrid = document.getElementById("charJerseyColorGrid");
  const colorGrid = document.getElementById("avatarColorGrid");
  const avatarInput = document.getElementById(
    "ownerAvatarInput"
  ) as HTMLInputElement | null;

  // Tabs
  const tabAvatarBtn = document.getElementById("profileTabAvatarBtn");
  const tab2faBtn = document.getElementById("profileTab2faBtn");
  const paneAvatar = document.getElementById("profileTabAvatarPane");
  const pane2fa = document.getElementById("profileTab2faPane");

  // Magic Link Security & Contact Controls
  const settings2faGmailInput = document.getElementById(
    "settings2faGmailInput"
  ) as HTMLInputElement | null;
  const settings2faMobileInput = document.getElementById(
    "settings2faMobileInput"
  ) as HTMLInputElement | null;
  const settings2faMobileError = document.getElementById("settings2faMobileError");
  const verifMethodsRoot = document.getElementById("verifMethodsManagerRoot");

  bindLivePhMobileValidation(settings2faMobileInput, settings2faMobileError, false);

  let draftConfig: OwnerAvatarConfig = getOwnerAvatarConfig();

  // Multi-Contact Verification Methods State (Photo 9 / Section 8)
  let verificationMethods: OwnerVerificationMethod[] = [];
  let isLoadingMethods = false;
  let isBusyMethodAction = false;
  let showMethodForm = false;
  let editingMethodId: string | null = null;
  let formMethodType: "email" | "phone" = "email";
  let formContactValue = "";
  let formLabelValue = "";
  let formErrorMsg = "";
  let activeChallenge: VerificationChallengeStartResult | null = null;
  let challengeCodeInput = "";
  let challengeErrorMsg = "";
  let challengeCooldownUntilMs = 0;
  let challengeCooldownTimerId: number | null = null;

  function stopChallengeCooldownTimer(): void {
    if (challengeCooldownTimerId !== null) {
      window.clearInterval(challengeCooldownTimerId);
      challengeCooldownTimerId = null;
    }
  }

  function startChallengeCooldownTimer(seconds: number): void {
    stopChallengeCooldownTimer();
    const safeSec = Math.max(0, Math.ceil(seconds));
    if (safeSec <= 0) {
      challengeCooldownUntilMs = 0;
      return;
    }
    challengeCooldownUntilMs = Date.now() + safeSec * 1000;
    challengeCooldownTimerId = window.setInterval(() => {
      const btn = document.getElementById("vmResendOtpBtn") as HTMLButtonElement | null;
      const rem = Math.max(0, Math.ceil((challengeCooldownUntilMs - Date.now()) / 1000));
      if (rem <= 0) {
        challengeCooldownUntilMs = 0;
        stopChallengeCooldownTimer();
        if (btn) {
          btn.disabled = isBusyMethodAction;
          btn.textContent =
            activeChallenge?.deliveryMode === "supabase_email_link"
              ? "Resend Email Link"
              : "Resend";
        }
      } else if (btn) {
        btn.disabled = true;
        btn.textContent = `Resend (${formatDurationCompact(rem)})`;
      }
    }, 1000);
  }

  function getActiveOwnerIdentity(): { ownerId?: string; primaryEmail: string } {
    const sess = getOwnerSession();
    const saved = getOwner2FASettings();
    return {
      ownerId: sess?.userId,
      primaryEmail: (sess?.email || saved.gmailAddress || "").trim().toLowerCase(),
    };
  }

  function renderVerificationMethodsUi(): void {
    if (!verifMethodsRoot) return;
    const counts = getVerificationMethodCounts(verificationMethods);
    const emailMethods = verificationMethods.filter((m) => m.methodType === "email");
    const phoneMethods = verificationMethods.filter((m) => m.methodType === "phone");
    const bothFull = !counts.canAddEmail && !counts.canAddPhone;

    const renderMethodRows = (
      items: OwnerVerificationMethod[],
      emptyText: string
    ): string => {
      if (items.length === 0) {
        return `<div class="verif-empty-row">${escapeHtml(emptyText)}</div>`;
      }
      return items
        .map((m) => {
          const isOnlyVerified = m.isVerified && counts.verifiedCount <= 1;
          const isChallengingThis = activeChallenge?.methodId === m.id;
          return `
            <div class="verif-method-item ${isChallengingThis ? "is-active-challenge" : ""}">
              <div class="verif-method-main">
                <div class="verif-method-contact">
                  <strong>${escapeHtml(m.contactValue)}</strong>
                  ${
                    m.isPrimary
                      ? `<span class="module-tag tag-blue">Primary</span>`
                      : ""
                  }
                  <span class="status-pill ${
                    m.isVerified ? "status-available" : "status-pending"
                  }">${m.isVerified ? "Verified" : "Unverified"}</span>
                </div>
                <div class="verif-method-sub">
                  ${escapeHtml(
                    m.label ||
                      (m.methodType === "email"
                        ? "Verification Email"
                        : "Verification Mobile")
                  )}
                  ${
                    m.isVerified && m.verifiedAt
                      ? ` &bull; Verified ${escapeHtml(
                          new Date(m.verifiedAt).toLocaleDateString("en-US", {
                            month: "short",
                            day: "2-digit",
                            year: "numeric",
                          })
                        )}`
                      : " &bull; Requires owner verification before recovery use"
                  }
                </div>
              </div>
              <div class="verif-method-actions">
                ${
                  !m.isVerified
                    ? `<button type="button" class="btn btn-red btn-sm" data-vm-verify="${escapeHtml(
                        m.id
                      )}" ${isBusyMethodAction ? "disabled" : ""}>Verify</button>`
                    : ""
                }
                <button type="button" class="btn btn-light btn-sm" data-vm-edit="${escapeHtml(
                  m.id
                )}" ${isBusyMethodAction ? "disabled" : ""}>Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" data-vm-remove="${escapeHtml(
                  m.id
                )}" ${
                  isBusyMethodAction || isOnlyVerified ? "disabled" : ""
                } title="${
                  isOnlyVerified
                    ? "At least one verified method must remain active"
                    : "Remove verification method"
                }">Remove</button>
              </div>
            </div>
          `;
        })
        .join("");
    };

    const formSectionHtml = showMethodForm
      ? `<div class="verif-method-form-box">
          <div class="verif-form-head">
            <strong>${
              editingMethodId
                ? "Edit Verification Method"
                : "Add Verification Method"
            }</strong>
            <button type="button" class="link-mini-btn" id="vmCloseFormBtn">Close</button>
          </div>
          ${
            !editingMethodId
              ? `<div class="verif-type-tabs" role="tablist">
                  <button type="button" class="btn ${
                    formMethodType === "email" ? "btn-red" : "btn-light"
                  } btn-sm" data-vm-type="email" ${
                    !counts.canAddEmail ? "disabled" : ""
                  }>Email (${counts.emailCount}/${MAX_VERIFICATION_EMAILS})</button>
                  <button type="button" class="btn ${
                    formMethodType === "phone" ? "btn-red" : "btn-light"
                  } btn-sm" data-vm-type="phone" ${
                    !counts.canAddPhone ? "disabled" : ""
                  }>Phone +63 (${counts.phoneCount}/${MAX_VERIFICATION_PHONES})</button>
                </div>`
              : ""
          }
          <div class="form-grid-2" style="margin-top:8px;">
            <div class="field" style="margin-bottom:0;">
              <label for="vmContactInput">${
                formMethodType === "email"
                  ? "Email Address *"
                  : "Philippine Mobile (+63) *"
              }</label>
              <input
                type="${formMethodType === "email" ? "email" : "tel"}"
                id="vmContactInput"
                value="${escapeHtml(formContactValue)}"
                placeholder="${
                  formMethodType === "email"
                    ? "backup.owner@gmail.com"
                    : PH_MOBILE_EXAMPLE
                }"
                ${formMethodType === "phone" ? 'maxlength="13"' : ""}
              />
            </div>
            <div class="field" style="margin-bottom:0;">
              <label for="vmLabelInput">Label (Optional)</label>
              <input
                type="text"
                id="vmLabelInput"
                value="${escapeHtml(formLabelValue)}"
                placeholder="${
                  formMethodType === "email"
                    ? "e.g., Backup Gmail"
                    : "e.g., Store Mobile"
                }"
              />
            </div>
          </div>
          ${
            formErrorMsg
              ? `<div class="field-error-text" style="margin-top:6px;">${escapeHtml(
                  formErrorMsg
                )}</div>`
              : ""
          }
          <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:10px;">
            <button type="button" class="btn btn-light btn-sm" id="vmCancelFormBtn">Cancel</button>
            <button type="button" class="btn btn-red btn-sm" id="vmSubmitFormBtn" ${
              isBusyMethodAction ? "disabled" : ""
            }>${
              isBusyMethodAction
                ? "Saving..."
                : editingMethodId
                ? "Save Changes"
                : "Add Method"
            }</button>
          </div>
        </div>`
      : "";

    const resendRemSec =
      challengeCooldownUntilMs > Date.now()
        ? Math.ceil((challengeCooldownUntilMs - Date.now()) / 1000)
        : 0;

    const challengePanelHtml = activeChallenge
      ? `<div class="verif-challenge-box">
          <div class="verif-form-head">
            <strong>Verify ${
              activeChallenge.methodType === "email" ? "Email" : "Phone"
            }: ${escapeHtml(activeChallenge.contactValue)}</strong>
            <button type="button" class="link-mini-btn" id="vmDismissChallengeBtn">Dismiss</button>
          </div>
          <p class="verif-challenge-notice">${escapeHtml(activeChallenge.notice)}</p>
          ${
            activeChallenge.deliveryMode === "local_offline_otp" &&
            activeChallenge.challengeCode
              ? `<div class="otp-notice-banner" style="margin:6px 0 8px;">
                  Offline Test Verification Code: <code>${escapeHtml(
                    activeChallenge.challengeCode
                  )}</code>
                  <span style="font-size:0.72rem;color:var(--text-muted);">(Expires in 5 min &bull; 30m resend cooldown &bull; Max 5 attempts)</span>
                </div>`
              : ""
          }
          ${
            activeChallenge.deliveryMode === "smtp_email_otp" ||
            activeChallenge.deliveryMode === "server_otp_pending_gateway" ||
            activeChallenge.deliveryMode === "local_offline_otp"
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px;">
                  <input
                    type="text"
                    id="vmOtpCodeInput"
                    inputmode="numeric"
                    maxlength="6"
                    value="${escapeHtml(challengeCodeInput)}"
                    placeholder="Enter 6-digit code"
                    style="max-width:170px;"
                  />
                  <button type="button" class="btn btn-red btn-sm" id="vmConfirmOtpBtn" ${
                    isBusyMethodAction ? "disabled" : ""
                  }>Confirm Verification</button>
                  <button type="button" class="btn btn-light btn-sm" id="vmResendOtpBtn" ${
                    isBusyMethodAction || resendRemSec > 0 ? "disabled" : ""
                  }>${
                    resendRemSec > 0
                      ? `Resend (${formatDurationCompact(resendRemSec)})`
                      : "Resend"
                  }</button>
                </div>`
              : `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
                  <button type="button" class="btn btn-light btn-sm" id="vmResendOtpBtn" ${
                    isBusyMethodAction || resendRemSec > 0 ? "disabled" : ""
                  }>${
                    resendRemSec > 0
                      ? `Resend (${formatDurationCompact(resendRemSec)})`
                      : "Resend Email Link"
                  }</button>
                </div>`
          }
          ${
            challengeErrorMsg
              ? `<div class="field-error-text" style="margin-top:5px;">${escapeHtml(
                  challengeErrorMsg
                )}</div>`
              : ""
          }
        </div>`
      : "";

    verifMethodsRoot.innerHTML = `
      <div class="verif-methods-header">
        <div>
          <h4 class="verif-methods-title">Verification Methods</h4>
          <span class="verif-methods-counts">
            Emails: <strong>${counts.emailCount}/${MAX_VERIFICATION_EMAILS}</strong> &bull;
            Phones: <strong>${counts.phoneCount}/${MAX_VERIFICATION_PHONES}</strong> &bull;
            Verified: <strong>${counts.verifiedCount}</strong>
          </span>
        </div>
        <button
          type="button"
          id="vmAddMethodBtn"
          class="btn btn-red btn-sm"
          ${bothFull || isLoadingMethods ? "disabled" : ""}
        >+ Add Verification Method</button>
      </div>

      ${
        bothFull
          ? `<div class="verif-limit-warning">
              Maximum reached: you already registered ${MAX_VERIFICATION_EMAILS} email addresses and ${MAX_VERIFICATION_PHONES} phone numbers. Remove an existing method before adding another.
            </div>`
          : !counts.canAddEmail
          ? `<div class="verif-limit-warning">
              Email limit reached (${MAX_VERIFICATION_EMAILS}/${MAX_VERIFICATION_EMAILS}). Remove an email to add another, or add a phone number (${counts.phoneCount}/${MAX_VERIFICATION_PHONES}).
            </div>`
          : !counts.canAddPhone
          ? `<div class="verif-limit-warning">
              Phone limit reached (${MAX_VERIFICATION_PHONES}/${MAX_VERIFICATION_PHONES}). Remove a phone number to add another, or add an email (${counts.emailCount}/${MAX_VERIFICATION_EMAILS}).
            </div>`
          : ""
      }

      ${formSectionHtml}
      ${challengePanelHtml}

      ${
        isLoadingMethods
          ? `<div class="verif-empty-row">Loading verification methods...</div>`
          : `<div class="verif-group-block">
              <div class="verif-group-label">Email Addresses (${counts.emailCount} / ${MAX_VERIFICATION_EMAILS})</div>
              <div class="verif-method-list">${renderMethodRows(
                emailMethods,
                "No verification email addresses added yet."
              )}</div>
            </div>
            <div class="verif-group-block">
              <div class="verif-group-label">Phone Numbers (${counts.phoneCount} / ${MAX_VERIFICATION_PHONES})</div>
              <div class="verif-method-list">${renderMethodRows(
                phoneMethods,
                "No Philippine mobile numbers added yet. Click + Add Verification Method to register up to 3."
              )}</div>
            </div>`
      }
    `;
  }

  async function refreshVerificationMethods(): Promise<void> {
    isLoadingMethods = true;
    renderVerificationMethodsUi();
    const ident = getActiveOwnerIdentity();
    const res = await listOwnerVerificationMethods(ident);
    isLoadingMethods = false;
    if (res.success && res.data) {
      verificationMethods = res.data;
    }
    renderVerificationMethodsUi();
  }

  function setActiveTab(tab: "avatar" | "2fa"): void {
    const isAvatar = tab === "avatar";
    if (paneAvatar) paneAvatar.hidden = !isAvatar;
    if (pane2fa) pane2fa.hidden = isAvatar;
    tabAvatarBtn?.classList.toggle("btn-red", isAvatar);
    tabAvatarBtn?.classList.toggle("btn-light", !isAvatar);
    tab2faBtn?.classList.toggle("btn-red", !isAvatar);
    tab2faBtn?.classList.toggle("btn-light", isAvatar);
  }

  function render2faSettingsUi(): void {
    const saved = getOwner2FASettings();
    const sess = getOwnerSession();
    if (settings2faGmailInput) {
      settings2faGmailInput.value = saved.gmailAddress || sess?.email || "";
    }
    if (settings2faMobileInput) {
      settings2faMobileInput.value = saved.mobileNumber || sess?.mobileNumber || "";
    }
    if (settings2faMobileError) settings2faMobileError.textContent = "";
    showMethodForm = false;
    editingMethodId = null;
    formErrorMsg = "";
    stopChallengeCooldownTimer();
    challengeCooldownUntilMs = 0;
    activeChallenge = null;
    challengeCodeInput = "";
    challengeErrorMsg = "";
    void refreshVerificationMethods();
  }

  function getDraftPreviewSrc(): string {
    if (draftConfig.mode === "custom") {
      return buildCharacterAvatarDataUrl(draftConfig);
    }
    return draftConfig.uploadedDataUrl || DEFAULT_LOGO_PATH;
  }

  function renderModalState(): void {
    const isCustom = draftConfig.mode === "custom";
    if (modalPreviewImg) {
      modalPreviewImg.src = getDraftPreviewSrc();
    }

    if (hairStyleGrid) {
      hairStyleGrid.innerHTML = CHARACTER_HAIR_STYLES.map((hs) => {
        const isSelected = isCustom && draftConfig.hairStyle === hs.id;
        return `<button type="button" class="char-chip-btn ${
          isSelected ? "active" : ""
        }" data-hair-style="${hs.id}">${hs.label}</button>`;
      }).join("");
    }

    if (accessoryGrid) {
      accessoryGrid.innerHTML = CHARACTER_ACCESSORIES.map((acc) => {
        const isSelected = isCustom && draftConfig.accessory === acc.id;
        return `<button type="button" class="char-chip-btn ${
          isSelected ? "active" : ""
        }" data-accessory="${acc.id}">${acc.label}</button>`;
      }).join("");
    }

    if (skinColorGrid) {
      skinColorGrid.innerHTML = renderSwatchButtons(
        CHARACTER_SKIN_TONES,
        draftConfig.skinColor,
        isCustom,
        "data-skin-hex"
      );
    }
    if (hairColorGrid) {
      hairColorGrid.innerHTML = renderSwatchButtons(
        CHARACTER_HAIR_COLORS,
        draftConfig.hairColor,
        isCustom,
        "data-hair-hex"
      );
    }
    if (jerseyColorGrid) {
      jerseyColorGrid.innerHTML = renderSwatchButtons(
        CHARACTER_JERSEY_COLORS,
        draftConfig.jerseyColor,
        isCustom,
        "data-jersey-hex"
      );
    }
    if (colorGrid) {
      colorGrid.innerHTML = renderSwatchButtons(
        AVATAR_COLORS,
        draftConfig.bgColor,
        isCustom,
        "data-color-hex"
      );
    }
  }

  function openModal(tab: "avatar" | "2fa" = "avatar"): void {
    draftConfig = { ...getOwnerAvatarConfig() };
    renderModalState();
    render2faSettingsUi();
    setActiveTab(tab);
    if (modal) modal.hidden = false;
  }

  function closeModal(): void {
    stopChallengeCooldownTimer();
    if (modal) modal.hidden = true;
  }

  tabAvatarBtn?.addEventListener("click", () => setActiveTab("avatar"));
  tab2faBtn?.addEventListener("click", () => {
    setActiveTab("2fa");
    void refreshVerificationMethods();
  });

  // Verification Methods Manager Delegated Events
  verifMethodsRoot?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "vmContactInput") {
      if (formMethodType === "phone") {
        const sanitized = sanitizePhMobileInput(target.value);
        if (sanitized !== target.value) target.value = sanitized;
        formContactValue = sanitized;
      } else {
        formContactValue = target.value;
      }
      formErrorMsg = "";
    } else if (target.id === "vmLabelInput") {
      formLabelValue = target.value;
    } else if (target.id === "vmOtpCodeInput") {
      const digits = target.value.replace(/\D/g, "").slice(0, 6);
      if (digits !== target.value) target.value = digits;
      challengeCodeInput = digits;
      challengeErrorMsg = "";
    }
  });

  verifMethodsRoot?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    if (target.closest("#vmAddMethodBtn")) {
      const counts = getVerificationMethodCounts(verificationMethods);
      if (!counts.canAddEmail && !counts.canAddPhone) {
        showToast("Maximum of 3 emails and 3 phone numbers reached.");
        return;
      }
      editingMethodId = null;
      formMethodType = counts.canAddEmail ? "email" : "phone";
      formContactValue = "";
      formLabelValue = "";
      formErrorMsg = "";
      showMethodForm = true;
      renderVerificationMethodsUi();
      return;
    }

    if (target.closest("#vmCloseFormBtn") || target.closest("#vmCancelFormBtn")) {
      showMethodForm = false;
      editingMethodId = null;
      formErrorMsg = "";
      renderVerificationMethodsUi();
      return;
    }

    const typeBtn = target.closest("[data-vm-type]") as HTMLElement | null;
    if (typeBtn) {
      const nextType = typeBtn.getAttribute("data-vm-type");
      if (nextType === "email" || nextType === "phone") {
        formMethodType = nextType;
        formContactValue = "";
        formErrorMsg = "";
        renderVerificationMethodsUi();
      }
      return;
    }

    if (target.closest("#vmSubmitFormBtn")) {
      if (isBusyMethodAction) return;
      const ident = getActiveOwnerIdentity();
      isBusyMethodAction = true;
      formErrorMsg = "";
      renderVerificationMethodsUi();
      try {
        const res = editingMethodId
          ? await updateOwnerVerificationMethod({
              ownerId: ident.ownerId,
              primaryEmail: ident.primaryEmail,
              methodId: editingMethodId,
              methodType: formMethodType,
              contactValue: formContactValue,
              label: formLabelValue,
            })
          : await addOwnerVerificationMethod({
              ownerId: ident.ownerId,
              primaryEmail: ident.primaryEmail,
              methodType: formMethodType,
              contactValue: formContactValue,
              label: formLabelValue,
            });
        if (!res.success || !res.data) {
          formErrorMsg = res.error || "Unable to save verification method.";
          return;
        }
        verificationMethods = res.data;
        showMethodForm = false;
        const wasEdit = Boolean(editingMethodId);
        editingMethodId = null;
        formContactValue = "";
        formLabelValue = "";
        showToast(
          wasEdit
            ? "Verification method updated."
            : "Verification method added (Unverified). Click Verify to confirm ownership."
        );
      } finally {
        isBusyMethodAction = false;
        renderVerificationMethodsUi();
      }
      return;
    }

    const editBtn = target.closest("[data-vm-edit]") as HTMLElement | null;
    if (editBtn) {
      const id = editBtn.getAttribute("data-vm-edit");
      const found = verificationMethods.find((m) => m.id === id);
      if (!found) return;
      editingMethodId = found.id;
      formMethodType = found.methodType;
      formContactValue = found.contactValue;
      formLabelValue = found.label || "";
      formErrorMsg = "";
      showMethodForm = true;
      renderVerificationMethodsUi();
      return;
    }

    const removeBtn = target.closest("[data-vm-remove]") as HTMLElement | null;
    if (removeBtn) {
      const id = removeBtn.getAttribute("data-vm-remove");
      const found = verificationMethods.find((m) => m.id === id);
      if (!found || isBusyMethodAction) return;

      const confirmed = await showConfirmModal({
        title: "Remove Verification Method",
        message: `Remove ${found.contactValue} from your account verification methods?`,
        confirmLabel: "Remove",
        tone: "danger",
      });
      if (!confirmed) return;

      const ident = getActiveOwnerIdentity();
      isBusyMethodAction = true;
      renderVerificationMethodsUi();
      try {
        const res = await removeOwnerVerificationMethod({
          ownerId: ident.ownerId,
          primaryEmail: ident.primaryEmail,
          methodId: found.id,
        });
        if (!res.success || !res.data) {
          showToast(res.error || "Unable to remove verification method.");
          return;
        }
        verificationMethods = res.data;
        if (activeChallenge?.methodId === found.id) activeChallenge = null;
        showToast("Verification method removed.");
      } finally {
        isBusyMethodAction = false;
        renderVerificationMethodsUi();
      }
      return;
    }

    const verifyBtn = target.closest("[data-vm-verify]") as HTMLElement | null;
    if (verifyBtn) {
      const id = verifyBtn.getAttribute("data-vm-verify");
      const found = verificationMethods.find((m) => m.id === id);
      if (!found || isBusyMethodAction) return;

      const ident = getActiveOwnerIdentity();
      isBusyMethodAction = true;
      challengeErrorMsg = "";
      renderVerificationMethodsUi();
      try {
        const res = await startVerificationMethodChallenge({
          ownerId: ident.ownerId,
          primaryEmail: ident.primaryEmail,
          method: found,
        });
        if (!res.success || !res.data) {
          showToast(res.error || "Unable to start verification.");
          return;
        }
        if (res.data.deliveryMode === "supabase_email_link") {
          activeChallenge = null;
          challengeCodeInput = "";
          const refreshed = await listOwnerVerificationMethods(ident);
          if (refreshed.success && refreshed.data) {
            verificationMethods = refreshed.data;
          }
          showToast(
            res.data.notice ||
              "Owner email verified against your active Supabase session."
          );
        } else {
          activeChallenge = res.data;
          challengeCodeInput = "";
          if (res.data.cooldownSeconds > 0) {
            startChallengeCooldownTimer(res.data.cooldownSeconds);
          }
          showToast("Verification challenge initiated (30-minute resend cooldown active).");
        }
      } finally {
        isBusyMethodAction = false;
        renderVerificationMethodsUi();
      }
      return;
    }

    if (target.closest("#vmDismissChallengeBtn")) {
      stopChallengeCooldownTimer();
      challengeCooldownUntilMs = 0;
      activeChallenge = null;
      challengeCodeInput = "";
      challengeErrorMsg = "";
      renderVerificationMethodsUi();
      return;
    }

    if (target.closest("#vmResendOtpBtn") && activeChallenge) {
      const found = verificationMethods.find(
        (m) => m.id === activeChallenge?.methodId
      );
      if (!found || isBusyMethodAction) return;
      const ident = getActiveOwnerIdentity();
      isBusyMethodAction = true;
      challengeErrorMsg = "";
      renderVerificationMethodsUi();
      try {
        const res = await startVerificationMethodChallenge({
          ownerId: ident.ownerId,
          primaryEmail: ident.primaryEmail,
          method: found,
        });
        if (!res.success || !res.data) {
          challengeErrorMsg = res.error || "Could not resend code yet.";
          return;
        }
        activeChallenge = res.data;
        challengeCodeInput = "";
        if (res.data.cooldownSeconds > 0) {
          startChallengeCooldownTimer(res.data.cooldownSeconds);
        }
        showToast("Fresh verification code issued (30-minute resend cooldown active).");
      } finally {
        isBusyMethodAction = false;
        renderVerificationMethodsUi();
      }
      return;
    }

    if (target.closest("#vmConfirmOtpBtn") && activeChallenge) {
      if (isBusyMethodAction) return;
      const ident = getActiveOwnerIdentity();
      isBusyMethodAction = true;
      challengeErrorMsg = "";
      renderVerificationMethodsUi();
      try {
        const res = await confirmVerificationMethodChallenge({
          ownerId: ident.ownerId,
          primaryEmail: ident.primaryEmail,
          methodId: activeChallenge.methodId,
          code: challengeCodeInput,
        });
        if (!res.success || !res.data) {
          challengeErrorMsg =
            res.error || "Invalid or expired verification code.";
          return;
        }
        verificationMethods = res.data;
        activeChallenge = null;
        challengeCodeInput = "";
        showToast("Verification method confirmed and marked Verified!");
      } finally {
        isBusyMethodAction = false;
        renderVerificationMethodsUi();
      }
    }
  });

  document
    .getElementById("ownerProfileBtn")
    ?.addEventListener("click", () => openModal("avatar"));
  document
    .getElementById("open2faSettingsBtn")
    ?.addEventListener("click", () => openModal("2fa"));
  document
    .getElementById("closeProfileModalBtn")
    ?.addEventListener("click", closeModal);
  document
    .getElementById("cancelProfileModalBtn")
    ?.addEventListener("click", closeModal);
  document
    .getElementById("cancel2faModalBtn")
    ?.addEventListener("click", closeModal);
  modal?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "profileAvatarModal") {
      closeModal();
    }
  });

  document
    .getElementById("triggerUploadAvatarBtn")
    ?.addEventListener("click", () => avatarInput?.click());

  avatarInput?.addEventListener("change", async () => {
    const file = avatarInput.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 320, 0.85);
      draftConfig = {
        ...draftConfig,
        mode: "upload",
        uploadedDataUrl: compressed,
      };
      renderModalState();
    } catch (err) {
      logError("AvatarModal", "Failed to compress uploaded profile photo.", err);
      showToast("Could not load photo. Please choose JPG, PNG, or WEBP.");
    }
  });

  document
    .getElementById("resetDefaultAvatarBtn")
    ?.addEventListener("click", () => {
      draftConfig = {
        mode: "upload",
        uploadedDataUrl: DEFAULT_LOGO_PATH,
        bgColor: "#fee2e2",
        skinColor: "#e0ac69",
        hairStyle: "fade",
        hairColor: "#18181b",
        jerseyColor: "#c62828",
        accessory: "none",
      };
      if (avatarInput) avatarInput.value = "";
      renderModalState();
    });

  hairStyleGrid?.addEventListener("click", (e) => {
    const hairStyle = (e.target as HTMLElement)
      .closest("[data-hair-style]")
      ?.getAttribute("data-hair-style") as CharacterHairStyle | undefined;
    if (!hairStyle) return;
    draftConfig = { ...draftConfig, mode: "custom", hairStyle };
    renderModalState();
  });

  accessoryGrid?.addEventListener("click", (e) => {
    const accessory = (e.target as HTMLElement)
      .closest("[data-accessory]")
      ?.getAttribute("data-accessory") as CharacterAccessory | undefined;
    if (!accessory) return;
    draftConfig = { ...draftConfig, mode: "custom", accessory };
    renderModalState();
  });

  skinColorGrid?.addEventListener("click", (e) => {
    const hex = (e.target as HTMLElement)
      .closest("[data-skin-hex]")
      ?.getAttribute("data-skin-hex");
    if (!hex) return;
    draftConfig = { ...draftConfig, mode: "custom", skinColor: hex };
    renderModalState();
  });

  hairColorGrid?.addEventListener("click", (e) => {
    const hex = (e.target as HTMLElement)
      .closest("[data-hair-hex]")
      ?.getAttribute("data-hair-hex");
    if (!hex) return;
    draftConfig = { ...draftConfig, mode: "custom", hairColor: hex };
    renderModalState();
  });

  jerseyColorGrid?.addEventListener("click", (e) => {
    const hex = (e.target as HTMLElement)
      .closest("[data-jersey-hex]")
      ?.getAttribute("data-jersey-hex");
    if (!hex) return;
    draftConfig = { ...draftConfig, mode: "custom", jerseyColor: hex };
    renderModalState();
  });

  colorGrid?.addEventListener("click", (e) => {
    const hex = (e.target as HTMLElement)
      .closest("[data-color-hex]")
      ?.getAttribute("data-color-hex");
    if (!hex) return;
    draftConfig = { ...draftConfig, mode: "custom", bgColor: hex };
    renderModalState();
  });

  document
    .getElementById("saveProfileAvatarBtn")
    ?.addEventListener("click", async () => {
      const confirmed = await showConfirmModal({
        title: "Save Profile Customization",
        message: "Are you sure you want to update your profile avatar?",
        confirmLabel: "Confirm",
      });
      if (!confirmed) return;

      saveOwnerAvatarConfig(draftConfig);
      const session = getOwnerSession();
      if (session?.userId) {
        void updateOwnerProfileInSupabase(session.userId, {
          avatarConfig: draftConfig,
        });
      }
      if (avatarImg) {
        avatarImg.src = getOwnerAvatar();
      }
      closeModal();
      showToast("Profile avatar updated.");
    });

  document
    .getElementById("save2faSettingsBtn")
    ?.addEventListener("click", async () => {
      const gmail = settings2faGmailInput?.value.trim().toLowerCase() || "";
      const mobileRaw = settings2faMobileInput?.value.trim() || "";

      if (mobileRaw) {
        const phoneCheck = validatePhMobileNumber(mobileRaw, false);
        if (!phoneCheck.valid) {
          if (settings2faMobileError) {
            settings2faMobileError.textContent =
              phoneCheck.error || "Invalid Philippine mobile number.";
          }
          showToast(phoneCheck.error || "Invalid mobile number.");
          return;
        }
      }

      const confirmed = await showConfirmModal({
        title: "Save Security Settings",
        message: "Save updated owner Gmail and contact settings?",
        confirmLabel: "Save",
      });
      if (!confirmed) return;

      const session = getOwnerSession();
      const cleanMobile = validatePhMobileNumber(mobileRaw, false).normalized;
      saveOwner2FASettings({
        preferredMethod: "gmail",
        gmailAddress: gmail || session?.email || "",
        mobileNumber: cleanMobile,
        enabled: true,
      });

      if (session) {
        saveOwnerSession({
          ...session,
          mobileNumber: cleanMobile,
          preferred2faMethod: "gmail",
        });
        if (session.userId) {
          void updateOwnerProfileInSupabase(session.userId, {
            mobileNumber: cleanMobile,
            preferred2faMethod: "gmail",
            twoFactorEnabled: true,
          });
        }
      }

      closeModal();
      showToast("Owner security and contact settings saved.");
    });

  return { openTab: openModal };
}
