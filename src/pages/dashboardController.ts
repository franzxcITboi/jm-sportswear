// ============================================================================
// JM MAKER SPORTSWEAR — OWNER DASHBOARD WORKSPACE SHELL
// Manages owner-only 2FA-verified session guard, collapsible desktop & mobile
// sidebar, upper-right Profile/Settings/Sign-Out dropdown, hover/tap
// notification preview, trackpad back-navigation guard, confirmation pop-ups,
// and all 9 streamlined business modules.
// ============================================================================

import {
  getOwnerAvatar,
  saveOwnerAvatarConfig,
} from "../components/avatarBuilder";
import { initAvatarCustomizationModal } from "../components/avatarModal";
import {
  showConfirmModal,
  showOwnerMagicLinkModal,
} from "../components/confirmModal";
import { STORAGE_KEY, THEME_STORAGE_KEY } from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import { initCustomerPortalAdminModule } from "../modules/customerPortalAdminModule";
import { initWorkflowModule } from "../modules/fulfillment/fulfillmentModule";
import { initInventoryModule } from "../modules/inventoryModule";
import type { ModuleContext, ToastTone } from "../modules/moduleTypes";
import { initNotificationsModule } from "../modules/notificationsModule";
import { initOverviewModule } from "../modules/overviewModule";
import { initPaymentVerificationModule } from "../modules/paymentVerificationModule";
import { initPosSpecsModule } from "../modules/posSpecsModule";
import { initAnalyticsUtilitiesModule } from "../modules/reports/salesReportsModule";
import { initSalesLogbookModule } from "../modules/salesLogbookModule";
import { initStaffMonitoringModule } from "../modules/staff/staffMonitoringModule";
import {
  clearOwnerSession,
  getOwnerSession,
  hydrateOwnerSessionAsync,
  isSessionAuthenticated,
  signOutOwnerAsync,
} from "../services/authService";
import {
  clearLogin2FAVerified,
  getOwner2FASettings,
  markLogin2FAVerified,
  recordMagicLinkActionVerified,
  saveOwner2FASettings,
} from "../services/otpService";
import {
  claimActiveSessionAsync,
  releaseActiveSessionAsync,
  startActiveSessionMonitor,
} from "../services/sessionLimitService";
import {
  clearCachedStoreWorkspaceOwnerId,
  fetchFullSystemStateFromSupabase,
  fetchInventoryItemsFromSupabase,
  flushSupabaseStateSync,
  resolveStoreWorkspaceOwnerId,
  scheduleSupabaseStateSync,
  subscribeToRealtimeStoreChanges,
  updateOwnerProfileInSupabase,
} from "../services/supabaseRepository";
import {
  appendAuditLog,
  loadSystemState,
  saveSystemState,
} from "../store/systemStore";
import type { MagicLinkPurpose } from "../types/auth.types";
import type { PageId, SystemState } from "../types/system.types";
import { sanitizeSafeDashboardPage } from "../utils/appUrl";
import { escapeHtml } from "../utils/dom";
import { initGlobalInfoTipListeners } from "../utils/infoTip";
import {
  allowIntentionalNavigation,
  initDashboardNavigationGuard,
} from "../utils/navigationGuard";

const SIDEBAR_COLLAPSE_KEY = "jm_sidebar_collapsed_v1";

const PAGE_TITLES: Record<PageId, string> = {
  overview: "Dashboard",
  inventory: "Finished Goods",
  "customer-portal": "Customer Portal",
  "pos-specs": "Custom Orders & POS",
  workflow: "Order Fulfillment",
  "payment-proofs": "Payment Proofs",
  "sales-logbook": "Sales History",
  analytics: "Sales Reports",
  "staff-monitoring": "Staff Monitoring",
  notifications: "Notifications",
};

const state: SystemState = loadSystemState();
let currentPage: PageId = "overview";
let activeOwnerUserId: string | undefined;
let isHydratingFromRemote = false;
let hasHydratedFromRemote = !isSupabaseConfigured();
let toastTimer: number | undefined;

function inferToastTone(message: string): ToastTone {
  const lower = message.toLowerCase();
  if (
    /\b(failed|error|unable|invalid|cannot|blocked|denied|expired|duplicate|exceed|missing|protected|not allowed|locked)\b/.test(
      lower
    )
  ) {
    return "error";
  }
  if (
    /\b(enter a |please |select |already in |choose |must be |required|at least)\b/.test(
      lower
    )
  ) {
    return "advisory";
  }
  if (
    /\b(saved|updated|added|confirmed|verified|approved|recorded|copied|loaded|released|removed|deleted|uploaded|restocked|created|generated)\b/.test(
      lower
    )
  ) {
    return "success";
  }
  return "advisory";
}

function showToast(message: string, explicitTone?: ToastTone): void {
  const toastEl = document.getElementById("dashboardToast");
  if (!toastEl) return;
  const tone = explicitTone || inferToastTone(message);
  const titleMap: Record<ToastTone, string> = {
    advisory: "Action Advisory",
    error: "Attention Required",
    success: "Confirmed",
    info: "System Notice",
  };
  const iconSvgMap: Record<ToastTone, string> = {
    advisory: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
    error: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`,
    success: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`,
    info: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`,
  };

  toastEl.className = `dashboard-toast toast-tone-${tone}`;
  toastEl.innerHTML = `
    <span class="dashboard-toast-icon">${iconSvgMap[tone]}</span>
    <span class="dashboard-toast-body">
      <strong class="dashboard-toast-title">${titleMap[tone]}</strong>
      <span class="dashboard-toast-msg">${escapeHtml(message)}</span>
    </span>
    <button type="button" class="dashboard-toast-close" aria-label="Dismiss notification">&times;</button>
  `;
  toastEl.hidden = false;

  toastEl
    .querySelector(".dashboard-toast-close")
    ?.addEventListener("click", () => {
      toastEl.hidden = true;
      if (toastTimer) window.clearTimeout(toastTimer);
    });

  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 5400);
}

function printHtml(htmlContent: string): void {
  const printArea = document.getElementById("printableArea");
  if (!printArea) return;
  const isPortraitReceipt = htmlContent.includes("receipt-portrait-sheet");
  printArea.innerHTML = htmlContent;
  printArea.classList.toggle("printable-portrait-receipt", isPortraitReceipt);
  document.body.classList.toggle("printing-portrait-receipt", isPortraitReceipt);

  const existingPageRule = document.getElementById("jmDynamicPrintPageRule");
  if (existingPageRule) existingPageRule.remove();
  if (isPortraitReceipt) {
    const styleEl = document.createElement("style");
    styleEl.id = "jmDynamicPrintPageRule";
    styleEl.textContent = "@media print { @page { size: portrait; margin: 8mm; } }";
    document.head.appendChild(styleEl);
  }

  const cleanup = (): void => {
    document.body.classList.remove("printing-portrait-receipt");
    printArea.classList.remove("printable-portrait-receipt");
    document.getElementById("jmDynamicPrintPageRule")?.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  window.print();
}

function openImagePreview(src: string, title: string): void {
  const modal = document.getElementById("imagePreviewModal");
  const img = document.getElementById(
    "imagePreviewImg"
  ) as HTMLImageElement | null;
  const heading = document.getElementById("imagePreviewTitle");
  if (!modal || !img) return;
  img.src = src;
  if (heading) heading.textContent = title || "Image Preview";
  modal.hidden = false;
}

function closeImagePreview(): void {
  const modal = document.getElementById("imagePreviewModal");
  if (modal) modal.hidden = true;
}

// ============================================================================
// COLLAPSIBLE SIDEBAR (DESKTOP MINIMIZE/EXPAND + MOBILE DRAWER)
// ============================================================================

function closeMobileSidebar(): void {
  const sidebar = document.getElementById("sidebarNav");
  const backdrop = document.getElementById("sidebarBackdrop");
  sidebar?.classList.remove("mobile-open");
  if (backdrop) backdrop.hidden = true;
  document.body.classList.remove("sidebar-drawer-open");
}

function openMobileSidebar(): void {
  const sidebar = document.getElementById("sidebarNav");
  const backdrop = document.getElementById("sidebarBackdrop");
  sidebar?.classList.add("mobile-open");
  if (backdrop) backdrop.hidden = false;
  document.body.classList.add("sidebar-drawer-open");
}

function applySidebarCollapsedState(collapsed: boolean, persist = true): void {
  const root = document.getElementById("appLayoutRoot");
  const btn = document.getElementById("sidebarCollapseBtn");
  root?.classList.toggle("sidebar-collapsed", collapsed);
  if (btn) {
    btn.setAttribute("aria-expanded", String(!collapsed));
    btn.title = collapsed ? "Expand Sidebar" : "Minimize Sidebar";
  }
  if (persist) {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// NOTIFICATION HOVER & TAP PREVIEW POPOVER (UPPER-RIGHT HEADER)
// ============================================================================

function renderNotificationPreview(): void {
  const listEl = document.getElementById("notifPreviewList");
  const markReadBtn = document.getElementById(
    "notifPreviewMarkReadBtn"
  ) as HTMLButtonElement | null;
  if (!listEl) return;

  const recent = (state.notifications || []).slice(0, 5);
  const unreadCount = (state.notifications || []).filter((n) => !n.read).length;
  if (markReadBtn) markReadBtn.hidden = unreadCount === 0;

  if (recent.length === 0) {
    listEl.innerHTML = `<div class="notif-preview-empty">No recent alerts.</div>`;
    return;
  }

  listEl.innerHTML = recent
    .map(
      (n) => `
      <button type="button" class="notif-preview-item ${
        n.read ? "" : "is-unread"
      }" data-preview-notif-id="${escapeHtml(n.id)}" data-preview-target="${escapeHtml(
        n.targetPage
      )}" data-preview-order="${escapeHtml(n.linkedOrderId || "")}">
        <span class="notif-dot ${escapeHtml(n.severity || "info")}"></span>
        <span class="notif-preview-copy">
          <strong>${escapeHtml(n.title)}</strong>
          <small>${escapeHtml(n.message)}</small>
          <em>${escapeHtml(n.timestamp)}</em>
        </span>
      </button>
    `
    )
    .join("");
}

function renderTopHeaderBadges(): void {
  const unreadCount = (state.notifications || []).filter((n) => !n.read).length;
  const topBadge = document.getElementById("topbarNotifBadge");
  const navNotifBadge = document.getElementById("navNotifBadge");
  if (topBadge) {
    topBadge.textContent = String(unreadCount);
    topBadge.hidden = unreadCount === 0;
  }
  if (navNotifBadge) {
    navNotifBadge.textContent = String(unreadCount);
    navNotifBadge.hidden = unreadCount === 0;
  }

  const pendingPaymentsCount = (state.paymentProofSubmissions || []).filter(
    (s) => s.status === "Pending Verification"
  ).length;
  const navPaymentsBadge = document.getElementById("navPaymentsBadge");
  if (navPaymentsBadge) {
    navPaymentsBadge.textContent = String(pendingPaymentsCount);
    navPaymentsBadge.hidden = pendingPaymentsCount === 0;
  }

  renderNotificationPreview();
}

// ============================================================================
// NAVIGATION & MODULE LIFECYCLE
// ============================================================================

let moduleMap: Partial<
  Record<PageId, { render: () => void; destroy?: () => void }>
> = {};

function renderActiveModule(): void {
  moduleMap[currentPage]?.render();
}

function refreshAll(): void {
  saveSystemState(state);
  if (activeOwnerUserId && !isHydratingFromRemote && hasHydratedFromRemote) {
    scheduleSupabaseStateSync(activeOwnerUserId, state);
  }
  renderTopHeaderBadges();
  renderActiveModule();
}

function navigateTo(page: PageId, orderId?: string): void {
  const validPage: PageId = page in PAGE_TITLES ? page : "overview";
  if (orderId) {
    state.selectedOrderId = orderId;
    saveSystemState(state);
  }
  currentPage = validPage;

  document
    .querySelectorAll<HTMLElement>("[data-page-view]")
    .forEach((panel) => {
      panel.hidden = panel.getAttribute("data-page-view") !== validPage;
    });

  document
    .querySelectorAll<HTMLButtonElement>("[data-nav-page]")
    .forEach((btn) => {
      btn.classList.toggle(
        "active",
        btn.getAttribute("data-nav-page") === validPage
      );
    });

  const titleEl = document.getElementById("pageHeaderTitle");
  const backBtn = document.getElementById(
    "backToDashboardBtn"
  ) as HTMLButtonElement | null;

  if (titleEl) titleEl.textContent = PAGE_TITLES[validPage];
  if (backBtn) backBtn.hidden = validPage === "overview";

  closeMobileSidebar();
  renderTopHeaderBadges();
  renderActiveModule();
  window.scrollTo({ top: 0, behavior: "smooth" });

  // If navigating to Finished Goods while remote boot hydration previously failed,
  // re-fetch Finished Goods directly from Supabase so saved products always appear.
  if (
    validPage === "inventory" &&
    isSupabaseConfigured() &&
    activeOwnerUserId &&
    !hasHydratedFromRemote &&
    !isHydratingFromRemote
  ) {
    void fetchInventoryItemsFromSupabase(activeOwnerUserId).then((res) => {
      if (res.success && res.data) {
        state.inventory = res.data;
        saveSystemState(state);
        renderActiveModule();
      }
    });
  }
}

// ============================================================================
// THEME PERSISTENCE
// ============================================================================

function applyTheme(theme: "light" | "dark", syncRemote = true): void {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(THEME_STORAGE_KEY, theme);
  const iconEl = document.getElementById("themeToggleIcon");
  const textEl = document.getElementById("themeToggleText");
  if (iconEl) iconEl.innerHTML = theme === "dark" ? "&#9728;" : "&#9790;";
  if (textEl) {
    textEl.textContent =
      theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode";
  }
  if (syncRemote && activeOwnerUserId) {
    void updateOwnerProfileInSupabase(activeOwnerUserId, {
      themePreference: theme,
    });
  }
}

function initTheme(): void {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  const initialTheme: "light" | "dark" = saved === "dark" ? "dark" : "light";
  applyTheme(initialTheme, false);

  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const current =
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : "light";
    applyTheme(current === "dark" ? "light" : "dark", true);
    showToast(
      `Switched to ${current === "dark" ? "Light" : "Dark"} mode.`
    );
  });
}

// ============================================================================
// UPPER-RIGHT DROPDOWNS (NOTIFICATION PREVIEW + PROFILE / SETTINGS / SIGN OUT)
// ============================================================================

function initTopbarMenus(): void {
  // 1. Notification Preview (Hover on desktop + Tap on mobile)
  const notifWrap = document.getElementById("notifPreviewWrap");
  const notifBtn = document.getElementById("topbarNotifBtn");
  const notifPop = document.getElementById("notifPreviewPopover");
  let hoverCloseTimer: number | undefined;

  const openNotifPop = (): void => {
    if (hoverCloseTimer) window.clearTimeout(hoverCloseTimer);
    renderNotificationPreview();
    if (notifPop) notifPop.hidden = false;
    notifBtn?.setAttribute("aria-expanded", "true");
  };

  const closeNotifPop = (): void => {
    if (notifPop) notifPop.hidden = true;
    notifBtn?.setAttribute("aria-expanded", "false");
  };

  notifWrap?.addEventListener("mouseenter", () => {
    if (window.matchMedia("(hover: hover)").matches) {
      openNotifPop();
    }
  });
  notifWrap?.addEventListener("mouseleave", () => {
    if (window.matchMedia("(hover: hover)").matches) {
      hoverCloseTimer = window.setTimeout(closeNotifPop, 180);
    }
  });

  notifBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const profileMenuEl = document.getElementById("headerProfileDropdown");
    const profileBtnEl = document.getElementById("headerProfileMenuBtn");
    if (profileMenuEl) profileMenuEl.hidden = true;
    profileBtnEl?.setAttribute("aria-expanded", "false");
    if (notifPop && !notifPop.hidden) {
      closeNotifPop();
    } else {
      openNotifPop();
    }
  });

  document
    .getElementById("notifPreviewMarkReadBtn")
    ?.addEventListener("click", (e) => {
      e.stopPropagation();
      state.notifications.forEach((n) => {
        n.read = true;
      });
      refreshAll();
      showToast("All notifications marked as read.");
    });

  document
    .getElementById("notifPreviewViewAllBtn")
    ?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeNotifPop();
      navigateTo("notifications");
    });

  document
    .getElementById("notifPreviewList")
    ?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest(
        "[data-preview-notif-id]"
      ) as HTMLElement | null;
      if (!btn) return;
      const nid = btn.getAttribute("data-preview-notif-id");
      const target = (btn.getAttribute("data-preview-target") ||
        "notifications") as PageId;
      const orderId = btn.getAttribute("data-preview-order") || undefined;
      const item = state.notifications.find((n) => n.id === nid);
      if (item && !item.read) {
        item.read = true;
        saveSystemState(state);
        if (activeOwnerUserId && hasHydratedFromRemote) {
          scheduleSupabaseStateSync(activeOwnerUserId, state);
        }
      }
      closeNotifPop();
      navigateTo(target, orderId);
    });

  // 2. Upper-Right Profile / Customization / Sign-Out Dropdown
  const profileWrap = document.getElementById("headerProfileWrap");
  const profileBtn = document.getElementById("headerProfileMenuBtn");
  const profileMenu = document.getElementById("headerProfileDropdown");

  const closeProfileMenu = (): void => {
    if (profileMenu) profileMenu.hidden = true;
    profileBtn?.setAttribute("aria-expanded", "false");
  };

  profileBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeNotifPop();
    if (profileMenu) {
      const nextOpen = profileMenu.hidden;
      profileMenu.hidden = !nextOpen;
      profileBtn.setAttribute("aria-expanded", String(nextOpen));
    }
  });

  profileMenu?.addEventListener("click", () => {
    closeProfileMenu();
  });

  document.addEventListener("click", (e) => {
    const target = e.target as Node | null;
    if (profileWrap && target && !profileWrap.contains(target)) {
      closeProfileMenu();
    }
    if (notifWrap && target && !notifWrap.contains(target)) {
      closeNotifPop();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeProfileMenu();
      closeNotifPop();
      closeImagePreview();
      closeMobileSidebar();
    }
  });
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

async function initDashboard(): Promise<void> {
  // Handle returning from a restricted-action verification email (?verified_action=1&return_page=...)
  const urlParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(
    (window.location.hash || "").replace(/^#/, "")
  );
  const isVerifiedActionCallback = urlParams.get("verified_action") === "1";
  const safeReturnPage = sanitizeSafeDashboardPage(urlParams.get("return_page"));
  const verifyErrorCode = (
    hashParams.get("error_code") ||
    urlParams.get("error_code") ||
    hashParams.get("error") ||
    urlParams.get("error") ||
    ""
  ).toLowerCase();
  const verifyErrorDesc =
    hashParams.get("error_description") ||
    urlParams.get("error_description") ||
    "";
  let verificationToastMessage = "";

  if (safeReturnPage) {
    currentPage = safeReturnPage;
  }

  // Hydrate authoritative Supabase Auth session (falls back to dev session only when Supabase is unconfigured)
  const useCloudSync = isSupabaseConfigured();
  const session = useCloudSync
    ? await hydrateOwnerSessionAsync()
    : getOwnerSession();

  if (isVerifiedActionCallback) {
    try {
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch {
      // ignore
    }
    if (verifyErrorCode || verifyErrorDesc) {
      verificationToastMessage =
        verifyErrorCode.includes("expired") || /expired/i.test(verifyErrorDesc)
          ? "Your verification link expired. Please request a fresh verification link."
          : "Verification link is invalid or already used. Please request a new link if needed.";
    } else if (isSessionAuthenticated(session) && session?.email) {
      markLogin2FAVerified(session.email);
      recordMagicLinkActionVerified(session.email);
      verificationToastMessage =
        "Owner verification completed! You are back on the page where verification started.";
    }
  }

  // Strict role isolation: customer accounts must NEVER access the Owner Dashboard
  if (session?.role === "customer") {
    allowIntentionalNavigation();
    window.location.replace("./customer.html");
    return;
  }

  if (session?.role === "staff") {
    allowIntentionalNavigation();
    window.location.replace("./staff.html");
    return;
  }

  // Require an authenticated owner session (works directly with Email + Password
  // even when Supabase Magic Link is disabled)
  if (!isSessionAuthenticated(session) || !session) {
    allowIntentionalNavigation();
    window.location.replace("./index.html");
    return;
  }

  // Enforce database-backed concurrent active user limit on dashboard entry too
  // (skipped in local prototype mode where Supabase is not active)
  let sessionInactivityMinutes = 15;
  if (useCloudSync) {
    const claim = await claimActiveSessionAsync();
    if (!claim.allowed) {
      clearCachedStoreWorkspaceOwnerId();
      clearOwnerSession();
      clearLogin2FAVerified();
      await signOutOwnerAsync();
      allowIntentionalNavigation();
      const notice = encodeURIComponent(
        claim.error ||
          `Maximum simultaneous active users reached (${claim.activeCount}/${claim.maxAllowed}). Please try again later.`
      );
      window.location.replace(`./index.html?session_notice=${notice}`);
      return;
    }
    sessionInactivityMinutes = claim.inactivityMinutes || 15;
  }

  markLogin2FAVerified(session.email);

  let stopSessionMonitor: (() => void) | null = null;
  let unsubscribeRealtime: (() => void) | null = null;
  let unsubscribeAuthListener: (() => void) | null = null;
  let isRedirectingToLogin = false;

  const cleanupDashboardResources = (): void => {
    stopSessionMonitor?.();
    stopSessionMonitor = null;
    unsubscribeRealtime?.();
    unsubscribeRealtime = null;
    unsubscribeAuthListener?.();
    unsubscribeAuthListener = null;
    Object.values(moduleMap).forEach((mod) => {
      mod?.destroy?.();
    });
  };

  const redirectOutOfDashboard = async (notice?: string): Promise<void> => {
    if (isRedirectingToLogin) return;
    isRedirectingToLogin = true;
    cleanupDashboardResources();
    clearCachedStoreWorkspaceOwnerId();
    clearOwnerSession();
    clearLogin2FAVerified();
    await signOutOwnerAsync();
    allowIntentionalNavigation();
    const dest = notice
      ? `./index.html?session_notice=${encodeURIComponent(notice)}`
      : "./index.html";
    window.location.replace(dest);
  };

  if (useCloudSync) {
    stopSessionMonitor = startActiveSessionMonitor({
      initialInactivityMinutes: sessionInactivityMinutes,
      onSessionInvalidated: (notice) => {
        void redirectOutOfDashboard(notice);
      },
    });
  }

  // Enforce immediate redirect if Supabase session expires or signs out elsewhere
  if (useCloudSync && supabase) {
    const { data: authListener } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" && !isRedirectingToLogin) {
        isRedirectingToLogin = true;
        cleanupDashboardResources();
        clearCachedStoreWorkspaceOwnerId();
        clearOwnerSession();
        clearLogin2FAVerified();
        allowIntentionalNavigation();
        window.location.replace("./index.html");
      }
    });
    unsubscribeAuthListener = () => authListener.subscription.unsubscribe();
  }

  activeOwnerUserId = useCloudSync ? session?.userId : undefined;
  if (!useCloudSync) {
    hasHydratedFromRemote = true;
  }

  const ownerNameText = session?.ownerName || "JM Maker Owner";
  const ownerNameEl = document.getElementById("ownerDisplayName");
  const modalOwnerNameEl = document.getElementById("avatarModalOwnerName");
  const ddNameEl = document.getElementById("profileDropdownName");
  const ddEmailEl = document.getElementById("profileDropdownEmail");
  if (ownerNameEl) ownerNameEl.textContent = ownerNameText.split(" ")[0] || "Owner";
  if (modalOwnerNameEl) modalOwnerNameEl.textContent = ownerNameText;
  if (ddNameEl) ddNameEl.textContent = ownerNameText;
  if (ddEmailEl) ddEmailEl.textContent = session?.email || "Authorized Owner";

  const avatarImg = document.getElementById(
    "ownerAvatarImg"
  ) as HTMLImageElement | null;
  if (avatarImg) avatarImg.src = getOwnerAvatar();

  initTheme();
  initTopbarMenus();
  initGlobalInfoTipListeners();
  initAvatarCustomizationModal(showToast);

  // Restore saved desktop sidebar collapse preference
  try {
    const savedCollapse = localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === "1";
    applySidebarCollapsedState(savedCollapse, false);
  } catch {
    // ignore
  }

  document
    .getElementById("sidebarCollapseBtn")
    ?.addEventListener("click", () => {
      const root = document.getElementById("appLayoutRoot");
      const next = !root?.classList.contains("sidebar-collapsed");
      applySidebarCollapsedState(next, true);
    });

  // Prevent accidental horizontal trackpad swipe-back navigation
  initDashboardNavigationGuard(() => {
    showToast("Back swipe blocked to protect your session. Use Sign Out to exit.");
  });

  const ctx: ModuleContext = {
    state,
    navigateTo,
    refreshAll,
    showToast,
    printHtml,
    openImagePreview,
    confirmAction: showConfirmModal,
    requireOwnerVerification: async (
      title: string,
      subtitle?: string,
      purpose: MagicLinkPurpose = "restricted_action"
    ) => {
      const activeSess = getOwnerSession();
      const s2fa = getOwner2FASettings();
      return showOwnerMagicLinkModal({
        title,
        subtitle,
        purpose,
        ownerEmail: activeSess?.email || s2fa.gmailAddress || "",
        returnPage: currentPage,
      });
    },
  };

  moduleMap = {
    overview: initOverviewModule(ctx),
    "pos-specs": initPosSpecsModule(ctx),
    workflow: initWorkflowModule(ctx),
    inventory: initInventoryModule(ctx),
    "customer-portal": initCustomerPortalAdminModule(ctx),
    "payment-proofs": initPaymentVerificationModule(ctx),
    "sales-logbook": initSalesLogbookModule(ctx),
    analytics: initAnalyticsUtilitiesModule(ctx),
    "staff-monitoring": initStaffMonitoringModule(ctx),
    notifications: initNotificationsModule(ctx),
  };

  // Hydrate live PostgreSQL shared store workspace only when cloud sync is active
  if (useCloudSync && activeOwnerUserId) {
    let remote: Awaited<ReturnType<typeof fetchFullSystemStateFromSupabase>> =
      null;
    isHydratingFromRemote = true;
    try {
      const prevSelectedId = state.selectedOrderId;
      remote = await fetchFullSystemStateFromSupabase(activeOwnerUserId);
      if (remote) {
        hasHydratedFromRemote = true;
        Object.assign(state, remote.state);
        if (
          prevSelectedId &&
          state.orders.some((o) => o.id === prevSelectedId)
        ) {
          state.selectedOrderId = prevSelectedId;
        }
        saveSystemState(state);
        if (remote.profile?.theme_preference) {
          applyTheme(remote.profile.theme_preference, false);
        }
        if (
          remote.profile?.mobile_number ||
          remote.profile?.preferred_2fa_method
        ) {
          saveOwner2FASettings({
            gmailAddress: remote.profile.email || session?.email || "",
            mobileNumber: remote.profile.mobile_number || "",
            preferredMethod: "gmail",
          });
        }
        if (remote.avatarConfig) {
          saveOwnerAvatarConfig(remote.avatarConfig);
          if (avatarImg) avatarImg.src = getOwnerAvatar();
        }
      } else {
        hasHydratedFromRemote = false;
        showToast(
          "Unable to retrieve latest records from Supabase. Showing cached data until connection resumes."
        );
      }
    } catch (err) {
      hasHydratedFromRemote = false;
      console.error("[Dashboard] Initial Supabase hydration failed:", err);
      showToast(
        "Unable to retrieve latest records from Supabase. Showing cached data until connection resumes."
      );
    } finally {
      isHydratingFromRemote = false;
    }

    const storeWorkspaceId =
      remote?.storeOwnerId ||
      (await resolveStoreWorkspaceOwnerId(activeOwnerUserId));

    let realtimeRefreshInFlight = false;
    let realtimeRefreshQueued = false;

    const runSerializedRealtimeRefresh = async (): Promise<void> => {
      if (!activeOwnerUserId || isRedirectingToLogin) return;
      if (realtimeRefreshInFlight) {
        realtimeRefreshQueued = true;
        return;
      }

      realtimeRefreshInFlight = true;
      try {
        do {
          realtimeRefreshQueued = false;
          if (!activeOwnerUserId || isRedirectingToLogin) break;
          isHydratingFromRemote = true;
          try {
            const keepOrderId = state.selectedOrderId;
            const latest =
              await fetchFullSystemStateFromSupabase(activeOwnerUserId);
            if (latest && !isRedirectingToLogin) {
              hasHydratedFromRemote = true;
              Object.assign(state, latest.state);
              if (
                keepOrderId &&
                state.orders.some((o) => o.id === keepOrderId)
              ) {
                state.selectedOrderId = keepOrderId;
              }
              saveSystemState(state);
              renderTopHeaderBadges();
              renderActiveModule();
            }
          } catch (err) {
            console.error("[Dashboard] Realtime hydration refresh failed:", err);
          } finally {
            isHydratingFromRemote = false;
          }
        } while (realtimeRefreshQueued && !isRedirectingToLogin);
      } finally {
        realtimeRefreshInFlight = false;
        isHydratingFromRemote = false;
      }
    };

    unsubscribeRealtime = subscribeToRealtimeStoreChanges(
      storeWorkspaceId,
      () => {
        void runSerializedRealtimeRefresh();
      }
    );
  }

  // Wire Sidebar Navigation
  document
    .querySelectorAll<HTMLButtonElement>("[data-nav-page]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const page = btn.getAttribute("data-nav-page") as PageId | null;
        if (page) navigateTo(page);
      });
    });

  document
    .getElementById("brandHomeBtn")
    ?.addEventListener("click", () => navigateTo("overview"));
  document
    .getElementById("backToDashboardBtn")
    ?.addEventListener("click", () => navigateTo("overview"));

  // Mobile Drawer Controls
  document
    .getElementById("sidebarToggleBtn")
    ?.addEventListener("click", openMobileSidebar);
  document
    .getElementById("mobileSidebarCloseBtn")
    ?.addEventListener("click", closeMobileSidebar);
  document
    .getElementById("sidebarBackdrop")
    ?.addEventListener("click", closeMobileSidebar);

  // Image Preview Lightbox
  document
    .getElementById("closeImagePreviewBtn")
    ?.addEventListener("click", closeImagePreview);
  document
    .getElementById("imagePreviewModal")
    ?.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).id === "imagePreviewModal") {
        closeImagePreview();
      }
    });

  // Sign Out (with Confirmation Pop-Up)
  document.getElementById("signOutBtn")?.addEventListener("click", async () => {
    const ok = await showConfirmModal({
      title: "Sign Out",
      message: "Are you sure you want to sign out of JM Maker Sportswear?",
      confirmLabel: "Sign Out",
      tone: "danger",
    });
    if (!ok) return;

    const activeSess = getOwnerSession();
    appendAuditLog(
      state,
      "Authentication",
      `${activeSess?.ownerName || "Owner"} signed out.`,
      {
        actorName: activeSess?.ownerName || "Owner",
        actorRole: "owner_manager",
        actionType: "logout",
      }
    );
    saveSystemState(state);
    if (activeOwnerUserId && hasHydratedFromRemote) {
      await flushSupabaseStateSync(activeOwnerUserId, state);
    }
    isRedirectingToLogin = true;
    cleanupDashboardResources();
    if (useCloudSync) {
      await releaseActiveSessionAsync("logout");
    }
    clearCachedStoreWorkspaceOwnerId();
    allowIntentionalNavigation();
    await signOutOwnerAsync();
    window.location.replace("./index.html");
  });

  // Flush any pending debounced Supabase sync and detach listeners when closing/navigating away
  window.addEventListener("pagehide", () => {
    if (activeOwnerUserId && hasHydratedFromRemote) {
      void flushSupabaseStateSync(activeOwnerUserId, state);
    }
    cleanupDashboardResources();
  });

  // Cross-tab synchronization (shared SystemState)
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) {
      const updated = loadSystemState();
      Object.assign(state, updated);
      renderTopHeaderBadges();
      renderActiveModule();
    }
  });

  navigateTo(currentPage);

  if (verificationToastMessage) {
    showToast(verificationToastMessage);
  }
}

void initDashboard();
