// ============================================================================
// JM MAKER SPORTSWEAR — UNIFIED LOCAL LOGIN LANDING CONTROLLER
// Manages Customer Login (returning customer sign-in + 4-field Create Account)
// and separate Owner Login strictly via local storage (no Supabase / cloud).
// ============================================================================

import {
  getOwnerSession,
  isAnyAccountAuthenticated,
  saveOwnerSession,
} from "../services/authService";
import {
  createLocalCustomerAccount,
  signInLocalCustomer,
  signInLocalOwner,
  validateLocalCustomerProfileInput,
} from "../services/localCustomerPortalService";
import type { OwnerSession } from "../types/auth.types";
import { bindLivePhMobileValidation } from "../utils/phoneValidation";

export interface LocalLoginCallbacks {
  onAuthenticated: (session: OwnerSession) => void;
}

export function initLocalLoginController(callbacks: LocalLoginCallbacks): void {
  // Auto-enter dashboard if a local session is already active
  const existingSession = getOwnerSession();
  if (
    existingSession &&
    existingSession.authMode === "local_prototype" &&
    isAnyAccountAuthenticated(existingSession)
  ) {
    callbacks.onAuthenticated(existingSession);
    return;
  }

  const loginCard = document.getElementById("loginCard");
  const statusBanner = document.getElementById("statusBanner");

  // Role switcher tabs (Customer Login | Owner Login)
  const tabCustomer = document.getElementById(
    "tabCustomerLogin"
  ) as HTMLButtonElement | null;
  const tabOwner = document.getElementById(
    "tabOwnerLogin"
  ) as HTMLButtonElement | null;
  const customerLoginForm = document.getElementById(
    "customerLoginForm"
  ) as HTMLFormElement | null;
  const ownerLoginForm = document.getElementById(
    "ownerLoginForm"
  ) as HTMLFormElement | null;

  // Customer Login fields
  const custSignInInput = document.getElementById(
    "custSignInInput"
  ) as HTMLInputElement | null;
  const custSignInError = document.getElementById("custSignInError");
  const openCreateCustomerBtn = document.getElementById(
    "openCreateCustomerBtn"
  ) as HTMLButtonElement | null;

  // Owner Login fields
  const ownerEmailInput = document.getElementById(
    "ownerEmailInput"
  ) as HTMLInputElement | null;
  const ownerEmailError = document.getElementById("ownerEmailError");
  const ownerPasswordInput = document.getElementById(
    "ownerPasswordInput"
  ) as HTMLInputElement | null;
  const ownerPasswordError = document.getElementById("ownerPasswordError");
  const toggleOwnerPwdBtn = document.getElementById(
    "toggleOwnerPwdBtn"
  ) as HTMLButtonElement | null;

  // Create Customer Account modal (Exact 4 Required Fields)
  const createModal = document.getElementById("createCustomerModal");
  const closeCreateModalBtn = document.getElementById("closeCreateModalBtn");
  const createCustomerForm = document.getElementById(
    "createCustomerForm"
  ) as HTMLFormElement | null;
  const regFullNameInput = document.getElementById(
    "regFullName"
  ) as HTMLInputElement | null;
  const regAgeInput = document.getElementById(
    "regAge"
  ) as HTMLInputElement | null;
  const regAddressInput = document.getElementById(
    "regAddress"
  ) as HTMLInputElement | null;
  const regPhoneInput = document.getElementById(
    "regPhone"
  ) as HTMLInputElement | null;
  const regFullNameError = document.getElementById("regFullNameError");
  const regAgeError = document.getElementById("regAgeError");
  const regAddressError = document.getElementById("regAddressError");
  const regPhoneError = document.getElementById("regPhoneError");
  const createAccountStatus = document.getElementById("createAccountStatus");

  function showStatus(msg: string, tone: "error" | "success"): void {
    if (!statusBanner) return;
    statusBanner.textContent = msg;
    statusBanner.className = `status-banner status-${tone}`;
    statusBanner.hidden = false;
  }

  function clearStatus(): void {
    if (statusBanner) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
    }
  }

  function shakeCard(): void {
    if (!loginCard) return;
    loginCard.classList.remove("shake-error");
    void loginCard.offsetWidth;
    loginCard.classList.add("shake-error");
  }

  function setRoleTab(role: "customer" | "owner"): void {
    clearStatus();
    const isCustomer = role === "customer";
    tabCustomer?.classList.toggle("is-active", isCustomer);
    tabCustomer?.setAttribute("aria-selected", String(isCustomer));
    tabOwner?.classList.toggle("is-active", !isCustomer);
    tabOwner?.setAttribute("aria-selected", String(!isCustomer));

    if (customerLoginForm) customerLoginForm.hidden = !isCustomer;
    if (ownerLoginForm) ownerLoginForm.hidden = isCustomer;

    if (isCustomer) {
      custSignInInput?.focus();
    } else {
      ownerEmailInput?.focus();
    }
  }

  tabCustomer?.addEventListener("click", () => setRoleTab("customer"));
  tabOwner?.addEventListener("click", () => setRoleTab("owner"));

  // Toggle Owner password visibility
  toggleOwnerPwdBtn?.addEventListener("click", () => {
    if (!ownerPasswordInput) return;
    const isPwd = ownerPasswordInput.type === "password";
    ownerPasswordInput.type = isPwd ? "text" : "password";
    toggleOwnerPwdBtn.textContent = isPwd ? "Hide" : "Show";
  });

  // Live green validation for Customer Sign-In input
  custSignInInput?.addEventListener("input", () => {
    if (custSignInError) custSignInError.textContent = "";
    clearStatus();
    const valid = custSignInInput.value.trim().length >= 2;
    custSignInInput.classList.toggle("input-valid", valid);
    if (valid || !custSignInInput.value.trim()) {
      custSignInInput.classList.remove("input-error");
    }
  });

  // Customer Sign-In Submit
  customerLoginForm?.addEventListener("submit", (e: SubmitEvent) => {
    e.preventDefault();
    clearStatus();
    if (custSignInError) custSignInError.textContent = "";

    const raw = custSignInInput?.value.trim() || "";
    if (!raw) {
      if (custSignInError) {
        custSignInError.textContent =
          "Enter your registered phone number or full name.";
      }
      custSignInInput?.classList.add("input-error");
      shakeCard();
      return;
    }

    const res = signInLocalCustomer(raw);
    if (!res.success || !res.session) {
      showStatus(
        res.error || "Customer account not found. Please create an account.",
        "error"
      );
      shakeCard();
      return;
    }

    saveOwnerSession(res.session);
    showStatus(
      `Welcome back, ${res.session.ownerName}! Opening your Customer Account...`,
      "success"
    );
    window.setTimeout(() => callbacks.onAuthenticated(res.session!), 220);
  });

  // Owner Sign-In Submit (Separate Admin Access)
  ownerLoginForm?.addEventListener("submit", (e: SubmitEvent) => {
    e.preventDefault();
    clearStatus();
    if (ownerEmailError) ownerEmailError.textContent = "";
    if (ownerPasswordError) ownerPasswordError.textContent = "";

    const email = ownerEmailInput?.value.trim() || "";
    const password = ownerPasswordInput?.value || "";

    let hasErr = false;
    if (!email) {
      if (ownerEmailError) ownerEmailError.textContent = "Enter owner email.";
      ownerEmailInput?.classList.add("input-error");
      hasErr = true;
    }
    if (!password) {
      if (ownerPasswordError) {
        ownerPasswordError.textContent = "Enter owner password.";
      }
      ownerPasswordInput?.classList.add("input-error");
      hasErr = true;
    }
    if (hasErr) {
      shakeCard();
      return;
    }

    const res = signInLocalOwner(email, password);
    if (!res.success || !res.session) {
      showStatus(res.error || "Incorrect owner email or password.", "error");
      shakeCard();
      return;
    }

    saveOwnerSession(res.session);
    showStatus("Owner authenticated! Opening Owner Dashboard...", "success");
    window.setTimeout(() => callbacks.onAuthenticated(res.session!), 220);
  });

  ownerEmailInput?.addEventListener("input", () => {
    if (ownerEmailError) ownerEmailError.textContent = "";
    const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmailInput.value.trim());
    ownerEmailInput.classList.toggle("input-valid", valid);
    if (valid || !ownerEmailInput.value.trim()) {
      ownerEmailInput.classList.remove("input-error");
    }
  });
  ownerPasswordInput?.addEventListener("input", () => {
    if (ownerPasswordError) ownerPasswordError.textContent = "";
    const valid = ownerPasswordInput.value.length >= 6;
    ownerPasswordInput.classList.toggle("input-valid", valid);
    if (valid || !ownerPasswordInput.value) {
      ownerPasswordInput.classList.remove("input-error");
    }
  });

  // ==========================================================================
  // CREATE CUSTOMER ACCOUNT MODAL (Exact 4 Required Fields)
  // ==========================================================================
  function openCreateModal(): void {
    if (!createModal) return;
    if (createAccountStatus) {
      createAccountStatus.hidden = true;
      createAccountStatus.textContent = "";
    }
    [regFullNameError, regAgeError, regAddressError, regPhoneError].forEach(
      (el) => {
        if (el) el.textContent = "";
      }
    );
    [regFullNameInput, regAgeInput, regAddressInput, regPhoneInput].forEach(
      (el) => el?.classList.remove("input-error")
    );
    createModal.hidden = false;
    regFullNameInput?.focus();
  }

  function closeCreateModal(): void {
    if (createModal) createModal.hidden = true;
  }

  openCreateCustomerBtn?.addEventListener("click", openCreateModal);
  closeCreateModalBtn?.addEventListener("click", closeCreateModal);
  createModal?.addEventListener("click", (e) => {
    if (e.target === createModal) closeCreateModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && createModal && !createModal.hidden) {
      closeCreateModal();
    }
  });

  // Live green validation for the 4 registration fields
  bindLivePhMobileValidation(regPhoneInput, regPhoneError as HTMLSpanElement | null, true);

  regFullNameInput?.addEventListener("input", () => {
    if (regFullNameError) regFullNameError.textContent = "";
    const valid = regFullNameInput.value.trim().length >= 2;
    regFullNameInput.classList.toggle("input-valid", valid);
    if (valid || !regFullNameInput.value.trim()) {
      regFullNameInput.classList.remove("input-error");
    }
  });

  regAgeInput?.addEventListener("input", () => {
    if (regAgeError) regAgeError.textContent = "";
    const num = Number.parseInt(regAgeInput.value.trim(), 10);
    const valid = Number.isFinite(num) && num >= 13 && num <= 120;
    regAgeInput.classList.toggle("input-valid", valid);
    if (valid || !regAgeInput.value.trim()) {
      regAgeInput.classList.remove("input-error");
    }
  });

  regAddressInput?.addEventListener("input", () => {
    if (regAddressError) regAddressError.textContent = "";
    const valid = regAddressInput.value.trim().length >= 6;
    regAddressInput.classList.toggle("input-valid", valid);
    if (valid || !regAddressInput.value.trim()) {
      regAddressInput.classList.remove("input-error");
    }
  });

  createCustomerForm?.addEventListener("submit", (e: SubmitEvent) => {
    e.preventDefault();
    if (createAccountStatus) createAccountStatus.hidden = true;
    [regFullNameError, regAgeError, regAddressError, regPhoneError].forEach(
      (el) => {
        if (el) el.textContent = "";
      }
    );

    const payload = {
      fullName: regFullNameInput?.value || "",
      age: regAgeInput?.value || "",
      completeAddress: regAddressInput?.value || "",
      phoneNumber: regPhoneInput?.value || "",
    };

    const validation = validateLocalCustomerProfileInput(payload);
    if (!validation.valid) {
      if (validation.errors.fullName && regFullNameError) {
        regFullNameError.textContent = validation.errors.fullName;
        regFullNameInput?.classList.add("input-error");
      }
      if (validation.errors.age && regAgeError) {
        regAgeError.textContent = validation.errors.age;
        regAgeInput?.classList.add("input-error");
      }
      if (validation.errors.completeAddress && regAddressError) {
        regAddressError.textContent = validation.errors.completeAddress;
        regAddressInput?.classList.add("input-error");
      }
      if (validation.errors.phoneNumber && regPhoneError) {
        regPhoneError.textContent = validation.errors.phoneNumber;
        regPhoneInput?.classList.add("input-error");
      }
      return;
    }

    const result = createLocalCustomerAccount(payload);
    if (!result.success || !result.session) {
      if (result.errors?.phoneNumber && regPhoneError) {
        regPhoneError.textContent = result.errors.phoneNumber;
        regPhoneInput?.classList.add("input-error");
      }
      if (createAccountStatus) {
        createAccountStatus.textContent =
          result.error || "Unable to create customer account.";
        createAccountStatus.className = "status-banner status-error";
        createAccountStatus.hidden = false;
      }
      return;
    }

    saveOwnerSession(result.session);
    if (createAccountStatus) {
      createAccountStatus.textContent = `Account created for ${result.session.ownerName}! Opening your Customer Account...`;
      createAccountStatus.className = "status-banner status-success";
      createAccountStatus.hidden = false;
    }
    window.setTimeout(() => callbacks.onAuthenticated(result.session!), 300);
  });
}
