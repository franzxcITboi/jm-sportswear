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
  PREDEFINED_JERSEY_COLORS,
  parseMultiValues,
  removeMultiValue,
  renderMultiSelectPickerHtml,
  renderMultiValueBadgesHtml,
  toggleMultiValue,
} from "../components/multiSelectPicker";
import {
  normalizeCustomSizeCode,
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
let isUploadingAttachment = false;
let isSubmittingOrder = false;
let toastTimer: number | undefined;

interface OrderFormDraft {
  customerName: string;
  companyName: string;
  contactInfo: string;
  productDescription: string;
  requestedSpecs: string;
  colorOptions: string[];
  designSpecOptions: string[];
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
  productDescription: "",
  requestedSpecs: "",
  colorOptions: [],
  designSpecOptions: [],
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
  draft.productDescription = "";
  draft.requestedSpecs = "";
  draft.colorOptions = [];
  draft.designSpecOptions = [];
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
  draft.productDescription = `${p.name} (${p.skuCode})`;
  draft.colorOptions = parseMultiValues(p.colorway, /[/,|•]+/);
  draft.requestedSpecs = p.specifications || p.description || "";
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
// 3. CUSTOM ORDER FORM VIEW
// ============================================================================

function renderCustomOrderView(): void {
  const root = document.getElementById("cpViewCustomOrder");
  if (!root || !profile) return;

  const phToday = getTodayIsoDate();
  const totalFromSizes = sumDraftSizes();
  const isPdf =
    Boolean(draft.attachmentMimeType?.includes("pdf")) ||
    Boolean(draft.attachmentName && /\.pdf$/i.test(draft.attachmentName));

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyOrderIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Custom Order Form</h2>
            <p class="cp-panel-subtitle">
              Submit custom sportswear specifications, size breakdown, delivery date, and reference drawings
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
                  &#10003; Custom Order Request Submitted
                </div>
                <div style="font-size:0.84rem;">
                  Reference Number: <span class="cp-confirm-ref">${escapeHtml(
                    lastSubmittedRequest.referenceCode
                  )}</span> &bull;
                  ${escapeHtml(lastSubmittedRequest.productDescription)} (${
              lastSubmittedRequest.quantity
            } ${escapeHtml(lastSubmittedRequest.unitOfMeasurement)})
                </div>
              </div>
              <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
                <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" id="cpCoTrackLastBtn">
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
        <div class="cp-form-section-title">1. Customer &amp; Contact Information</div>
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

        <div class="cp-form-section-title">2. Product &amp; Required Specifications</div>
        <div class="cp-form-grid">
          <div class="cp-field cp-col-span-2">
            <label for="coDesc">Product Description <span class="cp-req">*</span></label>
            <input type="text" id="coDesc" class="cp-input ${
              draft.productDescription.trim().length >= 3 ? "is-valid" : ""
            }" value="${escapeHtml(
              draft.productDescription
            )}" placeholder="e.g., Full Sublimation Basketball Jersey &amp; Shorts Set" />
            <span class="cp-field-error" id="coDescErr"></span>
          </div>

          <div>
            ${renderMultiSelectPickerHtml({
              pickerKey: "co-colors",
              label: "Colorway / Colors",
              predefinedOptions: PREDEFINED_JERSEY_COLORS,
              selectedValues: draft.colorOptions,
              customPlaceholder: "Add custom color...",
              customInputId: "coCustomColorInput",
              showColorSwatches: true,
              emptyHint: "Select jersey colors or add custom colors.",
            })}
          </div>

          <div>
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

        <div class="cp-form-section-title">3. Dimensions / Sizes, Quantity &amp; Delivery Target</div>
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

        <div class="cp-form-grid">
          <div class="cp-field cp-col-span-2">
            <label for="coDimensions">Dimensions or Special Sizing Notes</label>
            <input type="text" id="coDimensions" class="cp-input" value="${escapeHtml(
              draft.dimensionsOrSizes
            )}" placeholder="e.g., Youth sizes or custom chest/length dimensions" />
          </div>
        </div>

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
            <label for="coTargetDate">Target Delivery Date</label>
            <input type="date" id="coTargetDate" min="${phToday}" class="cp-input" value="${escapeHtml(
              draft.targetDeliveryDate
            )}" />
            <span class="cp-field-error" id="coDateErr"></span>
          </div>
        </div>

        <div class="cp-form-section-title">4. Reference File Attachment &amp; Additional Instructions</div>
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

        <div class="cp-field">
          <label for="coNotes">Additional Instructions</label>
          <textarea id="coNotes" class="cp-textarea" placeholder="Preferred delivery schedule, pickup preference, or extra instructions...">${escapeHtml(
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
  const descIn = root.querySelector<HTMLInputElement>("#coDesc");
  const specsIn = root.querySelector<HTMLTextAreaElement>("#coReqSpecs");
  const dimIn = root.querySelector<HTMLInputElement>("#coDimensions");
  const qtyIn = root.querySelector<HTMLInputElement>("#coQty");
  const unitSel = root.querySelector<HTMLSelectElement>("#coUnit");
  const dateIn = root.querySelector<HTMLInputElement>("#coTargetDate");
  const notesIn = root.querySelector<HTMLTextAreaElement>("#coNotes");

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

  // Multi-select chip pickers
  root.querySelectorAll<HTMLButtonElement>("[data-ms-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-ms-toggle");
      const val = btn.getAttribute("data-ms-value") || "";
      if (key === "co-colors") {
        draft.colorOptions = toggleMultiValue(draft.colorOptions, val);
      } else if (key === "co-specs") {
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
      if (key === "co-colors") {
        draft.colorOptions = removeMultiValue(draft.colorOptions, val);
      } else if (key === "co-specs") {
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
      if (key === "co-colors") {
        draft.colorOptions = addCustomMultiValues(draft.colorOptions, raw).next;
      } else if (key === "co-specs") {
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

      isSubmittingOrder = true;
      renderCustomOrderView();

      const res = await submitCustomerOrderRequestAsync({
        customerName: draft.customerName,
        companyName: draft.companyName,
        contactInfo: draft.contactInfo,
        productDescription: draft.productDescription,
        requestedSpecs: draft.requestedSpecs,
        colorOptions: draft.colorOptions,
        designSpecOptions: draft.designSpecOptions,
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
      resetDraft(false);
      await refreshAllDataAsync();
      showToast(
        `Order request ${res.request.referenceCode} submitted!`,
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

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderPesoPaymentIcon("green", "md")}
          <div>
            <h2 class="cp-panel-title">Transaction Monitoring</h2>
            <p class="cp-panel-subtitle">
              Real-time transaction history, payment balances, and delivery milestones strictly from authorized Supabase records
            </p>
          </div>
        </div>
      </div>

      <div class="cp-subpanel-stack">
        <!-- A. Transaction History -->
        <div class="cp-subpanel">
          <div class="cp-subpanel-head">
            <h3 class="cp-subpanel-title">Transaction History</h3>
            <span class="cp-muted-sm">${transactions.length} recorded</span>
          </div>
          <div class="cp-table-wrap">
            <table class="cp-table">
              <thead>
                <tr>
                  <th>Transaction Reference</th>
                  <th>Order Number</th>
                  <th>Transaction Date</th>
                  <th>Product Description</th>
                  <th>Quantity</th>
                  <th>Transaction Value</th>
                </tr>
              </thead>
              <tbody>
                ${
                  transactions.length === 0
                    ? `<tr><td colspan="6" class="cp-table-empty-cell">No recorded transactions for your account yet. Verified payments recorded by JM Maker will appear here automatically.</td></tr>`
                    : transactions
                        .map(
                          (t) => `
                        <tr>
                          <td><strong>${escapeHtml(t.transactionRef)}</strong></td>
                          <td>${escapeHtml(t.orderNumber)}</td>
                          <td>${escapeHtml(formatDateReadable(t.transactionDate))}</td>
                          <td>${escapeHtml(t.productDescription)}</td>
                          <td>${t.quantity}</td>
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

        <!-- B. Payment Monitoring -->
        <div class="cp-subpanel">
          <div class="cp-subpanel-head">
            <h3 class="cp-subpanel-title">Payment Monitoring</h3>
            <span class="cp-muted-sm">${payments.length} invoice${
    payments.length === 1 ? "" : "s"
  }</span>
          </div>
          <div class="cp-table-wrap">
            <table class="cp-table">
              <thead>
                <tr>
                  <th>Invoice Number</th>
                  <th>Invoice Date</th>
                  <th>Invoice Amount</th>
                  <th>Amount Paid</th>
                  <th>Outstanding Balance</th>
                  <th>Payment Due Date</th>
                  <th>Payment Status</th>
                </tr>
              </thead>
              <tbody>
                ${
                  payments.length === 0
                    ? `<tr><td colspan="7" class="cp-table-empty-cell">No billing invoices or payment records yet. Invoices appear once JM Maker confirms your production order.</td></tr>`
                    : payments
                        .map(
                          (p) => `
                        <tr>
                          <td><strong>${escapeHtml(p.invoiceNumber)}</strong><div class="cp-muted-sm">${escapeHtml(
                            p.orderNumber
                          )}</div></td>
                          <td>${escapeHtml(formatDateReadable(p.invoiceDate))}</td>
                          <td>${formatPeso(p.invoiceAmount)}</td>
                          <td style="color:var(--green-text);font-weight:700;">${formatPeso(
                            p.amountPaid
                          )}</td>
                          <td style="color:${
                            p.outstandingBalance > 0
                              ? "var(--brand-red)"
                              : "var(--green-text)"
                          };font-weight:700;">${formatPeso(p.outstandingBalance)}</td>
                          <td>${escapeHtml(p.paymentDueDate)}</td>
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
          <div style="font-weight:700;">${escapeHtml(profile.fullName)}</div>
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
    window.location.replace("./dashboard.html");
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
    unsubscribeRealtime = subscribeToCustomerPortalRealtime(
      activeAuthUserId,
      () => {
        void refreshAllDataAsync();
      }
    );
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
