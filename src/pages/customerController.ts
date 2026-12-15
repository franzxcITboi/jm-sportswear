// ============================================================================
// JM MAKER SPORTSWEAR — LIVE SUPABASE 7-SECTION CUSTOMER ACCOUNT PORTAL
// Sections (Finished Goods Inventory excluded from customer portal):
//   1. Dashboard
//   2. Product Catalog
//   3. Custom Order Form
//   4. My Orders (10-stage lifecycle)
//   5. Transaction Monitoring (Transaction History, Payments, Delivery)
//   6. Documents (Quotations, Sales Orders, Invoices, Delivery Receipts, Files)
//   7. My Account (Profile, Avatar & Password Management)
//
// Connected directly to Supabase Auth, PostgreSQL RLS, Realtime, and private
// `jm-store-customer-files` Storage.
// ============================================================================

import {
  addCustomMultiValues,
  PREDEFINED_DESIGN_SPECS,
  parseMultiValues,
  removeMultiValue,
  renderMultiSelectPickerHtml,
  renderMultiValueBadgesHtml,
  toggleMultiValue,
} from "../components/multiSelectPicker";
import {
  ADDITIONAL_COLOR_DESIGN_OPTIONS,
  CUSTOM_COLOR_REQUEST_OPTION,
  FABRIC_BASE_COLOR_OPTIONS,
  FONT_COLOR_OPTIONS,
  JERSEY_NUMBER_COLOR_OPTIONS,
  normalizeCustomSizeCode,
  SUGGESTED_DESIGN_CHANGES_OPTIONS,
  sortSizeCodes,
  STANDARD_SIZES,
  THEME_STORAGE_KEY,
} from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  clearOwnerSession,
  getOwnerSession,
  hydrateOwnerSessionAsync,
  isCustomerSession,
  isStaffSession,
  saveOwnerSession,
  signOutOwnerAsync,
} from "../services/authService";
import {
  cancelCustomerOrderRequestAsync,
  fetchCustomerPortalSnapshotAsync,
  markCustomerNotificationsReadAsync,
  removeCustomerFileFromStorageAsync,
  subscribeToCustomerPortalRealtime,
  submitCustomerOrderRequestAsync,
  updateCustomerAvatarInDatabaseAsync,
  updateCustomerPasswordAsync,
  updateCustomerProfileAsync,
  uploadCustomerAttachmentAsync,
  uploadCustomerAvatarAsync,
} from "../services/customerPortalService";
import {
  CUSTOMER_ORDER_STATUSES,
  ORDER_UNITS_OF_MEASUREMENT,
  type CustomerActivityEntry,
  type CustomerCatalogProduct,
  type CustomerDeliveryMonitorRow,
  type CustomerDocumentRecord,
  type CustomerDocumentType,
  type CustomerNotification,
  type CustomerOrderRequest,
  type CustomerOrderRequestStatus,
  type CustomerPaymentMonitorRow,
  type CustomerProfile,
  type CustomerTransactionRow,
  type OrderUnitOfMeasurement,
} from "../types/customer.types";
import type { CustomOrder } from "../types/system.types";
import { escapeHtml } from "../utils/dom";
import { formatPeso, getTodayIsoDate } from "../utils/formatters";
import {
  renderJerseyIcon,
  renderJerseyOrderIcon,
  renderMiniJerseyThumbHtml,
  renderNotificationBellIcon,
  renderPesoPaymentIcon,
  renderSearchBoxHtml,
  renderStackedJerseysIcon,
  renderStaffProfileIcon,
} from "../utils/icons";

type PortalTabId =
  | "dashboard"
  | "catalog"
  | "custom-order"
  | "orders"
  | "transactions"
  | "documents"
  | "account";

const ACTIVE_ORDER_STAGES: readonly CustomerOrderRequestStatus[] = [
  "Submitted",
  "Under Review",
  "Quotation Sent",
  "Approved",
  "In Production",
  "Ready for Delivery",
  "Dispatched",
  "Delivered",
  "Completed",
];

let activeSection: PortalTabId = "dashboard";
let activeAuthUserId = "";
let unsubscribeRealtime: (() => void) | null = null;
let isSigningOut = false;

let profile: CustomerProfile | null = null;
let catalogProducts: CustomerCatalogProduct[] = [];
let orderRequests: CustomerOrderRequest[] = [];
let linkedPosOrders: CustomOrder[] = [];
let transactions: CustomerTransactionRow[] = [];
let payments: CustomerPaymentMonitorRow[] = [];
let deliveries: CustomerDeliveryMonitorRow[] = [];
let documents: CustomerDocumentRecord[] = [];
let notifications: CustomerNotification[] = [];
let activities: CustomerActivityEntry[] = [];

// Filters & View State
let catalogSearch = "";
let catalogCategory = "ALL";
let catalogAvail: "ALL" | "In Stock" | "Made to Order" | "Low Stock" = "ALL";
let catalogViewMode: "cards" | "table" = "cards";

let ordersSearch = "";
let ordersStatusFilter: "ALL" | CustomerOrderRequestStatus = "ALL";
let docsCategoryFilter: "ALL" | CustomerDocumentType = "ALL";
let lastSubmittedRequest: CustomerOrderRequest | null = null;
let selectedTotalPaymentOrderRef = "";
let justRedirectedOrderRef = "";
let isUploadingAttachment = false;
let isSubmittingOrder = false;
let toastTimer: number | undefined;

interface OrderFormDraft {
  customerName: string;
  companyName: string;
  contactInfo: string;
  selectedProductId: string;
  productSku: string;
  unitPrice: number;
  productDescription: string;
  requestedSpecs: string;
  colorOptions: string[];
  designSpecOptions: string[];
  fabricBaseColorChoice: string;
  fabricBaseColorCustom: string;
  fontColorChoice: string;
  fontColorCustom: string;
  jerseyNumberColorChoice: string;
  jerseyNumberColorCustom: string;
  additionalColorDesignChoice: string;
  additionalColorDesignCustom: string;
  suggestedChangesChoice: string;
  suggestedChangesNote: string;
  dimensionsOrSizes: string;
  sizeKeys: string[];
  sizeBreakdown: Record<string, number>;
  quantity: number;
  unitOfMeasurement: OrderUnitOfMeasurement;
  targetDeliveryDate: string;
  additionalInstructions: string;
  attachmentStorageRef: string | null;
  attachmentPreviewUrl: string | null;
  attachmentName: string | null;
  attachmentMimeType: string | null;
  attachmentSizeBytes: number | null;
}

const draft: OrderFormDraft = {
  customerName: "",
  companyName: "",
  contactInfo: "",
  selectedProductId: "",
  productSku: "",
  unitPrice: 0,
  productDescription: "",
  requestedSpecs: "",
  colorOptions: [],
  designSpecOptions: [],
  fabricBaseColorChoice: FABRIC_BASE_COLOR_OPTIONS[0],
  fabricBaseColorCustom: "",
  fontColorChoice: FONT_COLOR_OPTIONS[0],
  fontColorCustom: "",
  jerseyNumberColorChoice: JERSEY_NUMBER_COLOR_OPTIONS[0],
  jerseyNumberColorCustom: "",
  additionalColorDesignChoice: ADDITIONAL_COLOR_DESIGN_OPTIONS[0],
  additionalColorDesignCustom: "",
  suggestedChangesChoice: SUGGESTED_DESIGN_CHANGES_OPTIONS[0],
  suggestedChangesNote: "",
  dimensionsOrSizes: "",
  sizeKeys: [...STANDARD_SIZES],
  sizeBreakdown: { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 },
  quantity: 1,
  unitOfMeasurement: "pcs",
  targetDeliveryDate: "",
  additionalInstructions: "",
  attachmentStorageRef: null,
  attachmentPreviewUrl: null,
  attachmentName: null,
  attachmentMimeType: null,
  attachmentSizeBytes: null,
};

// ============================================================================
// HELPERS
// ============================================================================

function getInitials(name: string): string {
  const parts = String(name || "CP")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "CP";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatDateReadable(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getStatusPillClass(status: string): string {
  switch (status) {
    case "Completed":
    case "Delivered":
    case "Approved":
    case "Paid":
    case "Fully Paid":
    case "In Stock":
      return "cp-status-green";
    case "Cancelled":
    case "Out of Stock":
    case "Unpaid":
      return "cp-status-red";
    case "Under Review":
    case "Quotation Sent":
    case "Ready for Delivery":
    case "Partially Paid":
    case "Low Stock":
      return "cp-status-amber";
    case "In Production":
    case "Dispatched":
    case "Made to Order":
      return "cp-status-brand";
    default:
      return "cp-status-slate";
  }
}

function sumDraftSizes(): number {
  return Object.values(draft.sizeBreakdown).reduce(
    (acc, n) => acc + Math.max(0, Math.floor(Number(n) || 0)),
    0
  );
}

function getTotalCombinedOrderCount(): number {
  const standaloneCount = linkedPosOrders.filter(
    (o) =>
      !orderRequests.some(
        (r) => r.linkedOrderCode === o.id || r.linkedOrderId === o.id
      )
  ).length;
  return orderRequests.length + standaloneCount;
}

function showToast(
  message: string,
  tone: "success" | "error" | "info" = "info"
): void {
  const el = document.getElementById("cpToast");
  if (!el) return;
  el.className = `cp-toast is-${tone}`;
  el.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="cp-toast-close" aria-label="Dismiss">&times;</button>
  `;
  el.hidden = false;
  el.querySelector(".cp-toast-close")?.addEventListener("click", () => {
    el.hidden = true;
    if (toastTimer) window.clearTimeout(toastTimer);
  });
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 4600);
}

function openLightbox(src: string, caption = ""): void {
  const modal = document.getElementById("cpLightboxModal");
  const img = document.getElementById("cpLightboxImg") as HTMLImageElement | null;
  const cap = document.getElementById("cpLightboxCaption");
  if (!modal || !img) return;
  img.src = src;
  img.alt = caption || "Preview";
  if (cap) cap.textContent = caption;
  modal.hidden = false;
}

function closeLightbox(): void {
  const modal = document.getElementById("cpLightboxModal");
  if (modal) modal.hidden = true;
}

function openDetailModal(
  title: string,
  subtitle: string,
  bodyHtml: string
): HTMLElement | null {
  const modal = document.getElementById("cpDetailModal");
  const titleEl = document.getElementById("cpDetailModalTitle");
  const subEl = document.getElementById("cpDetailModalSub");
  const bodyEl = document.getElementById("cpDetailModalBody");
  if (!modal || !bodyEl) return null;
  if (titleEl) titleEl.textContent = title;
  if (subEl) subEl.textContent = subtitle;
  bodyEl.innerHTML = bodyHtml;
  modal.hidden = false;
  return bodyEl;
}

function closeDetailModal(): void {
  const modal = document.getElementById("cpDetailModal");
  if (modal) modal.hidden = true;
}

function applyTheme(theme: "light" | "dark", persist = true): void {
  document.documentElement.setAttribute("data-theme", theme);
  const label = document.getElementById("cpThemeLabel");
  if (label) label.textContent = theme === "dark" ? "Light Mode" : "Dark Mode";
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
  }
}

function initTheme(): void {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    applyTheme(saved === "dark" ? "dark" : "light", false);
  } catch {
    applyTheme("light", false);
  }
}

function syncDraftDefaults(force = false): void {
  if (!profile) return;
  if (force || !draft.customerName) draft.customerName = profile.fullName;
  if (force || !draft.companyName) draft.companyName = profile.companyName;
  if (force || !draft.contactInfo) draft.contactInfo = profile.phoneNumber;
}

function resetDraft(cleanupUnsubmittedStorage = false): void {
  if (cleanupUnsubmittedStorage && draft.attachmentStorageRef) {
    void removeCustomerFileFromStorageAsync(draft.attachmentStorageRef);
  }
  draft.selectedProductId = "";
  draft.productSku = "";
  draft.unitPrice = 0;
  draft.productDescription = "";
  draft.requestedSpecs = "";
  draft.colorOptions = [];
  draft.designSpecOptions = [];
  draft.fabricBaseColorChoice = FABRIC_BASE_COLOR_OPTIONS[0];
  draft.fabricBaseColorCustom = "";
  draft.fontColorChoice = FONT_COLOR_OPTIONS[0];
  draft.fontColorCustom = "";
  draft.jerseyNumberColorChoice = JERSEY_NUMBER_COLOR_OPTIONS[0];
  draft.jerseyNumberColorCustom = "";
  draft.additionalColorDesignChoice = ADDITIONAL_COLOR_DESIGN_OPTIONS[0];
  draft.additionalColorDesignCustom = "";
  draft.suggestedChangesChoice = SUGGESTED_DESIGN_CHANGES_OPTIONS[0];
  draft.suggestedChangesNote = "";
  draft.dimensionsOrSizes = "";
  draft.sizeKeys = [...STANDARD_SIZES];
  draft.sizeBreakdown = { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 };
  draft.quantity = 1;
  draft.unitOfMeasurement = "pcs";
  draft.targetDeliveryDate = "";
  draft.additionalInstructions = "";
  draft.attachmentStorageRef = null;
  draft.attachmentPreviewUrl = null;
  draft.attachmentName = null;
  draft.attachmentMimeType = null;
  draft.attachmentSizeBytes = null;
  syncDraftDefaults(true);
}

// ============================================================================
// SECTION NAVIGATION (7 Customer Sections)
// ============================================================================

function navigateToSection(section: PortalTabId): void {
  activeSection = section;
  document
    .querySelectorAll<HTMLButtonElement>("[data-cp-section]")
    .forEach((btn) => {
      const target = btn.getAttribute("data-cp-section");
      btn.classList.toggle("is-active", target === section);
    });

  document.querySelectorAll<HTMLElement>("[data-cp-view]").forEach((pane) => {
    const view = pane.getAttribute("data-cp-view");
    pane.hidden = view !== section;
  });

  renderActiveSection();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderActiveSection(): void {
  switch (activeSection) {
    case "dashboard":
      renderDashboardView();
      break;
    case "catalog":
      renderCatalogView();
      break;
    case "custom-order":
      renderCustomOrderView();
      break;
    case "orders":
      renderOrdersView();
      break;
    case "transactions":
      renderTransactionsView();
      break;
    case "documents":
      renderDocumentsView();
      break;
    case "account":
      renderAccountView();
      break;
  }
}

// ============================================================================
// HEADER, RAIL & LIVE SUPABASE DATA REFRESH
// ============================================================================

async function refreshAllDataAsync(): Promise<void> {
  if (!activeAuthUserId) return;

  try {
    const snapshot = await fetchCustomerPortalSnapshotAsync(activeAuthUserId);
    if (!snapshot) return;

    profile = snapshot.profile;
    syncDraftDefaults(false);
    catalogProducts = snapshot.catalogProducts;
    orderRequests = snapshot.requests;
    linkedPosOrders = snapshot.linkedPosOrders;
    transactions = snapshot.transactions;
    payments = snapshot.payments;
    deliveries = snapshot.deliveries;
    documents = snapshot.documents;
    notifications = snapshot.notifications;
    activities = snapshot.activities;

    renderHeaderAndRail();
    renderActiveSection();
  } catch (err) {
    console.error("[CustomerPortal] Failed to refresh portal data:", err);
  }
}

function renderHeaderAndRail(): void {
  if (!profile) return;

  const avatarImg = document.getElementById(
    "cpProfileAvatarImg"
  ) as HTMLImageElement | null;
  const initialsEl = document.getElementById("cpProfileInitials");
  if (avatarImg && initialsEl) {
    if (profile.avatarUrl) {
      avatarImg.src = profile.avatarUrl;
      avatarImg.hidden = false;
      initialsEl.hidden = true;
    } else {
      avatarImg.hidden = true;
      initialsEl.textContent = getInitials(profile.fullName);
      initialsEl.hidden = false;
    }
  }

  const ddName = document.getElementById("cpDropdownName");
  const ddPhone = document.getElementById("cpDropdownPhone");
  const ddCode = document.getElementById("cpDropdownCode");
  if (ddName) ddName.textContent = profile.fullName;
  if (ddPhone) ddPhone.textContent = profile.phoneNumber || profile.email;
  if (ddCode) ddCode.textContent = profile.customerCode;

  const totalOrders = getTotalCombinedOrderCount();

  const navCat = document.getElementById("cpNavCatalogCount");
  const navOrd = document.getElementById("cpNavOrdersCount");
  const navDoc = document.getElementById("cpNavDocsCount");
  if (navCat) navCat.textContent = `${catalogProducts.length} items`;
  if (navOrd) {
    navOrd.textContent = `${totalOrders} order${totalOrders === 1 ? "" : "s"}`;
  }
  if (navDoc) {
    navDoc.textContent = `${documents.length} file${documents.length === 1 ? "" : "s"}`;
  }

  const railCard = document.getElementById("cpRailAccountCard");
  if (railCard) {
    railCard.innerHTML = `
      <span class="cp-rail-account-label">Customer Profile</span>
      <span class="cp-rail-account-name">${escapeHtml(profile.fullName)}</span>
      <span class="cp-code-pill">${escapeHtml(profile.customerCode)}</span>
      <div class="cp-rail-account-meta">
        <div>${escapeHtml(profile.phoneNumber || profile.email)}</div>
        ${
          profile.completeAddress
            ? `<div style="margin-top:0.2rem;">${escapeHtml(profile.completeAddress)}</div>`
            : ""
        }
      </div>
    `;
  }

  const unread = notifications.filter((n) => !n.isRead).length;
  const badge = document.getElementById("cpNotifBadge");
  if (badge) {
    badge.textContent = unread > 99 ? "99+" : String(unread);
    badge.hidden = unread === 0;
  }

  const notifList = document.getElementById("cpNotifList");
  if (notifList) {
    if (notifications.length === 0) {
      notifList.innerHTML = `<p class="cp-empty-inline">No notifications yet.</p>`;
    } else {
      notifList.innerHTML = notifications
        .slice(0, 12)
        .map(
          (n) => `
          <div class="cp-notif-item ${n.isRead ? "" : "is-unread"}" data-notif-id="${escapeHtml(
            n.id
          )}" data-req-id="${escapeHtml(n.requestId || "")}">
            <span class="cp-notif-item-title">${escapeHtml(n.title)}</span>
            <span class="cp-notif-item-msg">${escapeHtml(n.message)}</span>
            <span class="cp-notif-item-time">${escapeHtml(
              formatDateReadable(n.createdAt)
            )}</span>
          </div>`
        )
        .join("");

      notifList
        .querySelectorAll<HTMLElement>(".cp-notif-item")
        .forEach((item) => {
          item.addEventListener("click", () => {
            const nid = item.getAttribute("data-notif-id") || undefined;
            const rid = item.getAttribute("data-req-id");
            const dd = document.getElementById("cpNotifDropdown");
            if (dd) dd.hidden = true;
            void (async () => {
              await markCustomerNotificationsReadAsync(nid ? [nid] : undefined);
              await refreshAllDataAsync();
              if (rid) {
                const targetReq = orderRequests.find((r) => r.id === rid);
                if (targetReq) openOrderRequestDetailModal(targetReq);
              }
            })();
          });
        });
    }
  }
}

// ============================================================================
// 1. DASHBOARD VIEW
// ============================================================================

function renderDashboardView(): void {
  const root = document.getElementById("cpViewDashboard");
  if (!root || !profile) return;

  const totalOrders = getTotalCombinedOrderCount();
  const unreadNotifs = notifications.filter((n) => !n.isRead).length;

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-summary-top">
        <div>
          <h2 class="cp-welcome-title">Welcome back, ${escapeHtml(profile.fullName)}</h2>
          <p class="cp-welcome-meta">
            ${escapeHtml(profile.customerCode)}${
    profile.phoneNumber ? ` &bull; ${escapeHtml(profile.phoneNumber)}` : ""
  }${profile.completeAddress ? ` &bull; ${escapeHtml(profile.completeAddress)}` : ""}
          </p>
        </div>
        <div class="cp-quick-actions">
          <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-quick-go="catalog">
            Product Catalog
          </button>
          <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" data-quick-go="custom-order">
            + New Custom Order
          </button>
          <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-quick-go="orders">
            My Orders
          </button>
          <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-quick-go="transactions">
            Transactions
          </button>
        </div>
      </div>

      <div class="cp-kpi-grid">
        <div class="cp-kpi-card">
          ${renderStackedJerseysIcon("red", "md")}
          <div>
            <div class="cp-kpi-label">Product Catalog</div>
            <div class="cp-kpi-val">${catalogProducts.length}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderJerseyOrderIcon("slate", "md")}
          <div>
            <div class="cp-kpi-label">My Orders</div>
            <div class="cp-kpi-val">${totalOrders}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderPesoPaymentIcon("green", "md")}
          <div>
            <div class="cp-kpi-label">Transactions</div>
            <div class="cp-kpi-val">${transactions.length}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderNotificationBellIcon(unreadNotifs > 0 ? "red" : "amber", "md")}
          <div>
            <div class="cp-kpi-label">Unread Alerts</div>
            <div class="cp-kpi-val">${unreadNotifs}</div>
          </div>
        </div>
      </div>

      <div class="cp-summary-triad">
        <div class="cp-mini-box">
          <div class="cp-mini-box-head">
            <span class="cp-mini-box-title">Customer Profile</span>
            <button type="button" class="cp-link-btn" data-quick-go="account">Edit Profile &rarr;</button>
          </div>
          <div class="cp-profile-summary-rows">
            <div class="cp-kv-row"><span>Full Name</span><strong>${escapeHtml(profile.fullName)}</strong></div>
            <div class="cp-kv-row"><span>Age</span><strong>${profile.age ?? "—"}</strong></div>
            <div class="cp-kv-row"><span>Phone Number</span><strong>${escapeHtml(profile.phoneNumber || "—")}</strong></div>
            <div class="cp-kv-row"><span>Address</span><strong>${escapeHtml(profile.completeAddress || "—")}</strong></div>
            <div class="cp-kv-row"><span>Verification</span><strong><span class="cp-status-pill ${profile.isVerified ? "cp-status-green" : "cp-status-amber"}">${profile.isVerified ? "Verified (One-Time)" : "Pending"}</span></strong></div>
          </div>
        </div>

        <div class="cp-mini-box">
          <div class="cp-mini-box-head">
            <span class="cp-mini-box-title">Recent Activities</span>
            <button type="button" class="cp-link-btn" data-quick-go="orders">View Orders &rarr;</button>
          </div>
          ${
            activities.length === 0
              ? `<p class="cp-muted-sm">No recent activity yet.</p>`
              : `<div class="cp-recent-list">
                  ${activities
                    .slice(0, 4)
                    .map(
                      (a) => `
                    <div class="cp-recent-row" style="cursor:default;">
                      <div class="cp-recent-main">
                        <span class="cp-recent-ref">${escapeHtml(a.action)}</span>
                        <span class="cp-recent-desc">${escapeHtml(a.detail)}</span>
                      </div>
                      <span class="cp-muted-sm" style="white-space:nowrap;">${escapeHtml(
                        a.category
                      )}</span>
                    </div>`
                    )
                    .join("")}
                </div>`
          }
        </div>

        <div class="cp-mini-box">
          <div class="cp-mini-box-head">
            <span class="cp-mini-box-title">Notifications</span>
            ${
              unreadNotifs > 0
                ? `<button type="button" class="cp-link-btn" id="cpDashMarkReadBtn">Mark read</button>`
                : ""
            }
          </div>
          ${
            notifications.length === 0
              ? `<p class="cp-muted-sm">You are all caught up.</p>`
              : `<div class="cp-recent-list">
                  ${notifications
                    .slice(0, 4)
                    .map(
                      (n) => `
                    <div class="cp-recent-row" data-dash-notif-req="${escapeHtml(
                      n.requestId || ""
                    )}">
                      <div class="cp-recent-main">
                        <span class="cp-recent-desc" style="font-weight:700;">${escapeHtml(
                          n.title
                        )}</span>
                        <span class="cp-muted-sm" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(
                          n.message
                        )}</span>
                      </div>
                      ${
                        !n.isRead
                          ? `<span class="cp-status-pill cp-status-brand">New</span>`
                          : ""
                      }
                    </div>`
                    )
                    .join("")}
                </div>`
          }
        </div>
      </div>
    </section>
  `;

  root.querySelectorAll<HTMLElement>("[data-quick-go]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-quick-go") as PortalTabId | null;
      if (target) navigateToSection(target);
    });
  });

  root.querySelector("#cpDashMarkReadBtn")?.addEventListener("click", () => {
    void (async () => {
      await markCustomerNotificationsReadAsync();
      await refreshAllDataAsync();
      showToast("All notifications marked as read.", "success");
    })();
  });

  root.querySelectorAll<HTMLElement>("[data-dash-notif-req]").forEach((row) => {
    const rid = row.getAttribute("data-dash-notif-req");
    if (!rid) return;
    row.addEventListener("click", () => {
      const target = orderRequests.find((r) => r.id === rid);
      if (target) openOrderRequestDetailModal(target);
    });
  });
}

// ============================================================================
// 2. PRODUCT CATALOG VIEW
// ============================================================================

function getFilteredCatalog(): CustomerCatalogProduct[] {
  const q = catalogSearch.trim().toLowerCase();
  return catalogProducts.filter((p) => {
    if (catalogCategory !== "ALL" && p.productType !== catalogCategory) {
      return false;
    }
    if (catalogAvail !== "ALL" && p.availabilityStatus !== catalogAvail) {
      return false;
    }
    if (!q) return true;
    return [
      p.name,
      p.skuCode,
      p.productType,
      p.description,
      p.colorway,
      p.specifications,
      p.sizeSummary,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

function prefillOrderFromCatalog(p: CustomerCatalogProduct): void {
  syncDraftDefaults(false);
  draft.selectedProductId = p.id;
  draft.productSku = p.skuCode;
  draft.unitPrice = Math.max(0, Number(p.unitPrice) || 0);
  draft.productDescription = `${p.name} (${p.skuCode})`;
  draft.colorOptions = parseMultiValues(p.colorway, /[/,|•]+/);
  draft.requestedSpecs = p.specifications || p.description || "";
  if (
    ORDER_UNITS_OF_MEASUREMENT.includes(
      p.unitOfMeasurement as OrderUnitOfMeasurement
    )
  ) {
    draft.unitOfMeasurement = p.unitOfMeasurement as OrderUnitOfMeasurement;
  }
  if (p.sizes.length > 0) {
    draft.sizeKeys = sortSizeCodes([
      ...STANDARD_SIZES,
      ...p.sizes.map((s) => s.sizeLabel),
    ]);
  }
  navigateToSection("custom-order");
  showToast(`Loaded "${p.name}" into your Custom Order Form.`, "success");
}

function openProductDetailModal(p: CustomerCatalogProduct): void {
  const html = `
    <div style="display:flex;gap:1.1rem;align-items:flex-start;flex-wrap:wrap;">
      <div style="width:140px;height:140px;border-radius:12px;background:var(--bg-subtle);border:1px solid var(--border-color);display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0;">
        ${
          p.imageUrl
            ? `<img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(
                p.name
              )}" style="width:100%;height:100%;object-fit:cover;cursor:zoom-in;" id="cpProdModalZoomImg" />`
            : renderMiniJerseyThumbHtml({ colorway: p.colorway, label: p.name })
        }
      </div>
      <div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:0.45rem;">
        <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
          <span class="cp-code-pill">${escapeHtml(p.skuCode)}</span>
          <span class="cp-status-pill ${getStatusPillClass(
            p.availabilityStatus
          )}">${escapeHtml(p.availabilityStatus)}</span>
        </div>
        <div style="font-family:var(--font-heading);font-size:1.35rem;font-weight:700;color:var(--brand-red);">
          ${formatPeso(p.unitPrice)} <span class="cp-muted-sm">/ ${escapeHtml(
    p.unitOfMeasurement
  )}</span>
        </div>
        <p class="cp-product-desc">${escapeHtml(p.description)}</p>
      </div>
    </div>

    <div class="cp-detail-grid">
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Category</div>
        <div class="cp-detail-item-val">${escapeHtml(p.productType)}</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Availability</div>
        <div class="cp-detail-item-val">${
          p.source === "finished_goods"
            ? `${p.availabilityStatus} (${p.stockQty} ${p.unitOfMeasurement})`
            : "Made to Order (Custom Sublimation)"
        }</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Available Color Variations</div>
        <div>${renderMultiValueBadgesHtml(p.colorway, /[/,|•]+/, true)}</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Available Sizes</div>
        <div class="cp-size-pills">${(p.sizes.length > 0
          ? p.sizes.map((s) => s.sizeLabel)
          : [...STANDARD_SIZES]
        )
          .map((sz) => `<span class="cp-size-pill">${escapeHtml(sz)}</span>`)
          .join("")}</div>
      </div>
      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Product Specifications</div>
        <div class="cp-detail-item-val">${escapeHtml(
          p.specifications || p.description
        )}</div>
      </div>
    </div>

    <div class="cp-form-footer">
      <button type="button" class="cp-btn cp-btn-outline" id="cpProdModalCloseBtn">Close</button>
      <button type="button" class="cp-btn cp-btn-primary" id="cpProdModalOrderBtn">
        Request Custom Order
      </button>
    </div>
  `;

  const body = openDetailModal(p.name, `${p.skuCode} • ${p.productType}`, html);
  body
    ?.querySelector("#cpProdModalCloseBtn")
    ?.addEventListener("click", closeDetailModal);
  body?.querySelector("#cpProdModalOrderBtn")?.addEventListener("click", () => {
    closeDetailModal();
    prefillOrderFromCatalog(p);
  });
  body?.querySelector("#cpProdModalZoomImg")?.addEventListener("click", () => {
    if (p.imageUrl) openLightbox(p.imageUrl, p.name);
  });
}

function renderCatalogView(): void {
  const root = document.getElementById("cpViewCatalog");
  if (!root) return;

  const categories = Array.from(
    new Set(catalogProducts.map((p) => p.productType).filter(Boolean))
  ).sort();
  const filtered = getFilteredCatalog();

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderStackedJerseysIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Product Catalog</h2>
            <p class="cp-panel-subtitle">
              Browse JM Maker sportswear apparel, variations, specifications, and live availability
            </p>
          </div>
        </div>
        <div class="cp-panel-header-actions">
          <div class="cp-view-toggle" role="group" aria-label="Catalog layout">
            <button type="button" id="cpCatCardsBtn" class="cp-view-btn ${
              catalogViewMode === "cards" ? "is-active" : ""
            }">Cards</button>
            <button type="button" id="cpCatTableBtn" class="cp-view-btn ${
              catalogViewMode === "table" ? "is-active" : ""
            }">Table</button>
          </div>
        </div>
      </div>

      <div class="cp-toolbar">
        <div class="cp-toolbar-row">
          ${renderSearchBoxHtml({
            id: "cpCatalogSearch",
            value: catalogSearch,
            placeholder: "Search products by name, SKU, category, colorway, or specs...",
          })}
          <div class="cp-toolbar-select">
            <select id="cpCatalogCatSel" class="cp-select" aria-label="Category filter">
              <option value="ALL" ${catalogCategory === "ALL" ? "selected" : ""}>All Categories</option>
              ${categories
                .map(
                  (c) =>
                    `<option value="${escapeHtml(c)}" ${
                      catalogCategory === c ? "selected" : ""
                    }>${escapeHtml(c)}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>
        <div class="cp-filter-pills">
          ${(["ALL", "In Stock", "Made to Order", "Low Stock"] as const)
            .map(
              (f) => `
            <button type="button" class="cp-filter-pill ${
              catalogAvail === f ? "is-active" : ""
            }" data-cat-avail="${f}">${f === "ALL" ? "All Products" : f}</button>`
            )
            .join("")}
        </div>
      </div>

      ${
        filtered.length === 0
          ? `<div class="cp-empty-state">
              <strong>No matching products found</strong>
              <p class="cp-muted-sm">Try another keyword or submit a Custom Order Request for your exact specifications.</p>
              <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" id="cpCatEmptyCustomBtn">
                + Go to Custom Order Form
              </button>
            </div>`
          : catalogViewMode === "table"
            ? `<div class="cp-table-wrap">
                <table class="cp-table">
                  <thead>
                    <tr>
                      <th>Product &amp; SKU</th>
                      <th>Category</th>
                      <th>Specifications &amp; Variations</th>
                      <th>Unit Price</th>
                      <th>Availability</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filtered
                      .map(
                        (p) => `
                      <tr>
                        <td>
                          <div style="display:flex;align-items:center;gap:0.65rem;">
                            ${renderMiniJerseyThumbHtml({
                              imageUrl: p.imageUrl,
                              colorway: p.colorway,
                              label: p.name,
                            })}
                            <div>
                              <div style="font-weight:700;">${escapeHtml(p.name)}</div>
                              <div class="cp-muted-sm">${escapeHtml(p.skuCode)}</div>
                            </div>
                          </div>
                        </td>
                        <td>${escapeHtml(p.productType)}</td>
                        <td>
                          <div style="margin-bottom:0.25rem;">${renderMultiValueBadgesHtml(
                            p.colorway,
                            /[/,|•]+/,
                            true
                          )}</div>
                          <div class="cp-muted-sm">${escapeHtml(p.specifications)}</div>
                        </td>
                        <td style="font-weight:700;color:var(--brand-red);">${formatPeso(
                          p.unitPrice
                        )}</td>
                        <td><span class="cp-status-pill ${getStatusPillClass(
                          p.availabilityStatus
                        )}">${escapeHtml(p.availabilityStatus)}</span></td>
                        <td>
                          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
                            <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-cat-view="${escapeHtml(
                              p.id
                            )}">Details</button>
                            <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" data-cat-order="${escapeHtml(
                              p.id
                            )}">Order</button>
                          </div>
                        </td>
                      </tr>`
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="cp-products-grid">
                ${filtered
                  .map(
                    (p) => `
                  <article class="cp-product-card">
                    <div class="cp-product-media" data-cat-view="${escapeHtml(p.id)}">
                      ${
                        p.imageUrl
                          ? `<img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(
                              p.name
                            )}" loading="lazy" />`
                          : renderMiniJerseyThumbHtml({
                              colorway: p.colorway,
                              label: p.name,
                            })
                      }
                      <span class="cp-product-sku-badge">${escapeHtml(p.skuCode)}</span>
                      <span class="cp-product-media-badge cp-status-pill ${getStatusPillClass(
                        p.availabilityStatus
                      )}">${escapeHtml(p.availabilityStatus)}</span>
                    </div>
                    <div class="cp-product-body">
                      <div class="cp-product-head">
                        <div>
                          <h3 class="cp-product-name">${escapeHtml(p.name)}</h3>
                          <div class="cp-product-cat">${escapeHtml(p.productType)}</div>
                        </div>
                        <span class="cp-product-price">${formatPeso(p.unitPrice)}</span>
                      </div>
                      <p class="cp-product-desc">${escapeHtml(p.description)}</p>
                      <div>${renderMultiValueBadgesHtml(p.colorway, /[/,|•]+/, true)}</div>
                      <div class="cp-size-pills">${(p.sizes.length > 0
                        ? p.sizes.map((s) => s.sizeLabel)
                        : [...STANDARD_SIZES]
                      )
                        .map((sz) => `<span class="cp-size-pill">${escapeHtml(sz)}</span>`)
                        .join("")}</div>
                      <div class="cp-product-footer">
                        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-cat-view="${escapeHtml(
                          p.id
                        )}">View Details</button>
                        <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" data-cat-order="${escapeHtml(
                          p.id
                        )}">Request Order</button>
                      </div>
                    </div>
                  </article>`
                  )
                  .join("")}
              </div>`
      }
    </section>
  `;

  root.querySelector("#cpCatCardsBtn")?.addEventListener("click", () => {
    catalogViewMode = "cards";
    renderCatalogView();
  });
  root.querySelector("#cpCatTableBtn")?.addEventListener("click", () => {
    catalogViewMode = "table";
    renderCatalogView();
  });

  const searchEl = root.querySelector<HTMLInputElement>("#cpCatalogSearch");
  searchEl?.addEventListener("input", () => {
    catalogSearch = searchEl.value;
    renderCatalogView();
    const refocused = document.getElementById(
      "cpCatalogSearch"
    ) as HTMLInputElement | null;
    if (refocused) {
      refocused.focus();
      refocused.setSelectionRange(refocused.value.length, refocused.value.length);
    }
  });

  const catSel = root.querySelector<HTMLSelectElement>("#cpCatalogCatSel");
  catSel?.addEventListener("change", () => {
    catalogCategory = catSel.value;
    renderCatalogView();
  });

  root.querySelectorAll<HTMLButtonElement>("[data-cat-avail]").forEach((btn) => {
    btn.addEventListener("click", () => {
      catalogAvail = (btn.getAttribute("data-cat-avail") ||
        "ALL") as typeof catalogAvail;
      renderCatalogView();
    });
  });

  root.querySelector("#cpCatEmptyCustomBtn")?.addEventListener("click", () => {
    navigateToSection("custom-order");
  });

  root.querySelectorAll<HTMLElement>("[data-cat-view]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-cat-view");
      const found = catalogProducts.find((p) => p.id === id);
      if (found) openProductDetailModal(found);
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-cat-order]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-cat-order");
      const found = catalogProducts.find((p) => p.id === id);
      if (found) prefillOrderFromCatalog(found);
    });
  });
}

// ============================================================================
// 3. CUSTOM ORDER FORM VIEW (10-Section Sequence — Notes ALWAYS LAST)
// ============================================================================

function renderColorPaletteSelectHtml(params: {
  selectId: string;
  customInputId: string;
  label: string;
  options: readonly string[];
  selectedChoice: string;
  customValue: string;
  customPlaceholder: string;
}): string {
  const isCustom = params.selectedChoice === CUSTOM_COLOR_REQUEST_OPTION;
  return `
    <div class="cp-field">
      <label for="${escapeHtml(params.selectId)}">${escapeHtml(params.label)} <span class="cp-req">*</span></label>
      <select id="${escapeHtml(params.selectId)}" class="cp-select is-valid">
        ${params.options
          .map(
            (opt) =>
              `<option value="${escapeHtml(opt)}" ${
                params.selectedChoice === opt ? "selected" : ""
              }>${escapeHtml(opt)}</option>`
          )
          .join("")}
      </select>
      ${
        isCustom
          ? `<div class="cp-custom-subinput">
              <input
                type="text"
                id="${escapeHtml(params.customInputId)}"
                class="cp-input ${params.customValue.trim().length >= 2 ? "is-valid" : ""}"
                value="${escapeHtml(params.customValue)}"
                placeholder="${escapeHtml(params.customPlaceholder)}"
              />
            </div>`
          : ""
      }
    </div>
  `;
}

function renderCustomOrderView(): void {
  const root = document.getElementById("cpViewCustomOrder");
  if (!root || !profile) return;

  if (
    !draft.selectedProductId &&
    !draft.productDescription &&
    catalogProducts.length > 0
  ) {
    const defProd =
      catalogProducts.find((p) => p.source === "custom_package") ||
      catalogProducts[0];
    if (defProd) {
      draft.selectedProductId = defProd.id;
      draft.productSku = defProd.skuCode;
      draft.unitPrice = Math.max(0, Number(defProd.unitPrice) || 0);
      draft.productDescription = `${defProd.name} (${defProd.skuCode})`;
      if (
        ORDER_UNITS_OF_MEASUREMENT.includes(
          defProd.unitOfMeasurement as OrderUnitOfMeasurement
        )
      ) {
        draft.unitOfMeasurement =
          defProd.unitOfMeasurement as OrderUnitOfMeasurement;
      }
    }
  }

  const phToday = getTodayIsoDate();
  const totalFromSizes = sumDraftSizes();
  const effectiveQty = Math.max(1, draft.quantity);
  const estimatedSubtotal = Math.max(0, draft.unitPrice * effectiveQty);
  const isPdf =
    Boolean(draft.attachmentMimeType?.includes("pdf")) ||
    Boolean(draft.attachmentName && /\.pdf$/i.test(draft.attachmentName));
  const isSuggestedCustom =
    draft.suggestedChangesChoice === CUSTOM_COLOR_REQUEST_OPTION;

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyOrderIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Custom Order Form</h2>
            <p class="cp-panel-subtitle">
              Submit custom sportswear specifications, colorway palette, suggested design changes, and design references
            </p>
          </div>
        </div>
        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpCoBackCatalogBtn">
          &uarr; Back to Product Catalog
        </button>
      </div>

      ${
        lastSubmittedRequest
          ? `<div class="cp-confirm-banner">
              <div>
                <div style="font-weight:700;color:var(--green-text);margin-bottom:0.2rem;">
                  &#10003; Custom Order Request Submitted (${escapeHtml(
                    lastSubmittedRequest.paymentStatus
                  )})
                </div>
                <div style="font-size:0.84rem;">
                  Reference Number: <span class="cp-confirm-ref">${escapeHtml(
                    lastSubmittedRequest.referenceCode
                  )}</span> &bull;
                  ${escapeHtml(lastSubmittedRequest.productDescription)} (${
              lastSubmittedRequest.quantity
            } ${escapeHtml(lastSubmittedRequest.unitOfMeasurement)}) &bull;
                  Total Due: <strong>${formatPeso(
                    lastSubmittedRequest.totalAmountDue
                  )}</strong>
                </div>
              </div>
              <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
                <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" id="cpCoOpenPaymentsBtn">
                  View Total Payments
                </button>
                <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpCoTrackLastBtn">
                  Track Order Status
                </button>
                <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpCoDismissBannerBtn">
                  Dismiss
                </button>
              </div>
            </div>`
          : ""
      }

      <form id="cpCustomOrderForm" novalidate class="cp-form-stack">
        <!-- 1. Customer Information -->
        <div class="cp-form-section-title">1. Customer Information</div>
        <div class="cp-form-grid-3">
          <div class="cp-field">
            <label for="coName">Customer Name <span class="cp-req">*</span></label>
            <input type="text" id="coName" class="cp-input ${
              draft.customerName.trim().length >= 2 ? "is-valid" : ""
            }" value="${escapeHtml(draft.customerName)}" placeholder="Your full name" />
            <span class="cp-field-error" id="coNameErr"></span>
          </div>
          <div class="cp-field">
            <label for="coCompany">Company / Team Name (If Applicable)</label>
            <input type="text" id="coCompany" class="cp-input" value="${escapeHtml(
              draft.companyName
            )}" placeholder="e.g., Cabuyao Eagles" />
          </div>
          <div class="cp-field">
            <label for="coContact">Contact Number <span class="cp-req">*</span></label>
            <input type="text" id="coContact" class="cp-input ${
              draft.contactInfo.trim().length >= 4 ? "is-valid" : ""
            }" value="${escapeHtml(draft.contactInfo)}" placeholder="Enter text" />
            <span class="cp-field-error" id="coContactErr"></span>
          </div>
        </div>

        <!-- 2. Product Selection -->
        <div class="cp-form-section-title">2. Product Selection</div>
        <div class="cp-form-grid">
          <div class="cp-field">
            <label for="coProductSelect">Select Product / Apparel Package <span class="cp-req">*</span></label>
            <select id="coProductSelect" class="cp-select is-valid">
              ${catalogProducts
                .map(
                  (p) =>
                    `<option value="${escapeHtml(p.id)}" ${
                      draft.selectedProductId === p.id ? "selected" : ""
                    }>${escapeHtml(p.name)} (${escapeHtml(
                      p.skuCode
                    )}) — ${formatPeso(p.unitPrice)}/${escapeHtml(
                      p.unitOfMeasurement
                    )}</option>`
                )
                .join("")}
              <option value="CUSTOM" ${
                draft.selectedProductId === "CUSTOM" ? "selected" : ""
              }>Other Custom Sportswear Item (Custom Quotation)</option>
            </select>
          </div>
          <div class="cp-field">
            <label for="coDesc">Product / Item Description <span class="cp-req">*</span></label>
            <input type="text" id="coDesc" class="cp-input ${
              draft.productDescription.trim().length >= 3 ? "is-valid" : ""
            }" value="${escapeHtml(
              draft.productDescription
            )}" placeholder="e.g., Full Sublimation Basketball Jersey &amp; Shorts Set" />
            <span class="cp-field-error" id="coDescErr"></span>
          </div>
        </div>

        <!-- 3. Product Specifications -->
        <div class="cp-form-section-title">3. Product Specifications</div>
        <div class="cp-form-grid">
          <div class="cp-col-span-2">
            ${renderMultiSelectPickerHtml({
              pickerKey: "co-specs",
              label: "Design Specifications",
              predefinedOptions: PREDEFINED_DESIGN_SPECS,
              selectedValues: draft.designSpecOptions,
              customPlaceholder: "Add custom design spec...",
              customInputId: "coCustomSpecInput",
              showColorSwatches: false,
              emptyHint: "Choose collar, chest crest, back print, or add custom specs.",
            })}
          </div>
          <div class="cp-field cp-col-span-2">
            <label for="coReqSpecs">Required Specifications</label>
            <textarea id="coReqSpecs" class="cp-textarea" placeholder="Specify fabric type, logo placements, player numbers/names, or special tailoring...">${escapeHtml(
              draft.requestedSpecs
            )}</textarea>
          </div>
        </div>

        <!-- 4. Dimensions / Sizes -->
        <div class="cp-form-section-title">4. Dimensions / Sizes</div>
        <div class="cp-size-matrix-box">
          <div class="ms-picker-head">
            <span class="ms-picker-label">Size Breakdown (Auto-totals Quantity Required)</span>
            <span class="ms-valid-count" id="coSizeTotalBadge">Total from sizes: ${totalFromSizes}</span>
          </div>
          <div class="cp-size-matrix-grid">
            ${draft.sizeKeys
              .map((sz) => {
                const isStd = (STANDARD_SIZES as readonly string[]).includes(sz);
                const val = Math.max(
                  0,
                  Math.floor(Number(draft.sizeBreakdown[sz]) || 0)
                );
                return `
                  <div class="cp-size-cell">
                    <span class="cp-size-cell-label">${escapeHtml(sz)}</span>
                    ${
                      isStd
                        ? ""
                        : `<button type="button" class="cp-size-cell-remove" data-rm-size="${escapeHtml(
                            sz
                          )}" aria-label="Remove ${escapeHtml(sz)}">&times;</button>`
                    }
                    <input type="number" min="0" max="9999" data-sz-qty="${escapeHtml(
                      sz
                    )}" value="${val}" aria-label="Qty ${escapeHtml(sz)}" />
                  </div>`;
              })
              .join("")}
          </div>
          <div class="cp-size-add-row">
            <input type="text" id="coAddSizeInput" class="ms-custom-input" style="max-width:220px;" placeholder="Add custom size (e.g., 3XL)..." />
            <button type="button" id="coAddSizeBtn" class="ms-add-btn">+ Add Size</button>
          </div>
        </div>
        <div class="cp-field">
          <label for="coDimensions">Dimensions or Special Sizing Notes</label>
          <input type="text" id="coDimensions" class="cp-input" value="${escapeHtml(
            draft.dimensionsOrSizes
          )}" placeholder="e.g., Youth sizes or custom chest/length dimensions" />
        </div>

        <!-- 5. Quantity and Unit of Measurement -->
        <div class="cp-form-section-title">5. Quantity and Unit of Measurement</div>
        <div class="cp-form-grid-3">
          <div class="cp-field">
            <label for="coQty">Requested Quantity <span class="cp-req">*</span></label>
            <input type="number" id="coQty" min="1" max="100000" class="cp-input ${
              draft.quantity >= 1 ? "is-valid" : ""
            }" value="${draft.quantity}" />
            <span class="cp-field-error" id="coQtyErr"></span>
          </div>
          <div class="cp-field">
            <label for="coUnit">Unit of Measurement <span class="cp-req">*</span></label>
            <select id="coUnit" class="cp-select is-valid">
              ${ORDER_UNITS_OF_MEASUREMENT.map(
                (u) =>
                  `<option value="${u}" ${
                    draft.unitOfMeasurement === u ? "selected" : ""
                  }>${u}</option>`
              ).join("")}
            </select>
          </div>
          <div class="cp-field">
            <label>Order Subtotal Preview</label>
            <div class="cp-breakdown-row is-highlight" style="height:42px;">
              <span class="cp-muted-sm" id="coUnitPricePreview">${
                draft.unitPrice > 0
                  ? `${formatPeso(draft.unitPrice)} × ${effectiveQty}`
                  : "Custom Quote"
              }</span>
              <strong id="coSubtotalPreview" style="color:var(--brand-red);">${formatPeso(
                estimatedSubtotal
              )}</strong>
            </div>
          </div>
        </div>

        <!-- 6. Color Palette / Colorway -->
        <div class="cp-form-section-title">6. Color Palette / Colorway</div>
        <div class="cp-color-palette-grid">
          ${renderColorPaletteSelectHtml({
            selectId: "coFabricBaseColor",
            customInputId: "coFabricBaseColorCustom",
            label: "Fabric Base Color",
            options: FABRIC_BASE_COLOR_OPTIONS,
            selectedChoice: draft.fabricBaseColorChoice,
            customValue: draft.fabricBaseColorCustom,
            customPlaceholder: "Enter preferred fabric base color or combination...",
          })}
          ${renderColorPaletteSelectHtml({
            selectId: "coFontColor",
            customInputId: "coFontColorCustom",
            label: "Font Color",
            options: FONT_COLOR_OPTIONS,
            selectedChoice: draft.fontColorChoice,
            customValue: draft.fontColorCustom,
            customPlaceholder: "Enter preferred font color or outline combination...",
          })}
          ${renderColorPaletteSelectHtml({
            selectId: "coJerseyNumberColor",
            customInputId: "coJerseyNumberColorCustom",
            label: "Jersey Number Color",
            options: JERSEY_NUMBER_COLOR_OPTIONS,
            selectedChoice: draft.jerseyNumberColorChoice,
            customValue: draft.jerseyNumberColorCustom,
            customPlaceholder: "Enter preferred jersey number color or trim...",
          })}
          ${renderColorPaletteSelectHtml({
            selectId: "coAdditionalColorDesign",
            customInputId: "coAdditionalColorDesignCustom",
            label: "Additional / Requested Color Design",
            options: ADDITIONAL_COLOR_DESIGN_OPTIONS,
            selectedChoice: draft.additionalColorDesignChoice,
            customValue: draft.additionalColorDesignCustom,
            customPlaceholder: "Specify custom color pattern, gradient, or accents...",
          })}
        </div>

        <!-- 7. Suggested Changes to Design Specifications -->
        <div class="cp-form-section-title">7. Suggested Changes to Design Specifications</div>
        <div class="cp-field">
          <label for="coSuggestedChanges">Suggested Changes to Design Specifications</label>
          <select id="coSuggestedChanges" class="cp-select is-valid">
            ${SUGGESTED_DESIGN_CHANGES_OPTIONS.map(
              (opt) =>
                `<option value="${escapeHtml(opt)}" ${
                  draft.suggestedChangesChoice === opt ? "selected" : ""
                }>${escapeHtml(opt)}</option>`
            ).join("")}
          </select>
          ${
            isSuggestedCustom
              ? `<div class="cp-custom-subinput">
                  <textarea
                    id="coSuggestedChangesNote"
                    class="cp-textarea"
                    placeholder="Describe your requested design modification in detail..."
                  >${escapeHtml(draft.suggestedChangesNote)}</textarea>
                </div>`
              : ""
          }
        </div>

        <!-- 8. Target Delivery Date -->
        <div class="cp-form-section-title">8. Target Delivery Date</div>
        <div class="cp-form-grid">
          <div class="cp-field">
            <label for="coTargetDate">Preferred Target Delivery Date</label>
            <input type="date" id="coTargetDate" min="${phToday}" class="cp-input" value="${escapeHtml(
              draft.targetDeliveryDate
            )}" />
            <span class="cp-field-error" id="coDateErr"></span>
          </div>
        </div>

        <!-- 9. Attachments / Design References -->
        <div class="cp-form-section-title">9. Attachments / Design References</div>
        <div class="cp-upload-box">
          <input type="file" id="coFileInput" accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf" hidden />
          ${
            draft.attachmentStorageRef
              ? `<div class="cp-upload-preview">
                  ${
                    isPdf
                      ? `<span class="cp-upload-pdf-badge">PDF</span>`
                      : `<img src="${escapeHtml(
                          draft.attachmentPreviewUrl || ""
                        )}" alt="Reference preview" class="cp-upload-thumb" id="coAttachThumb" />`
                  }
                  <div style="min-width:0;">
                    <div style="font-size:0.84rem;font-weight:700;word-break:break-word;">${escapeHtml(
                      draft.attachmentName || "Reference File"
                    )}</div>
                    <div class="cp-muted-sm">${escapeHtml(
                      formatBytes(draft.attachmentSizeBytes)
                    )}</div>
                  </div>
                </div>
                <div style="display:flex;gap:0.45rem;">
                  <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="coReplaceFileBtn" ${
                    isUploadingAttachment ? "disabled" : ""
                  }>Replace</button>
                  <button type="button" class="cp-btn cp-btn-danger-outline cp-btn-sm" id="coRemoveFileBtn" ${
                    isUploadingAttachment ? "disabled" : ""
                  }>Remove</button>
                </div>`
              : `<div class="cp-upload-trigger" id="coUploadArea">
                  <button type="button" id="coUploadPlusBtn" class="cp-upload-plus-btn" aria-label="Attach file" ${
                    isUploadingAttachment ? "disabled" : ""
                  }>+</button>
                  <div>
                    <div style="font-size:0.86rem;font-weight:700;">${
                      isUploadingAttachment
                        ? "Uploading file to secure Supabase Storage..."
                        : "Attach Drawings, Mockups, or Reference Images"
                    }</div>
                    <div class="cp-muted-sm">JPG, PNG, WEBP, or PDF (max 10 MB)</div>
                  </div>
                </div>`
          }
        </div>

        <!-- 10. Notes / Additional Instructions (ALWAYS THE FINAL SECTION) -->
        <div class="cp-form-section-title">10. Notes / Additional Instructions</div>
        <div class="cp-field">
          <label for="coNotes">Notes / Additional Instructions</label>
          <textarea id="coNotes" class="cp-textarea" placeholder="Preferred delivery schedule, pickup preference, roster notes, or extra instructions...">${escapeHtml(
            draft.additionalInstructions
          )}</textarea>
        </div>

        <div class="cp-form-footer">
          <button type="button" class="cp-btn cp-btn-outline" id="coClearBtn" ${
            isSubmittingOrder ? "disabled" : ""
          }>Clear Form</button>
          <button type="submit" class="cp-btn cp-btn-primary" id="coSubmitOrderBtn" ${
            isSubmittingOrder || isUploadingAttachment ? "disabled" : ""
          }>${
    isSubmittingOrder ? "Submitting Order Request..." : "Submit Custom Order Request"
  }</button>
        </div>
      </form>
    </section>
  `;

  bindCustomOrderEvents(root);
}

function bindCustomOrderEvents(root: HTMLElement): void {
  root.querySelector("#cpCoBackCatalogBtn")?.addEventListener("click", () => {
    navigateToSection("catalog");
  });
  root.querySelector("#cpCoOpenPaymentsBtn")?.addEventListener("click", () => {
    if (lastSubmittedRequest) {
      selectedTotalPaymentOrderRef =
        lastSubmittedRequest.linkedOrderCode ||
        lastSubmittedRequest.referenceCode;
    }
    navigateToSection("transactions");
  });
  root.querySelector("#cpCoTrackLastBtn")?.addEventListener("click", () => {
    const req = lastSubmittedRequest;
    navigateToSection("orders");
    if (req) openOrderRequestDetailModal(req);
  });
  root
    .querySelector("#cpCoDismissBannerBtn")
    ?.addEventListener("click", () => {
      lastSubmittedRequest = null;
      renderCustomOrderView();
    });

  const nameIn = root.querySelector<HTMLInputElement>("#coName");
  const compIn = root.querySelector<HTMLInputElement>("#coCompany");
  const contactIn = root.querySelector<HTMLInputElement>("#coContact");
  const prodSel = root.querySelector<HTMLSelectElement>("#coProductSelect");
  const descIn = root.querySelector<HTMLInputElement>("#coDesc");
  const specsIn = root.querySelector<HTMLTextAreaElement>("#coReqSpecs");
  const dimIn = root.querySelector<HTMLInputElement>("#coDimensions");
  const qtyIn = root.querySelector<HTMLInputElement>("#coQty");
  const unitSel = root.querySelector<HTMLSelectElement>("#coUnit");
  const dateIn = root.querySelector<HTMLInputElement>("#coTargetDate");
  const notesIn = root.querySelector<HTMLTextAreaElement>("#coNotes");

  const updateSubtotalBadge = (): void => {
    const qty = Math.max(1, draft.quantity);
    const sub = Math.max(0, draft.unitPrice * qty);
    const upEl = root.querySelector("#coUnitPricePreview");
    const subEl = root.querySelector("#coSubtotalPreview");
    if (upEl) {
      upEl.textContent =
        draft.unitPrice > 0
          ? `${formatPeso(draft.unitPrice)} × ${qty}`
          : "Custom Quote";
    }
    if (subEl) subEl.textContent = formatPeso(sub);
  };

  prodSel?.addEventListener("change", () => {
    draft.selectedProductId = prodSel.value;
    if (prodSel.value === "CUSTOM") {
      draft.productSku = "";
      draft.unitPrice = 0;
      if (
        catalogProducts.some(
          (p) => draft.productDescription === `${p.name} (${p.skuCode})`
        )
      ) {
        draft.productDescription = "";
      }
      renderCustomOrderView();
      return;
    }
    const chosen = catalogProducts.find((p) => p.id === prodSel.value);
    if (chosen) {
      draft.productSku = chosen.skuCode;
      draft.unitPrice = Math.max(0, Number(chosen.unitPrice) || 0);
      draft.productDescription = `${chosen.name} (${chosen.skuCode})`;
      if (
        ORDER_UNITS_OF_MEASUREMENT.includes(
          chosen.unitOfMeasurement as OrderUnitOfMeasurement
        )
      ) {
        draft.unitOfMeasurement =
          chosen.unitOfMeasurement as OrderUnitOfMeasurement;
      }
      renderCustomOrderView();
    }
  });

  nameIn?.addEventListener("input", () => {
    draft.customerName = nameIn.value;
    nameIn.classList.toggle("is-valid", nameIn.value.trim().length >= 2);
    nameIn.classList.remove("is-invalid");
  });
  compIn?.addEventListener("input", () => {
    draft.companyName = compIn.value;
  });
  contactIn?.addEventListener("input", () => {
    draft.contactInfo = contactIn.value;
    contactIn.classList.toggle("is-valid", contactIn.value.trim().length >= 4);
    contactIn.classList.remove("is-invalid");
  });
  descIn?.addEventListener("input", () => {
    draft.productDescription = descIn.value;
    descIn.classList.toggle("is-valid", descIn.value.trim().length >= 3);
    descIn.classList.remove("is-invalid");
  });
  specsIn?.addEventListener("input", () => {
    draft.requestedSpecs = specsIn.value;
  });
  dimIn?.addEventListener("input", () => {
    draft.dimensionsOrSizes = dimIn.value;
  });
  qtyIn?.addEventListener("input", () => {
    draft.quantity = Math.max(0, Math.floor(Number(qtyIn.value) || 0));
    qtyIn.classList.toggle("is-valid", draft.quantity >= 1);
    qtyIn.classList.remove("is-invalid");
    updateSubtotalBadge();
  });
  unitSel?.addEventListener("change", () => {
    draft.unitOfMeasurement = unitSel.value as OrderUnitOfMeasurement;
  });
  dateIn?.addEventListener("change", () => {
    draft.targetDeliveryDate = dateIn.value;
  });
  notesIn?.addEventListener("input", () => {
    draft.additionalInstructions = notesIn.value;
  });

  const fabricSel = root.querySelector<HTMLSelectElement>("#coFabricBaseColor");
  const fabricCust = root.querySelector<HTMLInputElement>(
    "#coFabricBaseColorCustom"
  );
  const fontSel = root.querySelector<HTMLSelectElement>("#coFontColor");
  const fontCust = root.querySelector<HTMLInputElement>("#coFontColorCustom");
  const numSel = root.querySelector<HTMLSelectElement>("#coJerseyNumberColor");
  const numCust = root.querySelector<HTMLInputElement>(
    "#coJerseyNumberColorCustom"
  );
  const addColorSel = root.querySelector<HTMLSelectElement>(
    "#coAdditionalColorDesign"
  );
  const addColorCust = root.querySelector<HTMLInputElement>(
    "#coAdditionalColorDesignCustom"
  );
  const suggestedSel =
    root.querySelector<HTMLSelectElement>("#coSuggestedChanges");
  const suggestedNote = root.querySelector<HTMLTextAreaElement>(
    "#coSuggestedChangesNote"
  );

  fabricSel?.addEventListener("change", () => {
    draft.fabricBaseColorChoice = fabricSel.value;
    renderCustomOrderView();
  });
  fabricCust?.addEventListener("input", () => {
    draft.fabricBaseColorCustom = fabricCust.value;
    fabricCust.classList.toggle("is-valid", fabricCust.value.trim().length >= 2);
  });

  fontSel?.addEventListener("change", () => {
    draft.fontColorChoice = fontSel.value;
    renderCustomOrderView();
  });
  fontCust?.addEventListener("input", () => {
    draft.fontColorCustom = fontCust.value;
    fontCust.classList.toggle("is-valid", fontCust.value.trim().length >= 2);
  });

  numSel?.addEventListener("change", () => {
    draft.jerseyNumberColorChoice = numSel.value;
    renderCustomOrderView();
  });
  numCust?.addEventListener("input", () => {
    draft.jerseyNumberColorCustom = numCust.value;
    numCust.classList.toggle("is-valid", numCust.value.trim().length >= 2);
  });

  addColorSel?.addEventListener("change", () => {
    draft.additionalColorDesignChoice = addColorSel.value;
    renderCustomOrderView();
  });
  addColorCust?.addEventListener("input", () => {
    draft.additionalColorDesignCustom = addColorCust.value;
    addColorCust.classList.toggle(
      "is-valid",
      addColorCust.value.trim().length >= 2
    );
  });

  suggestedSel?.addEventListener("change", () => {
    draft.suggestedChangesChoice = suggestedSel.value;
    renderCustomOrderView();
  });
  suggestedNote?.addEventListener("input", () => {
    draft.suggestedChangesNote = suggestedNote.value;
  });

  root.querySelectorAll<HTMLButtonElement>("[data-ms-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-ms-toggle");
      const val = btn.getAttribute("data-ms-value") || "";
      if (key === "co-specs") {
        draft.designSpecOptions = toggleMultiValue(
          draft.designSpecOptions,
          val
        );
      }
      renderCustomOrderView();
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-ms-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-ms-remove");
      const val = btn.getAttribute("data-ms-value") || "";
      if (key === "co-specs") {
        draft.designSpecOptions = removeMultiValue(
          draft.designSpecOptions,
          val
        );
      }
      renderCustomOrderView();
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-ms-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-ms-add");
      const input = root.querySelector<HTMLInputElement>(
        `[data-ms-custom-input="${key}"]`
      );
      const raw = input?.value.trim() || "";
      if (!raw) return;
      if (key === "co-specs") {
        draft.designSpecOptions = addCustomMultiValues(
          draft.designSpecOptions,
          raw
        ).next;
      }
      renderCustomOrderView();
    });
  });

  // Size Matrix
  root.querySelectorAll<HTMLInputElement>("[data-sz-qty]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const sz = inp.getAttribute("data-sz-qty") || "";
      draft.sizeBreakdown[sz] = Math.max(0, Math.floor(Number(inp.value) || 0));
      const total = sumDraftSizes();
      const badge = root.querySelector("#coSizeTotalBadge");
      if (badge) badge.textContent = `Total from sizes: ${total}`;
      if (total > 0) {
        draft.quantity = total;
        if (qtyIn) qtyIn.value = String(total);
        updateSubtotalBadge();
      }
    });
  });

  const addSzInput = root.querySelector<HTMLInputElement>("#coAddSizeInput");
  root.querySelector("#coAddSizeBtn")?.addEventListener("click", () => {
    const code = normalizeCustomSizeCode(addSzInput?.value || "");
    if (!code) return;
    if (!draft.sizeKeys.includes(code)) {
      draft.sizeKeys = sortSizeCodes([...draft.sizeKeys, code]);
      draft.sizeBreakdown[code] = 0;
      renderCustomOrderView();
    }
  });

  root.querySelectorAll<HTMLButtonElement>("[data-rm-size]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sz = btn.getAttribute("data-rm-size") || "";
      draft.sizeKeys = draft.sizeKeys.filter((k) => k !== sz);
      delete draft.sizeBreakdown[sz];
      renderCustomOrderView();
    });
  });

  // Live Supabase Storage Attachment Upload (`jm-store-customer-files`)
  const fileIn = root.querySelector<HTMLInputElement>("#coFileInput");
  const openPicker = (): void => {
    if (!isUploadingAttachment) fileIn?.click();
  };
  root.querySelector("#coUploadPlusBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openPicker();
  });
  root.querySelector("#coUploadArea")?.addEventListener("click", openPicker);
  root.querySelector("#coReplaceFileBtn")?.addEventListener("click", openPicker);
  root.querySelector("#coRemoveFileBtn")?.addEventListener("click", () => {
    const prevRef = draft.attachmentStorageRef;
    draft.attachmentStorageRef = null;
    draft.attachmentPreviewUrl = null;
    draft.attachmentName = null;
    draft.attachmentMimeType = null;
    draft.attachmentSizeBytes = null;
    renderCustomOrderView();
    if (prevRef) void removeCustomerFileFromStorageAsync(prevRef);
  });
  root.querySelector("#coAttachThumb")?.addEventListener("click", () => {
    if (draft.attachmentPreviewUrl) {
      openLightbox(
        draft.attachmentPreviewUrl,
        draft.attachmentName || "Reference"
      );
    }
  });

  fileIn?.addEventListener("change", async () => {
    const file = fileIn.files?.[0];
    fileIn.value = "";
    if (!file || !activeAuthUserId) return;

    const prevRef = draft.attachmentStorageRef;
    isUploadingAttachment = true;
    renderCustomOrderView();

    const uploaded = await uploadCustomerAttachmentAsync(file, activeAuthUserId);
    isUploadingAttachment = false;

    if (!uploaded.success || !uploaded.storageRef) {
      renderCustomOrderView();
      showToast(uploaded.error || "Unable to upload file.", "error");
      return;
    }

    if (prevRef) {
      void removeCustomerFileFromStorageAsync(prevRef);
    }

    draft.attachmentStorageRef = uploaded.storageRef;
    draft.attachmentPreviewUrl = uploaded.previewUrl || null;
    draft.attachmentName = uploaded.fileName || file.name;
    draft.attachmentMimeType = uploaded.mimeType || file.type;
    draft.attachmentSizeBytes = uploaded.sizeBytes || file.size;
    renderCustomOrderView();
    showToast(`Uploaded "${draft.attachmentName}" to secure storage.`, "success");
  });

  root.querySelector("#coClearBtn")?.addEventListener("click", () => {
    resetDraft(true);
    renderCustomOrderView();
    showToast("Form cleared.", "info");
  });

  root
    .querySelector<HTMLFormElement>("#cpCustomOrderForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!profile || isSubmittingOrder || isUploadingAttachment) return;

      const cleanSizes: Record<string, number> = {};
      for (const k of draft.sizeKeys) {
        const n = Math.max(0, Math.floor(Number(draft.sizeBreakdown[k]) || 0));
        if (n > 0) cleanSizes[k] = n;
      }

      if (draft.customerName.trim().length < 2) {
        showToast("Please enter your full name.", "error");
        return;
      }
      if (draft.contactInfo.trim().length < 4) {
        showToast("Please enter your contact number.", "error");
        return;
      }
      if (draft.productDescription.trim().length < 3) {
        showToast("Please enter or select a product description.", "error");
        return;
      }
      if (draft.quantity < 1) {
        showToast("Requested quantity must be at least 1.", "error");
        return;
      }

      const resolvePaletteValue = (
        choice: string,
        customText: string,
        fieldLabel: string
      ): { value: string; error?: string } => {
        if (choice === CUSTOM_COLOR_REQUEST_OPTION) {
          const clean = customText.trim();
          if (clean.length < 2) {
            return {
              value: "",
              error: `Please enter your custom preference for ${fieldLabel}.`,
            };
          }
          return { value: `Custom: ${clean}` };
        }
        return { value: choice };
      };

      const fbRes = resolvePaletteValue(
        draft.fabricBaseColorChoice,
        draft.fabricBaseColorCustom,
        "Fabric Base Color"
      );
      if (fbRes.error) {
        showToast(fbRes.error, "error");
        return;
      }
      const fcRes = resolvePaletteValue(
        draft.fontColorChoice,
        draft.fontColorCustom,
        "Font Color"
      );
      if (fcRes.error) {
        showToast(fcRes.error, "error");
        return;
      }
      const jnRes = resolvePaletteValue(
        draft.jerseyNumberColorChoice,
        draft.jerseyNumberColorCustom,
        "Jersey Number Color"
      );
      if (jnRes.error) {
        showToast(jnRes.error, "error");
        return;
      }
      const adRes = resolvePaletteValue(
        draft.additionalColorDesignChoice,
        draft.additionalColorDesignCustom,
        "Additional / Requested Color Design"
      );
      if (adRes.error) {
        showToast(adRes.error, "error");
        return;
      }

      if (
        draft.suggestedChangesChoice === CUSTOM_COLOR_REQUEST_OPTION &&
        draft.suggestedChangesNote.trim().length < 3
      ) {
        showToast(
          "Please describe your custom request under Suggested Changes to Design Specifications.",
          "error"
        );
        return;
      }

      const resolvedSuggestedChanges =
        draft.suggestedChangesChoice === CUSTOM_COLOR_REQUEST_OPTION
          ? "Other / Custom Request"
          : draft.suggestedChangesChoice;
      const resolvedSuggestedNote =
        draft.suggestedChangesChoice === CUSTOM_COLOR_REQUEST_OPTION
          ? draft.suggestedChangesNote.trim()
          : "";

      const combinedColors = Array.from(
        new Set(
          [
            fbRes.value,
            fcRes.value,
            jnRes.value,
            adRes.value !== "None (Solid Base)" ? adRes.value : "",
          ].filter(Boolean)
        )
      );

      isSubmittingOrder = true;
      renderCustomOrderView();

      const res = await submitCustomerOrderRequestAsync({
        customerName: draft.customerName,
        companyName: draft.companyName,
        contactInfo: draft.contactInfo,
        productDescription: draft.productDescription,
        productSku: draft.productSku,
        unitPrice: draft.unitPrice,
        requestedSpecs: draft.requestedSpecs,
        colorOptions: combinedColors,
        designSpecOptions: draft.designSpecOptions,
        fabricBaseColor: fbRes.value,
        fontColor: fcRes.value,
        jerseyNumberColor: jnRes.value,
        additionalColorDesign: adRes.value,
        suggestedDesignChanges: resolvedSuggestedChanges,
        suggestedDesignChangesNote: resolvedSuggestedNote,
        dimensionsOrSizes: draft.dimensionsOrSizes,
        sizeBreakdown: cleanSizes,
        quantity: Math.max(1, draft.quantity),
        unitOfMeasurement: draft.unitOfMeasurement,
        targetDeliveryDate: draft.targetDeliveryDate || null,
        additionalInstructions: draft.additionalInstructions,
        attachmentUrl: draft.attachmentStorageRef,
        attachmentName: draft.attachmentName,
        attachmentMimeType: draft.attachmentMimeType,
        attachmentSizeBytes: draft.attachmentSizeBytes,
      });

      isSubmittingOrder = false;

      if (!res.success || !res.request) {
        renderCustomOrderView();
        showToast(
          res.error || "Please complete all required order fields.",
          "error"
        );
        return;
      }

      lastSubmittedRequest = res.request;
      selectedTotalPaymentOrderRef =
        res.request.linkedOrderCode || res.request.referenceCode;
      justRedirectedOrderRef = selectedTotalPaymentOrderRef;
      resetDraft(false);
      await refreshAllDataAsync();
      navigateToSection("transactions");
      showToast(
        `Custom order ${res.request.referenceCode} submitted (Payment Status: Unpaid). Redirected to Total Payments breakdown.`,
        "success"
      );
    });
}

// ============================================================================
// 4. MY ORDERS VIEW (10-STAGE STATUS TRACKING)
// ============================================================================

function openOrderRequestDetailModal(req: CustomerOrderRequest): void {
  const isCancelled = req.status === "Cancelled";
  const curIdx = ACTIVE_ORDER_STAGES.indexOf(req.status);
  const canCancel =
    req.status === "Submitted" || req.status === "Under Review";
  const sizeEntries = Object.entries(req.sizeBreakdown).filter(
    ([, q]) => q > 0
  );
  const isPdf = Boolean(req.attachmentMimeType?.includes("pdf"));

  const html = `
    <div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.5rem;">
        <strong>Order Progress</strong>
        <span class="cp-status-pill ${getStatusPillClass(req.status)}">${escapeHtml(
          req.status
        )}</span>
      </div>
      ${
        isCancelled
          ? `<div class="cp-placeholder-box" style="color:var(--red-status-text);border-color:var(--red-status-border);">
              This custom order request was cancelled.
            </div>`
          : `<div class="cp-status-pipeline">
              ${ACTIVE_ORDER_STAGES.map((st, idx) => {
                const cls =
                  idx < curIdx
                    ? "cp-status-green"
                    : idx === curIdx
                      ? "cp-status-brand"
                      : "cp-status-slate";
                return `<span class="cp-status-pill ${cls}">${
                  idx < curIdx ? "&#10003; " : `${idx + 1}. `
                }${escapeHtml(st)}</span>`;
              }).join("")}
            </div>`
      }
    </div>

    <div class="cp-detail-grid">
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Order Reference</div>
        <div class="cp-detail-item-val">${escapeHtml(req.referenceCode)}${
    req.linkedOrderCode
      ? ` <span class="cp-code-pill">POS ${escapeHtml(req.linkedOrderCode)}</span>`
      : ""
  }</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Order Value / Quotation</div>
        <div class="cp-detail-item-val">${
          req.quotedAmount !== null
            ? formatPeso(req.quotedAmount)
            : "Pending Quotation"
        }</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Quantity</div>
        <div class="cp-detail-item-val">${req.quantity} ${escapeHtml(
          req.unitOfMeasurement
        )}</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Target Delivery</div>
        <div class="cp-detail-item-val">${escapeHtml(
          req.targetDeliveryDate
            ? formatDateReadable(req.targetDeliveryDate)
            : "Flexible"
        )}</div>
      </div>
      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Product Description</div>
        <div class="cp-detail-item-val">${escapeHtml(
          req.productDescription
        )}</div>
      </div>
      ${
        req.fabricBaseColor ||
        req.fontColor ||
        req.jerseyNumberColor ||
        req.additionalColorDesign
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Color Palette / Colorway</div>
              <div class="cp-detail-grid" style="margin-top:0.35rem;">
                <div><span class="cp-muted-sm">Fabric Base Color:</span> <strong>${escapeHtml(
                  req.fabricBaseColor || "—"
                )}</strong></div>
                <div><span class="cp-muted-sm">Font Color:</span> <strong>${escapeHtml(
                  req.fontColor || "—"
                )}</strong></div>
                <div><span class="cp-muted-sm">Jersey Number Color:</span> <strong>${escapeHtml(
                  req.jerseyNumberColor || "—"
                )}</strong></div>
                <div><span class="cp-muted-sm">Additional Color Design:</span> <strong>${escapeHtml(
                  req.additionalColorDesign || "—"
                )}</strong></div>
              </div>
            </div>`
          : ""
      }
      ${
        req.suggestedDesignChanges
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Suggested Changes to Design Specifications</div>
              <div class="cp-detail-item-val">${escapeHtml(
                req.suggestedDesignChanges
              )}${
              req.suggestedDesignChangesNote
                ? ` — <span class="cp-muted-sm">${escapeHtml(
                    req.suggestedDesignChangesNote
                  )}</span>`
                : ""
            }</div>
            </div>`
          : ""
      }
      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Payment Breakdown (${escapeHtml(
          req.paymentStatus
        )})</div>
        <div style="display:flex;gap:1rem;flex-wrap:wrap;font-size:0.84rem;margin-top:0.25rem;">
          <span>Subtotal: <strong>${formatPeso(req.orderSubtotal)}</strong></span>
          <span>Discount (${req.discountPercentage}%): <strong>-${formatPeso(
            req.discountAmount
          )}</strong></span>
          <span>Total Due: <strong>${formatPeso(req.totalAmountDue)}</strong></span>
          <span>Paid: <strong style="color:var(--green-text);">${formatPeso(
            req.amountPaid
          )}</strong></span>
          <span>Remaining Balance: <strong style="color:${
            req.remainingBalance > 0 ? "var(--brand-red)" : "var(--green-text)"
          };">${formatPeso(req.remainingBalance)}</strong></span>
        </div>
      </div>
      ${
        sizeEntries.length > 0
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Size Breakdown</div>
              <div class="cp-size-pills">${sizeEntries
                .map(
                  ([s, q]) =>
                    `<span class="cp-size-pill">${escapeHtml(s)}: ${q}</span>`
                )
                .join("")}</div>
            </div>`
          : ""
      }
      ${
        req.requestedSpecs
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Specifications</div>
              <div class="cp-detail-item-val">${escapeHtml(
                req.requestedSpecs
              )}</div>
            </div>`
          : ""
      }
      ${
        req.ownerNotes
          ? `<div class="cp-detail-item cp-col-span-2" style="background:var(--brand-red-soft);border-color:var(--brand-red-border);">
              <div class="cp-detail-item-label" style="color:var(--brand-red);">JM Maker Notes</div>
              <div class="cp-detail-item-val">${escapeHtml(req.ownerNotes)}</div>
            </div>`
          : ""
      }
    </div>

    ${
      req.attachmentUrl
        ? `<div class="cp-detail-item">
            <div class="cp-detail-item-label">Reference File Attachment</div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;margin-top:0.35rem;">
              <div style="display:flex;align-items:center;gap:0.65rem;">
                ${
                  isPdf
                    ? `<span class="cp-upload-pdf-badge">PDF</span>`
                    : `<img src="${escapeHtml(
                        req.attachmentUrl
                      )}" alt="Attachment" class="cp-upload-thumb" id="cpOrderAttachImg" />`
                }
                <span style="font-size:0.84rem;font-weight:700;">${escapeHtml(
                  req.attachmentName || "Reference File"
                )}</span>
              </div>
              <a href="${escapeHtml(
                req.attachmentUrl
              )}" target="_blank" rel="noopener noreferrer" download="${escapeHtml(
            req.attachmentName || "reference"
          )}" class="cp-btn cp-btn-outline cp-btn-sm cp-link-as-btn">Open / Download</a>
            </div>
          </div>`
        : ""
    }

    <div>
      <div class="cp-form-section-title" style="margin-bottom:0.5rem;">Status History</div>
      <div class="cp-history-timeline">
        ${[...req.statusHistory]
          .reverse()
          .map(
            (h) => `
          <div class="cp-history-item">
            <div>
              <strong>${escapeHtml(h.status)}</strong>
              <div class="cp-muted-sm">${escapeHtml(h.note)}</div>
            </div>
            <span class="cp-muted-sm">${escapeHtml(h.timestamp)}</span>
          </div>`
          )
          .join("")}
      </div>
    </div>

    <div class="cp-form-footer">
      ${
        canCancel
          ? `<button type="button" class="cp-btn cp-btn-danger-outline" id="cpOrderCancelBtn">Cancel Order</button>`
          : ""
      }
      <button type="button" class="cp-btn cp-btn-primary" id="cpOrderViewPaymentsBtn">View Total Payments</button>
      <button type="button" class="cp-btn cp-btn-dark" id="cpOrderCloseBtn">Close</button>
    </div>
  `;

  const body = openDetailModal(
    `Order ${req.referenceCode}`,
    `Submitted ${formatDateReadable(req.createdAt)} • Status: ${req.status}`,
    html
  );
  body
    ?.querySelector("#cpOrderCloseBtn")
    ?.addEventListener("click", closeDetailModal);
  body
    ?.querySelector("#cpOrderViewPaymentsBtn")
    ?.addEventListener("click", () => {
      selectedTotalPaymentOrderRef = req.linkedOrderCode || req.referenceCode;
      closeDetailModal();
      navigateToSection("transactions");
    });
  body?.querySelector("#cpOrderAttachImg")?.addEventListener("click", () => {
    if (req.attachmentUrl) {
      openLightbox(req.attachmentUrl, req.attachmentName || req.referenceCode);
    }
  });
  body?.querySelector("#cpOrderCancelBtn")?.addEventListener("click", () => {
    if (!profile) return;
    if (!window.confirm(`Cancel order ${req.referenceCode}?`)) return;
    void (async () => {
      const res = await cancelCustomerOrderRequestAsync(
        req.id,
        activeAuthUserId,
        profile?.id,
        req.referenceCode
      );
      if (!res.success) {
        showToast(res.error || "Unable to cancel order.", "error");
        return;
      }
      showToast(`Order ${req.referenceCode} cancelled.`, "info");
      closeDetailModal();
      await refreshAllDataAsync();
    })();
  });
}

function renderOrdersView(): void {
  const root = document.getElementById("cpViewOrders");
  if (!root) return;

  const q = ordersSearch.trim().toLowerCase();
  const filteredReqs = orderRequests.filter((r) => {
    if (ordersStatusFilter !== "ALL" && r.status !== ordersStatusFilter) {
      return false;
    }
    if (!q) return true;
    return [
      r.referenceCode,
      r.linkedOrderCode || "",
      r.productDescription,
      r.status,
      r.requestedSpecs,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  const standalonePos = linkedPosOrders.filter(
    (o) =>
      !orderRequests.some(
        (r) => r.linkedOrderCode === o.id || r.linkedOrderId === o.id
      )
  );

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">My Orders</h2>
            <p class="cp-panel-subtitle">Order history and 10-stage status tracking</p>
          </div>
        </div>
        <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" id="cpOrdersNewBtn">
          + New Custom Order
        </button>
      </div>

      <div class="cp-toolbar">
        <div class="cp-toolbar-row">
          ${renderSearchBoxHtml({
            id: "cpOrdersSearch",
            value: ordersSearch,
            placeholder: "Search by order reference, product description, or status...",
          })}
        </div>
        <div class="cp-filter-pills">
          <button type="button" class="cp-filter-pill ${
            ordersStatusFilter === "ALL" ? "is-active" : ""
          }" data-ord-status="ALL">All (${orderRequests.length})</button>
          ${CUSTOMER_ORDER_STATUSES.map((st) => {
            const cnt = orderRequests.filter((r) => r.status === st).length;
            return `<button type="button" class="cp-filter-pill ${
              ordersStatusFilter === st ? "is-active" : ""
            }" data-ord-status="${escapeHtml(st)}">${escapeHtml(st)}${
              cnt > 0 ? ` (${cnt})` : ""
            }</button>`;
          }).join("")}
        </div>
      </div>

      ${
        filteredReqs.length === 0 && standalonePos.length === 0
          ? `<div class="cp-empty-state">
              <strong>No orders found</strong>
              <p class="cp-muted-sm">Submit a custom order request to start tracking your order status here.</p>
              <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" id="cpOrdersEmptyNewBtn">
                + Submit Custom Order
              </button>
            </div>`
          : `<div class="cp-table-wrap">
              <table class="cp-table">
                <thead>
                  <tr>
                    <th>Order Reference #</th>
                    <th>Order Date</th>
                    <th>Product Description</th>
                    <th>Quantity</th>
                    <th>Order Value</th>
                    <th>Current Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${filteredReqs
                    .map(
                      (r) => `
                    <tr>
                      <td>
                        <strong style="font-family:Consolas,monospace;color:var(--brand-red);">${escapeHtml(
                          r.referenceCode
                        )}</strong>
                        ${
                          r.linkedOrderCode
                            ? `<div class="cp-muted-sm">POS ${escapeHtml(
                                r.linkedOrderCode
                              )}</div>`
                            : ""
                        }
                      </td>
                      <td>${escapeHtml(formatDateReadable(r.createdAt))}</td>
                      <td><strong>${escapeHtml(r.productDescription)}</strong></td>
                      <td>${r.quantity} ${escapeHtml(r.unitOfMeasurement)}</td>
                      <td>${
                        r.quotedAmount !== null
                          ? `<strong>${formatPeso(r.quotedAmount)}</strong>`
                          : `<span class="cp-muted-sm">Pending Quote</span>`
                      }</td>
                      <td><span class="cp-status-pill ${getStatusPillClass(
                        r.status
                      )}">${escapeHtml(r.status)}</span></td>
                      <td>
                        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-track-req="${escapeHtml(
                          r.id
                        )}">View &amp; Track</button>
                      </td>
                    </tr>`
                    )
                    .join("")}
                  ${standalonePos
                    .map(
                      (o) => `
                    <tr>
                      <td><strong>${escapeHtml(o.id)}</strong></td>
                      <td>${escapeHtml(formatDateReadable(o.createdAt))}</td>
                      <td><strong>${escapeHtml(o.sublimationType)}</strong></td>
                      <td>${o.totalQty} pcs</td>
                      <td><strong>${formatPeso(o.totalAmount)}</strong></td>
                      <td><span class="cp-status-pill ${getStatusPillClass(
                        o.stage === "Released" ? "Completed" : "In Production"
                      )}">${escapeHtml(o.stage)}</span></td>
                      <td><span class="cp-muted-sm">Store POS Order</span></td>
                    </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </section>
  `;

  root.querySelector("#cpOrdersNewBtn")?.addEventListener("click", () => {
    navigateToSection("custom-order");
  });
  root.querySelector("#cpOrdersEmptyNewBtn")?.addEventListener("click", () => {
    navigateToSection("custom-order");
  });

  const searchIn = root.querySelector<HTMLInputElement>("#cpOrdersSearch");
  searchIn?.addEventListener("input", () => {
    ordersSearch = searchIn.value;
    renderOrdersView();
    const refocused = document.getElementById(
      "cpOrdersSearch"
    ) as HTMLInputElement | null;
    if (refocused) {
      refocused.focus();
      refocused.setSelectionRange(refocused.value.length, refocused.value.length);
    }
  });

  root
    .querySelectorAll<HTMLButtonElement>("[data-ord-status]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        ordersStatusFilter = (btn.getAttribute("data-ord-status") ||
          "ALL") as typeof ordersStatusFilter;
        renderOrdersView();
      });
    });

  root
    .querySelectorAll<HTMLButtonElement>("[data-track-req]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-track-req");
        const req = orderRequests.find((r) => r.id === id);
        if (req) openOrderRequestDetailModal(req);
      });
    });
}

// ============================================================================
// 5. TRANSACTION MONITORING VIEW (Live Supabase — Zero Fabricated Data)
// ============================================================================

function renderTransactionsView(): void {
  const root = document.getElementById("cpViewTransactions");
  if (!root) return;

  if (
    payments.length > 0 &&
    (!selectedTotalPaymentOrderRef ||
      !payments.some((p) => p.orderNumber === selectedTotalPaymentOrderRef))
  ) {
    selectedTotalPaymentOrderRef = payments[0].orderNumber;
  }
  const activePay =
    payments.find((p) => p.orderNumber === selectedTotalPaymentOrderRef) ||
    payments[0] ||
    null;

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderPesoPaymentIcon("green", "md")}
          <div>
            <h2 class="cp-panel-title">Transaction Monitoring &amp; Total Payments</h2>
            <p class="cp-panel-subtitle">
              Order payment breakdowns, discount calculations, verified payment history, and delivery tracking
            </p>
          </div>
        </div>
        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpTxNewOrderBtn">
          + New Custom Order
        </button>
      </div>

      ${
        justRedirectedOrderRef
          ? `<div class="cp-confirm-banner" style="margin-bottom:1rem;">
              <div>
                <div style="font-weight:700;color:var(--green-text);margin-bottom:0.2rem;">
                  &#10003; Custom Order Saved — Review Your Total Payments Breakdown
                </div>
                <div style="font-size:0.84rem;">
                  Order Reference: <span class="cp-confirm-ref">${escapeHtml(
                    justRedirectedOrderRef
                  )}</span> &bull;
                  Orders are saved as <strong>Unpaid</strong> until an initial or full payment is recorded and verified by JM Maker.
                </div>
              </div>
              <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpDismissRedirectBannerBtn">
                Dismiss
              </button>
            </div>`
          : ""
      }

      <div class="cp-subpanel-stack">
        <!-- TOTAL PAYMENTS BREAKDOWN SECTION (Section 6 Requirement) -->
        <div class="cp-total-payments-card" id="cpTotalPaymentsSection">
          <div class="cp-total-payments-head">
            <div>
              <h3 class="cp-subpanel-title">Total Payments — Order Payment Breakdown</h3>
              <span class="cp-muted-sm">Exact subtotal, authorized discount, initial downpayment, and remaining balance</span>
            </div>
            ${
              payments.length > 0
                ? `<div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
                    <label for="cpTotalPaymentOrderSelect" class="cp-muted-sm" style="font-weight:700;">Select Order:</label>
                    <select id="cpTotalPaymentOrderSelect" class="cp-select" style="min-width:240px;">
                      ${payments
                        .map(
                          (p) =>
                            `<option value="${escapeHtml(p.orderNumber)}" ${
                              activePay?.orderNumber === p.orderNumber
                                ? "selected"
                                : ""
                            }>${escapeHtml(p.orderNumber)} — ${escapeHtml(
                              p.productDescription
                            )}</option>`
                        )
                        .join("")}
                    </select>
                  </div>`
                : ""
            }
          </div>

          ${
            !activePay
              ? `<div class="cp-placeholder-box">
                  No submitted custom orders yet. Submit a Custom Order Form to view your complete Total Payments breakdown here.
                </div>`
              : `<div class="cp-breakdown-grid">
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Original Order Subtotal</span>
                    <span class="cp-breakdown-value">${formatPeso(
                      activePay.originalSubtotal
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Discount Percentage</span>
                    <span class="cp-breakdown-value">${
                      activePay.discountPercentage
                    }%${
                  activePay.discountPercentage > 0 &&
                  activePay.discountAuthorizedByName
                    ? ` <span class="cp-muted-sm">(by ${escapeHtml(
                        activePay.discountAuthorizedByName
                      )})</span>`
                    : ""
                }</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Discount Amount</span>
                    <span class="cp-breakdown-value" style="color:var(--green-text);">- ${formatPeso(
                      activePay.discountAmount
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Initial Payment / Downpayment</span>
                    <span class="cp-breakdown-value">${formatPeso(
                      activePay.initialPayment
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row is-highlight">
                    <span class="cp-breakdown-label">Total Amount Due</span>
                    <span class="cp-breakdown-value" style="color:var(--brand-red);font-size:0.98rem;">${formatPeso(
                      activePay.totalAmountDue
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row is-highlight">
                    <span class="cp-breakdown-label">Remaining Balance</span>
                    <span class="cp-breakdown-value" style="color:${
                      activePay.outstandingBalance > 0
                        ? "var(--brand-red)"
                        : "var(--green-text)"
                    };font-size:0.98rem;">${formatPeso(
                  activePay.outstandingBalance
                )}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Total Confirmed Payments</span>
                    <span class="cp-breakdown-value" style="color:var(--green-text);">${formatPeso(
                      activePay.amountPaid
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Payment Status</span>
                    <span class="cp-breakdown-value">
                      <span class="cp-status-pill ${getStatusPillClass(
                        activePay.paymentStatus
                      )}">${escapeHtml(activePay.paymentStatus)}</span>
                    </span>
                  </div>
                </div>`
          }
        </div>

        <!-- A. Payment Monitoring (All Orders & Invoices) -->
        <div class="cp-subpanel">
          <div class="cp-subpanel-head">
            <h3 class="cp-subpanel-title">Order Payment &amp; Discount Monitoring</h3>
            <span class="cp-muted-sm">${payments.length} order${
    payments.length === 1 ? "" : "s"
  }</span>
          </div>
          <div class="cp-table-wrap">
            <table class="cp-table">
              <thead>
                <tr>
                  <th>Invoice / Order #</th>
                  <th>Date</th>
                  <th>Original Subtotal</th>
                  <th>Discount</th>
                  <th>Total Due</th>
                  <th>Paid (Init / Total)</th>
                  <th>Remaining Balance</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                ${
                  payments.length === 0
                    ? `<tr><td colspan="8" class="cp-table-empty-cell">No order payment records yet. Submit a custom order request to track its billing status here.</td></tr>`
                    : payments
                        .map(
                          (p) => `
                        <tr>
                          <td><strong>${escapeHtml(
                            p.orderNumber
                          )}</strong><div class="cp-muted-sm">${escapeHtml(
                            p.invoiceNumber
                          )} &bull; ${escapeHtml(p.productDescription)}</div></td>
                          <td>${escapeHtml(formatDateReadable(p.invoiceDate))}</td>
                          <td>${formatPeso(p.originalSubtotal)}</td>
                          <td>${
                            p.discountPercentage > 0 || p.discountAmount > 0
                              ? `<span style="color:var(--green-text);font-weight:700;">${
                                  p.discountPercentage
                                }% (-${formatPeso(p.discountAmount)})</span>`
                              : `<span class="cp-muted-sm">0% (₱0.00)</span>`
                          }</td>
                          <td style="font-weight:700;">${formatPeso(
                            p.totalAmountDue
                          )}</td>
                          <td style="color:var(--green-text);font-weight:700;">${formatPeso(
                            p.amountPaid
                          )}${
                            p.initialPayment > 0
                              ? `<div class="cp-muted-sm">Init: ${formatPeso(
                                  p.initialPayment
                                )}</div>`
                              : ""
                          }</td>
                          <td style="color:${
                            p.outstandingBalance > 0
                              ? "var(--brand-red)"
                              : "var(--green-text)"
                          };font-weight:700;">${formatPeso(
                            p.outstandingBalance
                          )}</td>
                          <td><span class="cp-status-pill ${getStatusPillClass(
                            p.paymentStatus
                          )}">${escapeHtml(p.paymentStatus)}</span></td>
                        </tr>`
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </div>

        <!-- B. Payment & Transaction History -->
        <div class="cp-subpanel">
          <div class="cp-subpanel-head">
            <h3 class="cp-subpanel-title">Payment &amp; Transaction History</h3>
            <span class="cp-muted-sm">${transactions.length} recorded</span>
          </div>
          <div class="cp-table-wrap">
            <table class="cp-table">
              <thead>
                <tr>
                  <th>Transaction Reference</th>
                  <th>Order Number</th>
                  <th>Date</th>
                  <th>Payment Type &amp; Method</th>
                  <th>Product Description</th>
                  <th>Amount Paid</th>
                </tr>
              </thead>
              <tbody>
                ${
                  transactions.length === 0
                    ? `<tr><td colspan="6" class="cp-table-empty-cell">No recorded payment transactions for your account yet. Verified initial and subsequent payments recorded by JM Maker will appear here automatically.</td></tr>`
                    : transactions
                        .map(
                          (t) => `
                        <tr>
                          <td><strong>${escapeHtml(t.transactionRef)}</strong></td>
                          <td>${escapeHtml(t.orderNumber)}</td>
                          <td>${escapeHtml(formatDateReadable(t.transactionDate))}</td>
                          <td><strong>${escapeHtml(
                            t.paymentType
                          )}</strong><div class="cp-muted-sm">${escapeHtml(
                            t.paymentMethod
                          )}</div></td>
                          <td>${escapeHtml(t.productDescription)} (${t.quantity})</td>
                          <td style="font-weight:700;color:var(--green-text);">${formatPeso(
                            t.transactionValue
                          )}</td>
                        </tr>`
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </div>

        <!-- C. Delivery Monitoring -->
        <div class="cp-subpanel">
          <div class="cp-subpanel-head">
            <h3 class="cp-subpanel-title">Delivery Monitoring</h3>
            <span class="cp-muted-sm">${deliveries.length} tracked</span>
          </div>
          <div class="cp-table-wrap">
            <table class="cp-table">
              <thead>
                <tr>
                  <th>Delivery Reference</th>
                  <th>Order / Item</th>
                  <th>Dispatch Date</th>
                  <th>Expected Delivery Date</th>
                  <th>Actual Delivery Date</th>
                  <th>Delivery Status</th>
                </tr>
              </thead>
              <tbody>
                ${
                  deliveries.length === 0
                    ? `<tr><td colspan="6" class="cp-table-empty-cell">No active delivery schedules yet. Dispatch and delivery milestones will appear once your order enters production or fulfillment.</td></tr>`
                    : deliveries
                        .map(
                          (d) => `
                        <tr>
                          <td><strong>${escapeHtml(d.deliveryRef)}</strong></td>
                          <td><strong>${escapeHtml(d.orderNumber)}</strong><div class="cp-muted-sm">${escapeHtml(
                            d.productDescription
                          )}</div></td>
                          <td>${escapeHtml(d.dispatchDate)}</td>
                          <td>${escapeHtml(d.expectedDeliveryDate)}</td>
                          <td>${escapeHtml(d.actualDeliveryDate)}</td>
                          <td><span class="cp-status-pill ${getStatusPillClass(
                            d.deliveryStatus
                          )}">${escapeHtml(d.deliveryStatus)}</span></td>
                        </tr>`
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  `;

  root.querySelector("#cpTxNewOrderBtn")?.addEventListener("click", () => {
    navigateToSection("custom-order");
  });
  root
    .querySelector("#cpDismissRedirectBannerBtn")
    ?.addEventListener("click", () => {
      justRedirectedOrderRef = "";
      renderTransactionsView();
    });
  const ordSel = root.querySelector<HTMLSelectElement>(
    "#cpTotalPaymentOrderSelect"
  );
  ordSel?.addEventListener("change", () => {
    selectedTotalPaymentOrderRef = ordSel.value;
    renderTransactionsView();
  });
}

// ============================================================================
// 6. DOCUMENTS VIEW (Quotations, Sales Orders, Invoices, Delivery Receipts, Files)
// ============================================================================

function openDocumentPreviewModal(doc: CustomerDocumentRecord): void {
  const html = `
    <div style="border:1.5px solid var(--border-color);border-radius:10px;padding:1.25rem;background:var(--bg-card);" id="cpPrintableDocCard">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;padding-bottom:0.85rem;border-bottom:2px solid var(--brand-red);margin-bottom:1rem;">
        <div>
          <div style="font-family:var(--font-display);font-size:1.65rem;font-weight:700;line-height:1;">JM MAKER SPORTSWEAR</div>
          <div class="cp-muted-sm">Authorized Customer ${escapeHtml(doc.docType)}</div>
        </div>
        <div style="text-align:right;">
          <div style="font-family:Consolas,monospace;font-weight:800;color:var(--brand-red);">${escapeHtml(
            doc.docNumber
          )}</div>
          <div class="cp-muted-sm">Issued: ${escapeHtml(
            formatDateReadable(doc.dateIssued)
          )}</div>
        </div>
      </div>

      <h4 style="margin-bottom:0.65rem;">${escapeHtml(doc.title)}</h4>
      <div style="display:flex;flex-direction:column;gap:0.38rem;font-size:0.86rem;margin-bottom:0.9rem;">
        ${doc.summaryLines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}
      </div>

      ${
        doc.attachmentDataUrl && !doc.attachmentMimeType?.includes("pdf")
          ? `<img src="${escapeHtml(doc.attachmentDataUrl)}" alt="${escapeHtml(
              doc.title
            )}" style="max-width:100%;max-height:300px;border-radius:8px;border:1px solid var(--border-color);" />`
          : ""
      }
    </div>

    <div class="cp-form-footer">
      ${
        doc.attachmentDataUrl
          ? `<a href="${escapeHtml(
              doc.attachmentDataUrl
            )}" target="_blank" rel="noopener noreferrer" download="${escapeHtml(
              doc.attachmentFileName || doc.docNumber
            )}" class="cp-btn cp-btn-outline cp-link-as-btn">Open / Download File</a>`
          : ""
      }
      <button type="button" class="cp-btn cp-btn-primary" id="cpDocPrintBtn">Print Document</button>
      <button type="button" class="cp-btn cp-btn-dark" id="cpDocCloseBtn">Close</button>
    </div>
  `;

  const body = openDetailModal(
    doc.docNumber,
    `${doc.docType} • ${doc.relatedOrderRef}`,
    html
  );
  body
    ?.querySelector("#cpDocCloseBtn")
    ?.addEventListener("click", closeDetailModal);
  body?.querySelector("#cpDocPrintBtn")?.addEventListener("click", () => {
    window.print();
  });
}

function renderDocumentsView(): void {
  const root = document.getElementById("cpViewDocuments");
  if (!root) return;

  const docTypes: CustomerDocumentType[] = [
    "Quotation",
    "Sales Order",
    "Invoice",
    "Delivery Receipt",
    "Product Document",
  ];
  const filtered =
    docsCategoryFilter === "ALL"
      ? documents
      : documents.filter((d) => d.docType === docsCategoryFilter);

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderStaffProfileIcon("slate", "md")}
          <div>
            <h2 class="cp-panel-title">Transaction Documents</h2>
            <p class="cp-panel-subtitle">
              Authorized quotations, sales orders, invoices, delivery receipts, and attached product documents
            </p>
          </div>
        </div>
      </div>

      <div class="cp-filter-pills" style="margin-bottom:1rem;">
        <button type="button" class="cp-filter-pill ${
          docsCategoryFilter === "ALL" ? "is-active" : ""
        }" data-doc-type="ALL">All (${documents.length})</button>
        ${docTypes
          .map((t) => {
            const cnt = documents.filter((d) => d.docType === t).length;
            return `<button type="button" class="cp-filter-pill ${
              docsCategoryFilter === t ? "is-active" : ""
            }" data-doc-type="${escapeHtml(t)}">${escapeHtml(t)}s (${cnt})</button>`;
          })
          .join("")}
      </div>

      <div class="cp-table-wrap">
        <table class="cp-table">
          <thead>
            <tr>
              <th>Document #</th>
              <th>Type</th>
              <th>Title / Reference</th>
              <th>Date Issued</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              filtered.length === 0
                ? `<tr><td colspan="6" class="cp-table-empty-cell">No authorized documents in this category yet. Submit a custom order request or wait for JM Maker quotations/invoices.</td></tr>`
                : filtered
                    .map(
                      (d) => `
                    <tr>
                      <td><strong style="font-family:Consolas,monospace;color:var(--brand-red);">${escapeHtml(
                        d.docNumber
                      )}</strong></td>
                      <td><span class="cp-doc-type-badge">${escapeHtml(
                        d.docType
                      )}</span></td>
                      <td><strong>${escapeHtml(d.title)}</strong><div class="cp-muted-sm">Order: ${escapeHtml(
                        d.relatedOrderRef
                      )}</div></td>
                      <td>${escapeHtml(formatDateReadable(d.dateIssued))}</td>
                      <td><span class="cp-status-pill ${getStatusPillClass(
                        d.statusLabel
                      )}">${escapeHtml(d.statusLabel)}</span></td>
                      <td>
                        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-open-doc="${escapeHtml(
                          d.id
                        )}">View / Print</button>
                      </td>
                    </tr>`
                    )
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.querySelectorAll<HTMLButtonElement>("[data-doc-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      docsCategoryFilter = (btn.getAttribute("data-doc-type") ||
        "ALL") as typeof docsCategoryFilter;
      renderDocumentsView();
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-open-doc]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-open-doc");
      const doc = documents.find((d) => d.id === id);
      if (doc) openDocumentPreviewModal(doc);
    });
  });
}

// ============================================================================
// 7. MY ACCOUNT VIEW (Live Supabase Profile + Avatar + Change Password)
// ============================================================================

function renderAccountView(): void {
  const root = document.getElementById("cpViewAccount");
  if (!root || !profile) return;

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderStaffProfileIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">My Account</h2>
            <p class="cp-panel-subtitle">View and update your customer profile details and password</p>
          </div>
        </div>
        <button type="button" class="cp-btn cp-btn-danger-outline cp-btn-sm" id="cpAccSignOutBtn">
          Sign Out
        </button>
      </div>

      <div class="cp-profile-avatar-row" style="margin-bottom:1.1rem;">
        <div class="cp-profile-modal-circle">
          ${
            profile.avatarUrl
              ? `<img src="${escapeHtml(profile.avatarUrl)}" alt="Customer avatar" />`
              : escapeHtml(getInitials(profile.fullName))
          }
        </div>
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
            <span style="font-weight:700;">${escapeHtml(profile.fullName)}</span>
            <span class="cp-status-pill ${
              profile.isVerified ? "cp-status-green" : "cp-status-amber"
            }">${
              profile.isVerified
                ? "Verified Account (One-Time Verification Completed)"
                : "Verification Pending"
            }</span>
          </div>
          <div class="cp-muted-sm">${escapeHtml(profile.customerCode)} &bull; ${escapeHtml(
    profile.email || profile.phoneNumber
  )}</div>
        </div>
        <input type="file" id="cpAccAvatarInput" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" hidden />
        <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" id="cpAccUploadAvatarBtn">
          + Upload Photo
        </button>
      </div>

      <form id="cpAccProfileForm" novalidate class="cp-form-stack">
        <div class="cp-form-section-title">Personal &amp; Contact Information</div>
        <div class="cp-form-grid">
          <div class="cp-field">
            <label for="accFullName">Full Name <span class="cp-req">*</span></label>
            <input type="text" id="accFullName" class="cp-input ${
              profile.fullName.trim().length >= 2 ? "is-valid" : ""
            }" value="${escapeHtml(profile.fullName)}" placeholder="Enter your full name" />
            <span class="cp-field-error" id="accFullNameErr"></span>
          </div>
          <div class="cp-field">
            <label for="accAge">Age <span class="cp-req">*</span></label>
            <input type="number" id="accAge" min="13" max="120" class="cp-input ${
              profile.age ? "is-valid" : ""
            }" value="${profile.age ?? ""}" placeholder="Enter text" />
            <span class="cp-field-error" id="accAgeErr"></span>
          </div>
          <div class="cp-field cp-col-span-2">
            <label for="accAddress">Complete Address <span class="cp-req">*</span></label>
            <input type="text" id="accAddress" class="cp-input ${
              profile.completeAddress.length >= 5 ? "is-valid" : ""
            }" value="${escapeHtml(
              profile.completeAddress
            )}" placeholder="House No., Street, Barangay, City, Province" />
            <span class="cp-field-error" id="accAddressErr"></span>
          </div>
          <div class="cp-field">
            <label for="accPhone">Phone Number <span class="cp-req">*</span></label>
            <input type="tel" id="accPhone" maxlength="13" class="cp-input ${
              profile.phoneNumber.length >= 7 ? "is-valid" : ""
            }" value="${escapeHtml(profile.phoneNumber)}" placeholder="Enter text" />
            <span class="cp-field-error" id="accPhoneErr"></span>
          </div>
          <div class="cp-field">
            <label for="accCompany">Company / Team Name (Optional)</label>
            <input type="text" id="accCompany" class="cp-input" value="${escapeHtml(
              profile.companyName
            )}" placeholder="Optional organization" />
          </div>
        </div>

        <div class="cp-form-footer">
          <button type="submit" class="cp-btn cp-btn-primary" id="cpSaveProfileBtn">
            Save Profile Changes
          </button>
        </div>
      </form>

      <form id="cpAccPasswordForm" novalidate class="cp-form-stack" style="margin-top:1.4rem;padding-top:1.25rem;border-top:1px solid var(--border-color);">
        <div class="cp-form-section-title">Account Password</div>
        <div class="cp-form-grid">
          <div class="cp-field">
            <label for="accNewPwd">New Password</label>
            <input type="password" id="accNewPwd" class="cp-input" placeholder="Minimum 8 characters" autocomplete="new-password" />
          </div>
          <div class="cp-field">
            <label for="accConfirmPwd">Confirm New Password</label>
            <input type="password" id="accConfirmPwd" class="cp-input" placeholder="Re-enter new password" autocomplete="new-password" />
          </div>
        </div>
        <div class="cp-form-footer">
          <button type="submit" class="cp-btn cp-btn-outline" id="cpUpdatePwdBtn">
            Update Password
          </button>
        </div>
      </form>
    </section>
  `;

  const avInput = root.querySelector<HTMLInputElement>("#cpAccAvatarInput");
  const uploadBtn = root.querySelector<HTMLButtonElement>("#cpAccUploadAvatarBtn");
  uploadBtn?.addEventListener("click", () => {
    avInput?.click();
  });
  avInput?.addEventListener("change", async () => {
    const file = avInput.files?.[0];
    avInput.value = "";
    if (!file || !profile || !activeAuthUserId) return;

    if (uploadBtn) {
      uploadBtn.disabled = true;
      uploadBtn.textContent = "Uploading...";
    }
    const uploaded = await uploadCustomerAvatarAsync(file, activeAuthUserId);
    if (!uploaded.success || !uploaded.storageRef) {
      if (uploadBtn) {
        uploadBtn.disabled = false;
        uploadBtn.textContent = "+ Upload Photo";
      }
      showToast(uploaded.error || "Unable to upload photo.", "error");
      return;
    }

    const dbRes = await updateCustomerAvatarInDatabaseAsync(
      activeAuthUserId,
      profile.id,
      uploaded.storageRef
    );
    if (uploadBtn) {
      uploadBtn.disabled = false;
      uploadBtn.textContent = "+ Upload Photo";
    }
    if (!dbRes.success) {
      showToast(dbRes.error || "Unable to save profile photo.", "error");
      return;
    }

    await refreshAllDataAsync();
    showToast("Profile photo updated!", "success");
  });

  root.querySelector("#cpAccSignOutBtn")?.addEventListener("click", () => {
    void handleSignOut();
  });

  root
    .querySelector<HTMLFormElement>("#cpAccProfileForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!profile || !activeAuthUserId) return;

      const saveBtn = root.querySelector<HTMLButtonElement>("#cpSaveProfileBtn");
      const fullName =
        root.querySelector<HTMLInputElement>("#accFullName")?.value || "";
      const age = root.querySelector<HTMLInputElement>("#accAge")?.value || "";
      const completeAddress =
        root.querySelector<HTMLInputElement>("#accAddress")?.value || "";
      const phoneNumber =
        root.querySelector<HTMLInputElement>("#accPhone")?.value || "";
      const companyName =
        root.querySelector<HTMLInputElement>("#accCompany")?.value || "";

      ["accFullNameErr", "accAgeErr", "accAddressErr", "accPhoneErr"].forEach(
        (id) => {
          const el = root.querySelector(`#${id}`);
          if (el) el.textContent = "";
        }
      );

      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = "Saving...";
      }

      const res = await updateCustomerProfileAsync(activeAuthUserId, {
        fullName,
        age,
        completeAddress,
        phoneNumber,
        companyName,
      });

      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save Profile Changes";
      }

      if (!res.success || !res.profile) {
        if (res.errors?.fullName) {
          const el = root.querySelector("#accFullNameErr");
          if (el) el.textContent = res.errors.fullName;
        }
        if (res.errors?.age) {
          const el = root.querySelector("#accAgeErr");
          if (el) el.textContent = res.errors.age;
        }
        if (res.errors?.completeAddress) {
          const el = root.querySelector("#accAddressErr");
          if (el) el.textContent = res.errors.completeAddress;
        }
        if (res.errors?.phoneNumber) {
          const el = root.querySelector("#accPhoneErr");
          if (el) el.textContent = res.errors.phoneNumber;
        }
        showToast(res.error || "Please check your profile inputs.", "error");
        return;
      }

      profile = res.profile;
      const sess = getOwnerSession();
      if (sess) {
        saveOwnerSession({
          ...sess,
          ownerName: profile.fullName,
          mobileNumber: profile.phoneNumber,
          age: profile.age,
          address: profile.completeAddress,
          companyName: profile.companyName,
          avatarUrl: profile.avatarUrl,
        });
      }
      syncDraftDefaults(true);
      await refreshAllDataAsync();
      showToast("Customer profile updated in Supabase!", "success");
    });

  root
    .querySelector<HTMLFormElement>("#cpAccPasswordForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const newPwdIn = root.querySelector<HTMLInputElement>("#accNewPwd");
      const confirmIn = root.querySelector<HTMLInputElement>("#accConfirmPwd");
      const btn = root.querySelector<HTMLButtonElement>("#cpUpdatePwdBtn");
      if (!newPwdIn || !confirmIn) return;

      if (btn) {
        btn.disabled = true;
        btn.textContent = "Updating...";
      }
      const res = await updateCustomerPasswordAsync(
        newPwdIn.value,
        confirmIn.value
      );
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Update Password";
      }
      if (!res.success) {
        showToast(res.error || "Unable to update password.", "error");
        return;
      }
      newPwdIn.value = "";
      confirmIn.value = "";
      showToast("Your account password has been updated!", "success");
    });
}

// ============================================================================
// SIGN OUT & SHELL BOOTSTRAP
// ============================================================================

async function handleSignOut(): Promise<void> {
  if (!window.confirm("Sign out of your Customer Account?")) return;
  isSigningOut = true;
  unsubscribeRealtime?.();
  await signOutOwnerAsync();
  window.location.replace("./index.html");
}

function initShell(): void {
  document.getElementById("cpBrandHomeBtn")?.addEventListener("click", () => {
    navigateToSection("dashboard");
  });

  document
    .querySelectorAll<HTMLButtonElement>("[data-cp-section]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = btn.getAttribute("data-cp-section") as PortalTabId | null;
        if (sec) navigateToSection(sec);
      });
    });

  const notifWrap = document.getElementById("cpNotifWrap");
  const notifBtn = document.getElementById("cpNotifBtn");
  const notifMenu = document.getElementById("cpNotifDropdown");
  const profWrap = document.getElementById("cpProfileWrap");
  const profBtn = document.getElementById("cpProfileBtn");
  const profMenu = document.getElementById("cpProfileDropdown");

  const closeMenus = (): void => {
    if (notifMenu) notifMenu.hidden = true;
    if (profMenu) profMenu.hidden = true;
    notifBtn?.setAttribute("aria-expanded", "false");
    profBtn?.setAttribute("aria-expanded", "false");
  };

  notifBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = Boolean(notifMenu?.hidden);
    closeMenus();
    if (notifMenu) notifMenu.hidden = !opening;
    notifBtn.setAttribute("aria-expanded", String(opening));
  });

  profBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = Boolean(profMenu?.hidden);
    closeMenus();
    if (profMenu) profMenu.hidden = !opening;
    profBtn.setAttribute("aria-expanded", String(opening));
  });

  document.getElementById("cpMarkAllReadBtn")?.addEventListener("click", () => {
    void (async () => {
      await markCustomerNotificationsReadAsync();
      await refreshAllDataAsync();
      showToast("All notifications marked as read.", "success");
    })();
  });

  document.getElementById("cpGoAccountBtn")?.addEventListener("click", () => {
    closeMenus();
    navigateToSection("account");
  });

  document
    .getElementById("cpToggleThemeBtn")
    ?.addEventListener("click", () => {
      const cur =
        document.documentElement.getAttribute("data-theme") === "dark"
          ? "dark"
          : "light";
      applyTheme(cur === "dark" ? "light" : "dark", true);
      closeMenus();
    });

  document.getElementById("cpSignOutBtn")?.addEventListener("click", () => {
    closeMenus();
    void handleSignOut();
  });

  document.addEventListener("click", (e) => {
    const target = e.target as Node | null;
    if (
      notifWrap &&
      profWrap &&
      target &&
      !notifWrap.contains(target) &&
      !profWrap.contains(target)
    ) {
      closeMenus();
    }
  });

  document
    .getElementById("cpCloseDetailModalBtn")
    ?.addEventListener("click", closeDetailModal);
  document.getElementById("cpDetailModal")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "cpDetailModal") closeDetailModal();
  });

  document
    .getElementById("cpCloseLightboxBtn")
    ?.addEventListener("click", closeLightbox);
  document.getElementById("cpLightboxModal")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "cpLightboxModal") closeLightbox();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMenus();
      closeDetailModal();
      closeLightbox();
    }
  });
}

async function initCustomerPortal(): Promise<void> {
  initTheme();

  const session = isSupabaseConfigured()
    ? await hydrateOwnerSessionAsync()
    : getOwnerSession();

  if (!session) {
    window.location.replace("./index.html");
    return;
  }
  if (!isCustomerSession(session)) {
    window.location.replace(
      isStaffSession(session) ? "./staff.html" : "./dashboard.html"
    );
    return;
  }

  activeAuthUserId = session.userId || "";
  if (!activeAuthUserId && isSupabaseConfigured()) {
    clearOwnerSession();
    window.location.replace("./index.html");
    return;
  }

  if (isSupabaseConfigured() && supabase) {
    supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" && !isSigningOut) {
        unsubscribeRealtime?.();
        clearOwnerSession();
        window.location.replace("./index.html");
      }
    });
  }

  initShell();
  await refreshAllDataAsync();

  if (!profile) {
    window.location.replace("./index.html");
    return;
  }

  syncDraftDefaults(true);

  if (activeAuthUserId) {
    unsubscribeRealtime?.();
    unsubscribeRealtime = subscribeToCustomerPortalRealtime(
      activeAuthUserId,
      () => {
        void refreshAllDataAsync();
      }
    );
    window.addEventListener("pagehide", () => {
      unsubscribeRealtime?.();
      unsubscribeRealtime = null;
    });
  }

  if (!profile.profileCompleted) {
    navigateToSection("account");
    showToast(
      "Please review and complete your Full Name, Age, Complete Address, and Phone Number.",
      "info"
    );
  } else {
    navigateToSection("dashboard");
  }
}

void initCustomerPortal();
