// ============================================================================
// JM MAKER SPORTSWEAR — OWNER PROFILE, AVATAR & 2FA SETTINGS MODAL
// Combines Avatar Customization and Owner 2FA OTP Preferences (Gmail / +63)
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
import {
  getOwner2FASettings,
  saveOwner2FASettings,
} from "../services/otpService";
import { updateOwnerProfileInSupabase } from "../services/supabaseRepository";
import type { OtpChannel } from "../types/auth.types";
import type {
  CharacterAccessory,
  CharacterHairStyle,
  OwnerAvatarConfig,
} from "../types/system.types";
import { compressImageFile } from "../utils/imageCompressor";
import { logError } from "../utils/logger";
import {
  bindLivePhMobileValidation,
  validatePhMobileNumber,
} from "../utils/phoneValidation";
import {
  buildCharacterAvatarDataUrl,
  getOwnerAvatar,
  getOwnerAvatarConfig,
  saveOwnerAvatarConfig,
} from "./avatarBuilder";
import { showConfirmModal, showOwnerOtpModal } from "./confirmModal";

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

  // 2FA Controls
  const settings2faGmailBtn = document.getElementById("settings2faGmailBtn");
  const settings2faMobileBtn = document.getElementById("settings2faMobileBtn");
  const settings2faGmailInput = document.getElementById(
    "settings2faGmailInput"
  ) as HTMLInputElement | null;
  const settings2faMobileInput = document.getElementById(
    "settings2faMobileInput"
  ) as HTMLInputElement | null;
  const settings2faMobileError = document.getElementById("settings2faMobileError");

  bindLivePhMobileValidation(settings2faMobileInput, settings2faMobileError, false);

  let draftConfig: OwnerAvatarConfig = getOwnerAvatarConfig();
  let draft2faChannel: OtpChannel = getOwner2FASettings().preferredMethod || "gmail";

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
    draft2faChannel = saved.preferredMethod || "gmail";
    if (settings2faGmailInput) {
      settings2faGmailInput.value = saved.gmailAddress || sess?.email || "";
    }
    if (settings2faMobileInput) {
      settings2faMobileInput.value = saved.mobileNumber || sess?.mobileNumber || "";
    }
    if (settings2faMobileError) settings2faMobileError.textContent = "";
    update2faChannelButtons();
  }

  function update2faChannelButtons(): void {
    settings2faGmailBtn?.classList.toggle("btn-red", draft2faChannel === "gmail");
    settings2faGmailBtn?.classList.toggle("btn-light", draft2faChannel !== "gmail");
    settings2faMobileBtn?.classList.toggle("btn-red", draft2faChannel === "mobile");
    settings2faMobileBtn?.classList.toggle("btn-light", draft2faChannel !== "mobile");
  }

  settings2faGmailBtn?.addEventListener("click", () => {
    draft2faChannel = "gmail";
    update2faChannelButtons();
  });
  settings2faMobileBtn?.addEventListener("click", () => {
    draft2faChannel = "mobile";
    update2faChannelButtons();
  });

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
    if (modal) modal.hidden = true;
  }

  tabAvatarBtn?.addEventListener("click", () => setActiveTab("avatar"));
  tab2faBtn?.addEventListener("click", () => setActiveTab("2fa"));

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

      if (draft2faChannel === "mobile" || mobileRaw) {
        const phoneCheck = validatePhMobileNumber(
          mobileRaw,
          draft2faChannel === "mobile"
        );
        if (!phoneCheck.valid) {
          if (settings2faMobileError) {
            settings2faMobileError.textContent =
              phoneCheck.error || "Invalid Philippine mobile number.";
          }
          showToast(phoneCheck.error || "Invalid mobile number.");
          return;
        }
      }

      const session = getOwnerSession();
      const otpOk = await showOwnerOtpModal({
        title: "Verify 2FA Settings Update",
        subtitle:
          "Complete OTP verification before changing your preferred 2FA method or contact.",
        purpose: "restricted_action",
        ownerEmail: gmail || session?.email || "",
        ownerMobile: mobileRaw,
      });
      if (!otpOk) return;

      const cleanMobile = validatePhMobileNumber(mobileRaw, false).normalized;
      saveOwner2FASettings({
        preferredMethod: draft2faChannel,
        gmailAddress: gmail || session?.email || "",
        mobileNumber: cleanMobile,
        enabled: true,
      });

      if (session) {
        saveOwnerSession({
          ...session,
          mobileNumber: cleanMobile,
          preferred2faMethod: draft2faChannel,
        });
        if (session.userId) {
          void updateOwnerProfileInSupabase(session.userId, {
            mobileNumber: cleanMobile,
            preferred2faMethod: draft2faChannel,
            twoFactorEnabled: true,
          });
        }
      }

      closeModal();
      showToast(
        `2FA updated: ${
          draft2faChannel === "gmail" ? "Gmail OTP" : `Mobile OTP (${cleanMobile})`
        } is now preferred.`
      );
    });

  return { openTab: openModal };
}
