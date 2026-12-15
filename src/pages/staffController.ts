// ============================================================================
// JM MAKER SPORTSWEAR — DEDICATED STAFF OPERATIONS PORTAL CONTROLLER
// Live Supabase-connected Staff workspace (`staff.html`) enforcing per-staff
// RBAC permissions across Online Orders, Walk-in & Custom Orders, POS,
// Authorized Discounts, Payment Recording, and Product Catalog / Inventory.
// ============================================================================

import {
  ADDITIONAL_COLOR_DESIGN_OPTIONS,
  CUSTOM_COLOR_REQUEST_OPTION,
  DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES,
  FABRIC_BASE_COLOR_OPTIONS,
  FONT_COLOR_OPTIONS,
  JERSEY_NUMBER_COLOR_OPTIONS,
  normalizeCustomSizeCode,
  ORDER_PACKAGE_OPTIONS,
  STANDARD_SIZES,
  SUGGESTED_DESIGN_CHANGES_OPTIONS,
  sortSizeCodes,
  THEME_STORAGE_KEY,
} from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import {
  clearOwnerSession,
  getOwnerSession,
  hydrateOwnerSessionAsync,
  isCustomerSession,
  isStaffSession,
  signOutOwnerAsync,
} from "../services/authService";
import {
  fetchStaffPortalSnapshotAsync,
  staffApplyAuthorizedDiscountAsync,
  staffCreateWalkInOrPosCustomOrderAsync,
  staffRecordOrderPaymentAsync,
  staffRecordWalkInStockSaleAsync,
  staffRestockInventoryItemAsync,
  staffUpdateCustomOrderProgressAsync,
  staffUpdateOnlineRequestAsync,
  subscribeToStaffPortalRealtime,
} from "../services/staffPortalService";
import type { OwnerSession, StaffPermissionsSession } from "../types/auth.types";
import {
  CUSTOMER_ORDER_STATUSES,
  type CustomerOrderRequest,
  type CustomerOrderRequestStatus,
} from "../types/customer.types";
import type {
  CustomerRecord,
  CustomOrder,
  InventoryItem,
  PaymentMethod,
  SalesLogbookEntry,
  WorkflowStage,
} from "../types/system.types";
import { escapeHtml } from "../utils/dom";
import { formatPeso, getTodayIsoDate } from "../utils/formatters";
import {
  renderJerseyIcon,
  renderJerseyOrderIcon,
  renderPesoPaymentIcon,
  renderSearchBoxHtml,
  renderStackedJerseysIcon,
} from "../utils/icons";

type StaffTabId =
  | "overview"
  | "online-orders"
  | "walkin-orders"
  | "pos"
  | "payments"
  | "inventory";

const STAFF_WORKFLOW_STAGES: readonly WorkflowStage[] = [
  "Order Received",
  "Production",
  "Quality Inspection",
  "Ready for Release",
  "Released",
  "Cancelled",
];

let activeTab: StaffTabId = "overview";
let staffSession: OwnerSession | null = null;
let perms: StaffPermissionsSession = {
  canManagePOS: true,
  canManageOrders: true,
  canManageInventory: true,
  canVerifyPayments: true,
  canApplyDiscounts: true,
  canViewReports: false,
};

let onlineRequests: CustomerOrderRequest[] = [];
let customOrders: CustomOrder[] = [];
let customers: CustomerRecord[] = [];
let inventoryItems: InventoryItem[] = [];
let salesTransactions: SalesLogbookEntry[] = [];
let authorizedDiscounts: number[] = [...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES];

// UI filter state
let onlineSearch = "";
let onlineStatusFilter: "ALL" | CustomerOrderRequestStatus = "ALL";
let customOrdersSearch = "";
let customSourceFilter: "ALL" | "online" | "walk_in" = "ALL";
let paymentFilter: "ALL" | "Unpaid" | "Partially Paid" | "Fully Paid" = "ALL";
let selectedPaymentOrderDbId = "";
let invSearch = "";
let isSigningOut = false;
let unsubscribeRealtime: (() => void) | null = null;
let toastTimer: number | undefined;

// Walk-in Custom Order form draft
interface WalkInDraft {
  customerDbId: string; // "" = New Walk-In Customer
  clientName: string;
  clientContact: string;
  teamName: string;
  customerEmail: string;
  customerAddress: string;
  sublimationType: string;
  unitPrice: number;
  sizeKeys: string[];
  sizes: Record<string, number>;
  fabricBaseChoice: string;
  fabricBaseCustom: string;
  fontColorChoice: string;
  fontColorCustom: string;
  jerseyNumChoice: string;
  jerseyNumCustom: string;
  addColorChoice: string;
  addColorCustom: string;
  suggestedChoice: string;
  suggestedNote: string;
  printingOption: string;
  designDetails: string;
  discountPercentage: number;
  initialPayment: number;
  paymentMethod: PaymentMethod;
  paymentReference: string;
  orderNotes: string;
}

const walkInDraft: WalkInDraft = {
  customerDbId: "",
  clientName: "",
  clientContact: "",
  teamName: "",
  customerEmail: "",
  customerAddress: "",
  sublimationType: ORDER_PACKAGE_OPTIONS[0].label,
  unitPrice: ORDER_PACKAGE_OPTIONS[0].price,
  sizeKeys: [...STANDARD_SIZES],
  sizes: { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 },
  fabricBaseChoice: FABRIC_BASE_COLOR_OPTIONS[0],
  fabricBaseCustom: "",
  fontColorChoice: FONT_COLOR_OPTIONS[0],
  fontColorCustom: "",
  jerseyNumChoice: JERSEY_NUMBER_COLOR_OPTIONS[0],
  jerseyNumCustom: "",
  addColorChoice: ADDITIONAL_COLOR_DESIGN_OPTIONS[0],
  addColorCustom: "",
  suggestedChoice: SUGGESTED_DESIGN_CHANGES_OPTIONS[0],
  suggestedNote: "",
  printingOption: "Full Sublimation + Player Name & Number",
  designDetails: "",
  discountPercentage: 0,
  initialPayment: 0,
  paymentMethod: "Cash",
  paymentReference: "",
  orderNotes: "",
};

// POS Stock Sale draft
let posSelectedCustomerDbId = "";
let posBuyerName = "";
let posSelectedInvDbId = "";
let posSelectedSize = "";
let posQty = 1;
let posDiscountPct = 0;
let posPayMethod: PaymentMethod = "Cash";
let posPayRef = "";

// ============================================================================
// UTILITIES
// ============================================================================

function getInitials(name: string): string {
  const parts = String(name || "ST")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "ST";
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

function getStatusClass(status: string): string {
  switch (status) {
    case "Completed":
    case "Delivered":
    case "Released":
    case "Approved":
    case "Fully Paid":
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
    case "Ready for Release":
    case "Quality Inspection":
    case "Partially Paid":
    case "Low Stock":
      return "cp-status-amber";
    case "In Production":
    case "Production":
    case "Dispatched":
      return "cp-status-brand";
    default:
      return "cp-status-slate";
  }
}

function showToast(
  message: string,
  tone: "success" | "error" | "info" = "info"
): void {
  const el = document.getElementById("spToast");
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

function openModal(
  title: string,
  subtitle: string,
  bodyHtml: string
): HTMLElement | null {
  const modal = document.getElementById("spModal");
  const titleEl = document.getElementById("spModalTitle");
  const subEl = document.getElementById("spModalSub");
  const bodyEl = document.getElementById("spModalBody");
  if (!modal || !bodyEl) return null;
  if (titleEl) titleEl.textContent = title;
  if (subEl) subEl.textContent = subtitle;
  bodyEl.innerHTML = bodyHtml;
  modal.hidden = false;
  return bodyEl;
}

function closeModal(): void {
  const modal = document.getElementById("spModal");
  if (modal) modal.hidden = true;
}

function applyTheme(theme: "light" | "dark", persist = true): void {
  document.documentElement.setAttribute("data-theme", theme);
  const label = document.getElementById("spThemeLabel");
  if (label) label.textContent = theme === "dark" ? "Light Mode" : "Dark Mode";
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
  }
}

function renderDiscountOptionsHtml(selectedPct: number): string {
  const opts = Array.from(new Set([...authorizedDiscounts, selectedPct])).sort(
    (a, b) => a - b
  );
  return opts
    .map(
      (pct) =>
        `<option value="${pct}" ${selectedPct === pct ? "selected" : ""}>${
          pct === 0 ? "0% (No Discount)" : `${pct}% Authorized Discount`
        }</option>`
    )
    .join("");
}

function openReceiptModal(params: {
  title: string;
  receiptNo: string;
  orderCode: string;
  customerName: string;
  itemSummary: string;
  qtyLabel: string;
  subtotal: number;
  discountPct: number;
  discountAmt: number;
  totalDue: number;
  amountPaid: number;
  remainingBalance: number;
  paymentMethod: string;
  paymentStatus: string;
  dateLabel?: string;
}): void {
  const html = `
    <div class="sp-receipt-card" id="spPrintableReceipt">
      <div class="sp-receipt-head">
        <div>
          <div style="font-family:var(--font-display);font-size:1.6rem;font-weight:700;line-height:1;">JM MAKER SPORTSWEAR</div>
          <div class="cp-muted-sm">${escapeHtml(params.title)}</div>
          <div class="cp-muted-sm">Processed by: ${escapeHtml(
            staffSession?.ownerName || "Staff"
          )} (${escapeHtml(staffSession?.staffCode || "STAFF")})</div>
        </div>
        <div style="text-align:right;">
          <div style="font-family:Consolas,monospace;font-weight:800;color:var(--brand-red);">${escapeHtml(
            params.receiptNo
          )}</div>
          <div class="cp-muted-sm">Order: ${escapeHtml(params.orderCode)}</div>
          <div class="cp-muted-sm">${escapeHtml(
            params.dateLabel || formatDateReadable(new Date().toISOString())
          )}</div>
        </div>
      </div>

      <div class="cp-detail-grid">
        <div class="cp-detail-item">
          <div class="cp-detail-item-label">Customer</div>
          <div class="cp-detail-item-val">${escapeHtml(params.customerName)}</div>
        </div>
        <div class="cp-detail-item">
          <div class="cp-detail-item-label">Payment Method &amp; Status</div>
          <div class="cp-detail-item-val">${escapeHtml(
            params.paymentMethod
          )} &bull; <span class="cp-status-pill ${getStatusClass(
    params.paymentStatus
  )}">${escapeHtml(params.paymentStatus)}</span></div>
        </div>
        <div class="cp-detail-item cp-col-span-2">
          <div class="cp-detail-item-label">Order / Item Particulars</div>
          <div class="cp-detail-item-val">${escapeHtml(
            params.itemSummary
          )} (${escapeHtml(params.qtyLabel)})</div>
        </div>
      </div>

      <div class="cp-breakdown-grid">
        <div class="cp-breakdown-row">
          <span class="cp-breakdown-label">Original Order Subtotal</span>
          <span class="cp-breakdown-value">${formatPeso(params.subtotal)}</span>
        </div>
        <div class="cp-breakdown-row">
          <span class="cp-breakdown-label">Discount (${params.discountPct}%)</span>
          <span class="cp-breakdown-value" style="color:var(--green-text);">- ${formatPeso(
            params.discountAmt
          )}</span>
        </div>
        <div class="cp-breakdown-row is-highlight">
          <span class="cp-breakdown-label">Total Amount Due</span>
          <span class="cp-breakdown-value" style="color:var(--brand-red);">${formatPeso(
            params.totalDue
          )}</span>
        </div>
        <div class="cp-breakdown-row">
          <span class="cp-breakdown-label">Amount Paid</span>
          <span class="cp-breakdown-value" style="color:var(--green-text);">${formatPeso(
            params.amountPaid
          )}</span>
        </div>
        <div class="cp-breakdown-row is-highlight" style="grid-column:span 2;">
          <span class="cp-breakdown-label">Remaining Balance</span>
          <span class="cp-breakdown-value" style="color:${
            params.remainingBalance > 0
              ? "var(--brand-red)"
              : "var(--green-text)"
          };">${formatPeso(params.remainingBalance)}</span>
        </div>
      </div>
    </div>

    <div class="cp-form-footer">
      <button type="button" class="cp-btn cp-btn-primary" id="spPrintReceiptBtn">Print Receipt</button>
      <button type="button" class="cp-btn cp-btn-dark" id="spCloseReceiptBtn">Close</button>
    </div>
  `;

  const body = openModal(
    `Receipt — ${params.orderCode}`,
    `${params.title} • ${params.customerName}`,
    html
  );
  body?.querySelector("#spPrintReceiptBtn")?.addEventListener("click", () => {
    window.print();
  });
  body
    ?.querySelector("#spCloseReceiptBtn")
    ?.addEventListener("click", closeModal);
}

// ============================================================================
// NAVIGATION & LIVE DATA REFRESH
// ============================================================================

function hasPermForTab(tab: StaffTabId): boolean {
  switch (tab) {
    case "overview":
      return true;
    case "online-orders":
    case "walkin-orders":
      return perms.canManageOrders;
    case "pos":
      return perms.canManagePOS;
    case "payments":
      return perms.canVerifyPayments;
    case "inventory":
      return perms.canManageInventory;
  }
}

function navigateToTab(tab: StaffTabId): void {
  if (!hasPermForTab(tab)) {
    showToast(
      "Your Staff Account does not have permission for that module. Ask the Store Owner to enable it.",
      "error"
    );
    return;
  }
  activeTab = tab;
  document
    .querySelectorAll<HTMLButtonElement>("[data-sp-tab]")
    .forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-sp-tab") === tab);
    });
  document.querySelectorAll<HTMLElement>("[data-sp-view]").forEach((pane) => {
    pane.hidden = pane.getAttribute("data-sp-view") !== tab;
  });
  renderActiveTab();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderActiveTab(): void {
  switch (activeTab) {
    case "overview":
      renderOverviewTab();
      break;
    case "online-orders":
      renderOnlineOrdersTab();
      break;
    case "walkin-orders":
      renderWalkinOrdersTab();
      break;
    case "pos":
      renderPosTab();
      break;
    case "payments":
      renderPaymentsTab();
      break;
    case "inventory":
      renderInventoryTab();
      break;
  }
}

function renderSidebarMeta(): void {
  const pendingOnline = onlineRequests.filter(
    (r) => r.status === "Submitted" || r.status === "Under Review"
  ).length;
  const pendingPay = customOrders.filter(
    (o) =>
      o.stage !== "Cancelled" &&
      (o.remainingBalance ?? Math.max(0, o.totalAmount - o.amountPaid)) > 0
  ).length;

  const elOnline = document.getElementById("spNavOnlineCount");
  const elCustom = document.getElementById("spNavCustomCount");
  const elPay = document.getElementById("spNavPendingPayCount");
  const elInv = document.getElementById("spNavInvCount");
  if (elOnline) elOnline.textContent = `${pendingOnline} pending / ${onlineRequests.length}`;
  if (elCustom) elCustom.textContent = `${customOrders.length} orders`;
  if (elPay) elPay.textContent = `${pendingPay} with balance`;
  if (elInv) elInv.textContent = `${inventoryItems.length} catalog items`;

  const permsCard = document.getElementById("spPermissionsCard");
  if (permsCard) {
    const list: Array<{ label: string; ok: boolean }> = [
      { label: "Orders", ok: perms.canManageOrders },
      { label: "POS Sales", ok: perms.canManagePOS },
      { label: "Payments", ok: perms.canVerifyPayments },
      { label: "Discounts", ok: perms.canApplyDiscounts },
      { label: "Inventory", ok: perms.canManageInventory },
    ];
    permsCard.innerHTML = `
      <span class="cp-rail-account-label">Authorized Staff Permissions</span>
      <div class="sp-perm-badges">
        ${list
          .map(
            (p) =>
              `<span class="sp-perm-badge ${p.ok ? "is-granted" : ""}">${
                p.ok ? "&#10003; " : "&#10005; "
              }${escapeHtml(p.label)}</span>`
          )
          .join("")}
      </div>
      <div class="cp-muted-sm" style="margin-top:0.25rem;">
        Authorized discounts: <strong>${authorizedDiscounts
          .map((d) => `${d}%`)
          .join(", ")}</strong>
      </div>
    `;
  }
}

async function refreshAllStaffDataAsync(): Promise<void> {
  try {
    const snap = await fetchStaffPortalSnapshotAsync();
    if (!snap) return;
    onlineRequests = snap.onlineRequests;
    customOrders = snap.customOrders;
    customers = snap.customers;
    inventoryItems = snap.inventoryItems;
    salesTransactions = snap.salesTransactions;
    authorizedDiscounts = snap.authorizedDiscounts;

    if (!authorizedDiscounts.includes(walkInDraft.discountPercentage)) {
      walkInDraft.discountPercentage = 0;
    }
    if (!authorizedDiscounts.includes(posDiscountPct)) {
      posDiscountPct = 0;
    }

    renderSidebarMeta();
    renderActiveTab();
  } catch (err) {
    console.error("[StaffPortal] Failed to refresh staff workspace:", err);
  }
}

// ============================================================================
// 1. STAFF DASHBOARD OVERVIEW (Real DB KPIs + Recent Transactions)
// ============================================================================

function renderOverviewTab(): void {
  const root = document.getElementById("spViewOverview");
  if (!root) return;

  const totalOnline = onlineRequests.length;
  const totalWalkIn = customOrders.filter((o) => o.orderSource !== "online").length;
  const pendingOrders =
    onlineRequests.filter(
      (r) =>
        !r.linkedOrderId &&
        ["Submitted", "Under Review", "Quotation Sent", "Approved"].includes(
          r.status
        )
    ).length +
    customOrders.filter((o) => o.stage === "Order Received").length;
  const inProgressOrders = customOrders.filter((o) =>
    ["Production", "Quality Inspection", "Ready for Release"].includes(o.stage)
  ).length;
  const completedOrders = customOrders.filter((o) => o.stage === "Released").length;
  const pendingPaymentsCount = customOrders.filter(
    (o) =>
      o.stage !== "Cancelled" &&
      (o.remainingBalance ?? Math.max(0, o.totalAmount - o.amountPaid)) > 0
  ).length;
  const pendingPaymentsValue = customOrders
    .filter((o) => o.stage !== "Cancelled")
    .reduce(
      (sum, o) =>
        sum + (o.remainingBalance ?? Math.max(0, o.totalAmount - o.amountPaid)),
      0
    );

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Staff Operations Dashboard</h2>
            <p class="cp-panel-subtitle">
              Live overview of online requests, walk-in orders, production progress, and pending payments
            </p>
          </div>
        </div>
        <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
          ${
            perms.canManageOrders
              ? `<button type="button" class="cp-btn cp-btn-primary cp-btn-sm" data-sp-go="walkin-orders">+ Walk-In Custom Order</button>`
              : ""
          }
          ${
            perms.canManagePOS
              ? `<button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-sp-go="pos">Open POS</button>`
              : ""
          }
        </div>
      </div>

      <div class="sp-kpi-grid-6" style="margin-bottom:1.2rem;">
        <div class="cp-kpi-card">
          ${renderJerseyOrderIcon("red", "md")}
          <div>
            <div class="cp-kpi-label">Total Online Orders</div>
            <div class="cp-kpi-val">${totalOnline}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderStackedJerseysIcon("slate", "md")}
          <div>
            <div class="cp-kpi-label">Total Walk-In Orders</div>
            <div class="cp-kpi-val">${totalWalkIn}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderJerseyIcon("amber", "md")}
          <div>
            <div class="cp-kpi-label">Pending Orders</div>
            <div class="cp-kpi-val">${pendingOrders}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderJerseyOrderIcon("slate", "md")}
          <div>
            <div class="cp-kpi-label">Orders In Progress</div>
            <div class="cp-kpi-val">${inProgressOrders}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderJerseyIcon("green", "md")}
          <div>
            <div class="cp-kpi-label">Completed Orders</div>
            <div class="cp-kpi-val">${completedOrders}</div>
          </div>
        </div>
        <div class="cp-kpi-card">
          ${renderPesoPaymentIcon("red", "md")}
          <div>
            <div class="cp-kpi-label">Pending Payments (${pendingPaymentsCount})</div>
            <div class="cp-kpi-val" style="font-size:1.25rem;">${formatPeso(
              pendingPaymentsValue
            )}</div>
          </div>
        </div>
      </div>

      <div class="cp-subpanel">
        <div class="cp-subpanel-head">
          <h3 class="cp-subpanel-title">Recent Transactions</h3>
          <span class="cp-muted-sm">${salesTransactions.length} recorded in Supabase</span>
        </div>
        <div class="cp-table-wrap">
          <table class="cp-table">
            <thead>
              <tr>
                <th>Txn # / OR #</th>
                <th>Date</th>
                <th>Customer</th>
                <th>Particulars</th>
                <th>Type &amp; Method</th>
                <th>Amount Paid</th>
                <th>Balance After</th>
              </tr>
            </thead>
            <tbody>
              ${
                salesTransactions.length === 0
                  ? `<tr><td colspan="7" class="cp-table-empty-cell">No recorded transactions yet.</td></tr>`
                  : salesTransactions
                      .slice(0, 12)
                      .map(
                        (tx) => `
                      <tr>
                        <td><strong>${escapeHtml(tx.logNo)}</strong><div class="cp-muted-sm">${escapeHtml(
                          tx.orNumber
                        )}</div></td>
                        <td>${escapeHtml(formatDateReadable(tx.isoDate || tx.dateTime))}</td>
                        <td><strong>${escapeHtml(tx.clientName)}</strong><div class="cp-muted-sm">${escapeHtml(
                          tx.orderId
                        )}</div></td>
                        <td>${escapeHtml(tx.particulars)} (${tx.qty})</td>
                        <td>${escapeHtml(tx.paymentType)} &bull; ${escapeHtml(
                          tx.paymentMethod || "Cash"
                        )}</td>
                        <td style="font-weight:700;color:var(--green-text);">${formatPeso(
                          tx.amountPaid
                        )}</td>
                        <td style="font-weight:700;color:${
                          tx.balanceRemaining > 0
                            ? "var(--brand-red)"
                            : "var(--green-text)"
                        };">${formatPeso(tx.balanceRemaining)}</td>
                      </tr>`
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;

  root.querySelectorAll<HTMLButtonElement>("[data-sp-go]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-sp-go") as StaffTabId | null;
      if (target) navigateToTab(target);
    });
  });
}

// ============================================================================
// 2. ONLINE ORDER MANAGEMENT (Incoming Customer Portal Requests)
// ============================================================================

function openOnlineRequestModal(req: CustomerOrderRequest): void {
  const sizeEntries = Object.entries(req.sizeBreakdown).filter(([, q]) => q > 0);
  const isPdf = Boolean(req.attachmentMimeType?.includes("pdf"));
  const canDiscount = perms.canApplyDiscounts;

  const html = `
    <div class="cp-detail-grid">
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Customer</div>
        <div class="cp-detail-item-val">${escapeHtml(req.customerName)}${
    req.companyName ? ` (${escapeHtml(req.companyName)})` : ""
  }</div>
        <div class="cp-muted-sm">${escapeHtml(req.contactInfo)}${
    req.customerCode ? ` • ${escapeHtml(req.customerCode)}` : ""
  }</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Product &amp; Quantity</div>
        <div class="cp-detail-item-val">${escapeHtml(
          req.productDescription
        )}</div>
        <div class="cp-muted-sm">${req.quantity} ${escapeHtml(
    req.unitOfMeasurement
  )}${req.unitPrice > 0 ? ` • ${formatPeso(req.unitPrice)}/unit` : ""}</div>
      </div>

      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Color Palette / Colorway</div>
        <div class="cp-detail-grid" style="margin-top:0.3rem;">
          <div><span class="cp-muted-sm">1. Fabric Base Color:</span> <strong>${escapeHtml(
            req.fabricBaseColor || req.colorOptions[0] || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">2. Font Color:</span> <strong>${escapeHtml(
            req.fontColor || req.colorOptions[1] || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">3. Jersey Number Color:</span> <strong>${escapeHtml(
            req.jerseyNumberColor || req.colorOptions[2] || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">4. Additional Color Design:</span> <strong>${escapeHtml(
            req.additionalColorDesign || "—"
          )}</strong></div>
        </div>
      </div>

      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Suggested Changes to Design Specifications</div>
        <div class="cp-detail-item-val">${escapeHtml(
          req.suggestedDesignChanges || "No Changes"
        )}${
    req.suggestedDesignChangesNote
      ? ` — <span class="cp-muted-sm">${escapeHtml(
          req.suggestedDesignChangesNote
        )}</span>`
      : ""
  }</div>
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
        req.requestedSpecs || req.additionalInstructions
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Specifications &amp; Customer Instructions</div>
              <div class="cp-detail-item-val">${escapeHtml(
                [req.requestedSpecs, req.additionalInstructions]
                  .filter(Boolean)
                  .join(" • ")
              )}</div>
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
    </div>

    ${
      req.attachmentUrl
        ? `<div class="cp-detail-item">
            <div class="cp-detail-item-label">Customer Design Reference Attachment</div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;margin-top:0.35rem;">
              <div style="display:flex;align-items:center;gap:0.65rem;">
                ${
                  isPdf
                    ? `<span class="cp-upload-pdf-badge">PDF</span>`
                    : `<img src="${escapeHtml(
                        req.attachmentUrl
                      )}" alt="Design Reference" class="cp-upload-thumb" />`
                }
                <span style="font-size:0.84rem;font-weight:700;">${escapeHtml(
                  req.attachmentName || "Reference File"
                )}</span>
              </div>
              <a href="${escapeHtml(
                req.attachmentUrl
              )}" target="_blank" rel="noopener noreferrer" class="cp-btn cp-btn-outline cp-btn-sm cp-link-as-btn">Open File</a>
            </div>
          </div>`
        : ""
    }

    <form id="spOnlineReqForm" class="cp-form-stack" style="margin-top:0.5rem;">
      <div class="cp-form-section-title">Update Online Order Status &amp; Authorized Discount</div>
      <div class="cp-form-grid-3">
        <div class="cp-field">
          <label for="spReqStatus">Order Status</label>
          <select id="spReqStatus" class="cp-select">
            ${CUSTOMER_ORDER_STATUSES.map(
              (st) =>
                `<option value="${escapeHtml(st)}" ${
                  req.status === st ? "selected" : ""
                }>${escapeHtml(st)}</option>`
            ).join("")}
          </select>
        </div>
        <div class="cp-field">
          <label for="spReqQuote">Order Subtotal / Quote (₱)</label>
          <input type="number" id="spReqQuote" min="0" step="0.01" class="cp-input" value="${
            req.orderSubtotal > 0
              ? req.orderSubtotal
              : req.quotedAmount !== null
              ? req.quotedAmount
              : ""
          }" placeholder="Enter order subtotal" />
        </div>
        <div class="cp-field">
          <label for="spReqDiscount">Discount Percentage</label>
          <select id="spReqDiscount" class="cp-select" ${
            canDiscount ? "" : "disabled"
          }>
            ${renderDiscountOptionsHtml(req.discountPercentage)}
          </select>
        </div>
      </div>

      <div class="cp-form-grid-3">
        <div class="cp-field">
          <label for="spReqDispatch">Dispatch Date</label>
          <input type="date" id="spReqDispatch" class="cp-input" value="${escapeHtml(
            req.dispatchDate || ""
          )}" />
        </div>
        <div class="cp-field">
          <label for="spReqExpected">Expected Delivery</label>
          <input type="date" id="spReqExpected" class="cp-input" value="${escapeHtml(
            req.expectedDeliveryDate || req.targetDeliveryDate || ""
          )}" />
        </div>
        <div class="cp-field">
          <label for="spReqActual">Actual Delivery</label>
          <input type="date" id="spReqActual" class="cp-input" value="${escapeHtml(
            req.actualDeliveryDate || ""
          )}" />
        </div>
      </div>

      <div class="cp-field">
        <label for="spReqNotes">Staff / Store Notes (Visible to Customer)</label>
        <textarea id="spReqNotes" class="cp-textarea" placeholder="Quotation breakdown, production schedule, or follow-up note...">${escapeHtml(
          req.ownerNotes
        )}</textarea>
      </div>

      <div class="cp-form-footer">
        ${
          !req.linkedOrderId && req.status !== "Cancelled"
            ? `<button type="button" class="cp-btn cp-btn-outline" id="spConvertToPosBtn">Convert to Production / POS Order</button>`
            : ""
        }
        <button type="submit" class="cp-btn cp-btn-primary" id="spSaveReqBtn">Save Updates</button>
        <button type="button" class="cp-btn cp-btn-dark" id="spCancelReqModalBtn">Close</button>
      </div>
    </form>
  `;

  const body = openModal(
    `Online Order ${req.referenceCode}`,
    `${req.customerName} • Status: ${req.status}${
      req.linkedOrderCode ? ` • POS ${req.linkedOrderCode}` : ""
    }`,
    html
  );

  body
    ?.querySelector("#spCancelReqModalBtn")
    ?.addEventListener("click", closeModal);

  body
    ?.querySelector<HTMLFormElement>("#spOnlineReqForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const status = (body.querySelector<HTMLSelectElement>("#spReqStatus")
        ?.value || req.status) as CustomerOrderRequestStatus;
      const quoteRaw =
        body.querySelector<HTMLInputElement>("#spReqQuote")?.value.trim() || "";
      const quotedAmount = quoteRaw ? Number(quoteRaw) : null;
      const discPct = canDiscount
        ? Number(
            body.querySelector<HTMLSelectElement>("#spReqDiscount")?.value || 0
          )
        : req.discountPercentage;
      const dispatchDate =
        body.querySelector<HTMLInputElement>("#spReqDispatch")?.value || null;
      const expectedDate =
        body.querySelector<HTMLInputElement>("#spReqExpected")?.value || null;
      const actualDate =
        body.querySelector<HTMLInputElement>("#spReqActual")?.value || null;
      const notes =
        body.querySelector<HTMLTextAreaElement>("#spReqNotes")?.value || "";

      const saveBtn = body.querySelector<HTMLButtonElement>("#spSaveReqBtn");
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = "Saving...";
      }
      const res = await staffUpdateOnlineRequestAsync(req.id, {
        status,
        quotedAmount:
          quotedAmount !== null && Number.isFinite(quotedAmount)
            ? quotedAmount
            : null,
        ownerNotes: notes,
        discountPercentage: canDiscount ? discPct : null,
        dispatchDate,
        expectedDeliveryDate: expectedDate,
        actualDeliveryDate: actualDate,
      });
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save Updates";
      }
      if (!res.success) {
        showToast(res.error || "Unable to update online order.", "error");
        return;
      }
      closeModal();
      await refreshAllStaffDataAsync();
      showToast(`Updated online order ${req.referenceCode}.`, "success");
    });

  body
    ?.querySelector("#spConvertToPosBtn")
    ?.addEventListener("click", async () => {
      const btn = body.querySelector<HTMLButtonElement>("#spConvertToPosBtn");
      const quoteRaw =
        body.querySelector<HTMLInputElement>("#spReqQuote")?.value.trim() || "";
      const subtotal = quoteRaw ? Number(quoteRaw) : req.orderSubtotal;
      const qty = Math.max(1, req.quantity);
      const unitPrice =
        req.unitPrice > 0
          ? req.unitPrice
          : subtotal > 0
          ? Number((subtotal / qty).toFixed(2))
          : 550;
      const discPct = canDiscount
        ? Number(
            body.querySelector<HTMLSelectElement>("#spReqDiscount")?.value || 0
          )
        : req.discountPercentage;

      const sizesToSend: Record<string, number> =
        Object.keys(req.sizeBreakdown).length > 0
          ? req.sizeBreakdown
          : { M: qty };

      if (btn) {
        btn.disabled = true;
        btn.textContent = "Converting...";
      }
      const res = await staffCreateWalkInOrPosCustomOrderAsync({
        clientName: req.customerName,
        clientContact: req.contactInfo,
        teamName: req.companyName,
        customerDbId: req.customerId,
        sublimationType: req.productDescription,
        unitPrice,
        sizes: sizesToSend,
        colorway:
          [
            req.fabricBaseColor,
            req.fontColor,
            req.jerseyNumberColor,
            req.additionalColorDesign,
          ]
            .filter(Boolean)
            .join(" / ") || req.colorOptions.join(" / "),
        printingOption:
          req.designSpecOptions.join(", ") || "Full Sublimation",
        designDetails: req.requestedSpecs,
        fabricBaseColor: req.fabricBaseColor,
        fontColor: req.fontColor,
        jerseyNumberColor: req.jerseyNumberColor,
        additionalColorDesign: req.additionalColorDesign,
        suggestedDesignChanges: req.suggestedDesignChanges,
        suggestedDesignChangesNote: req.suggestedDesignChangesNote,
        orderNotes: req.additionalInstructions,
        discountPercentage: discPct,
        initialPayment: 0,
        orderSource: "online",
        linkedRequestId: req.id,
      });
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Convert to Production / POS Order";
      }
      if (!res.success) {
        showToast(
          res.error || "Unable to convert online request to POS order.",
          "error"
        );
        return;
      }
      closeModal();
      await refreshAllStaffDataAsync();
      showToast(
        `Converted ${req.referenceCode} to POS Production Order ${
          res.orderCode || ""
        }!`,
        "success"
      );
    });
}

function renderOnlineOrdersTab(): void {
  const root = document.getElementById("spViewOnlineOrders");
  if (!root) return;

  const q = onlineSearch.trim().toLowerCase();
  const filtered = onlineRequests.filter((r) => {
    if (onlineStatusFilter !== "ALL" && r.status !== onlineStatusFilter) {
      return false;
    }
    if (!q) return true;
    return [
      r.referenceCode,
      r.linkedOrderCode || "",
      r.customerName,
      r.companyName,
      r.productDescription,
      r.fabricBaseColor,
      r.fontColor,
      r.suggestedDesignChanges,
      r.status,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyOrderIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Online Order Management</h2>
            <p class="cp-panel-subtitle">
              Review incoming customer custom orders, colorway palettes, suggested design changes, and design attachments
            </p>
          </div>
        </div>
      </div>

      <div class="cp-toolbar">
        <div class="cp-toolbar-row">
          ${renderSearchBoxHtml({
            id: "spOnlineSearch",
            value: onlineSearch,
            placeholder: "Search by reference, customer, product, colorway, or status...",
          })}
        </div>
        <div class="cp-filter-pills">
          <button type="button" class="cp-filter-pill ${
            onlineStatusFilter === "ALL" ? "is-active" : ""
          }" data-sp-online-st="ALL">All (${onlineRequests.length})</button>
          ${CUSTOMER_ORDER_STATUSES.map((st) => {
            const cnt = onlineRequests.filter((r) => r.status === st).length;
            return `<button type="button" class="cp-filter-pill ${
              onlineStatusFilter === st ? "is-active" : ""
            }" data-sp-online-st="${escapeHtml(st)}">${escapeHtml(st)}${
              cnt > 0 ? ` (${cnt})` : ""
            }</button>`;
          }).join("")}
        </div>
      </div>

      <div class="cp-table-wrap">
        <table class="cp-table">
          <thead>
            <tr>
              <th>Reference</th>
              <th>Customer</th>
              <th>Product &amp; Qty</th>
              <th>Color Palette &amp; Design Changes</th>
              <th>Billing / Payment</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              filtered.length === 0
                ? `<tr><td colspan="7" class="cp-table-empty-cell">No matching online customer orders found.</td></tr>`
                : filtered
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
                        <div class="cp-muted-sm">${escapeHtml(
                          formatDateReadable(r.createdAt)
                        )}</div>
                      </td>
                      <td><strong>${escapeHtml(
                        r.customerName
                      )}</strong><div class="cp-muted-sm">${escapeHtml(
                        r.contactInfo
                      )}</div></td>
                      <td><strong>${escapeHtml(
                        r.productDescription
                      )}</strong><div class="cp-muted-sm">${r.quantity} ${escapeHtml(
                        r.unitOfMeasurement
                      )}</div></td>
                      <td style="font-size:0.78rem;">
                        ${
                          r.fabricBaseColor
                            ? `<div>Base: <strong>${escapeHtml(
                                r.fabricBaseColor
                              )}</strong></div>`
                            : ""
                        }
                        ${
                          r.fontColor || r.jerseyNumberColor
                            ? `<div>Font/No: ${escapeHtml(
                                r.fontColor || "—"
                              )} / ${escapeHtml(r.jerseyNumberColor || "—")}</div>`
                            : ""
                        }
                        ${
                          r.suggestedDesignChanges
                            ? `<div class="cp-muted-sm">${escapeHtml(
                                r.suggestedDesignChanges
                              )}</div>`
                            : ""
                        }
                      </td>
                      <td style="font-size:0.8rem;">
                        <div>Due: <strong>${formatPeso(r.totalAmountDue)}</strong></div>
                        ${
                          r.discountPercentage > 0
                            ? `<div style="color:var(--green-text);">Disc: ${r.discountPercentage}% (-${formatPeso(
                                r.discountAmount
                              )})</div>`
                            : ""
                        }
                        <div><span class="cp-status-pill ${getStatusClass(
                          r.paymentStatus
                        )}">${escapeHtml(r.paymentStatus)}</span></div>
                      </td>
                      <td><span class="cp-status-pill ${getStatusClass(
                        r.status
                      )}">${escapeHtml(r.status)}</span></td>
                      <td>
                        <button type="button" class="cp-btn cp-btn-primary cp-btn-sm" data-sp-open-req="${escapeHtml(
                          r.id
                        )}">Review / Update</button>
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

  const searchIn = root.querySelector<HTMLInputElement>("#spOnlineSearch");
  searchIn?.addEventListener("input", () => {
    onlineSearch = searchIn.value;
    renderOnlineOrdersTab();
    const refocused = document.getElementById(
      "spOnlineSearch"
    ) as HTMLInputElement | null;
    if (refocused) {
      refocused.focus();
      refocused.setSelectionRange(refocused.value.length, refocused.value.length);
    }
  });

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-online-st]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        onlineStatusFilter = (btn.getAttribute("data-sp-online-st") ||
          "ALL") as typeof onlineStatusFilter;
        renderOnlineOrdersTab();
      });
    });

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-open-req]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-sp-open-req");
        const found = onlineRequests.find((r) => r.id === id);
        if (found) openOnlineRequestModal(found);
      });
    });
}

// ============================================================================
// 3. WALK-IN & CUSTOM ORDER MANAGEMENT
// ============================================================================

function sumWalkInSizes(): number {
  return Object.values(walkInDraft.sizes).reduce(
    (s, n) => s + Math.max(0, Math.floor(Number(n) || 0)),
    0
  );
}

function resetWalkInDraft(): void {
  walkInDraft.customerDbId = "";
  walkInDraft.clientName = "";
  walkInDraft.clientContact = "";
  walkInDraft.teamName = "";
  walkInDraft.customerEmail = "";
  walkInDraft.customerAddress = "";
  walkInDraft.sublimationType = ORDER_PACKAGE_OPTIONS[0].label;
  walkInDraft.unitPrice = ORDER_PACKAGE_OPTIONS[0].price;
  walkInDraft.sizeKeys = [...STANDARD_SIZES];
  walkInDraft.sizes = { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 };
  walkInDraft.fabricBaseChoice = FABRIC_BASE_COLOR_OPTIONS[0];
  walkInDraft.fabricBaseCustom = "";
  walkInDraft.fontColorChoice = FONT_COLOR_OPTIONS[0];
  walkInDraft.fontColorCustom = "";
  walkInDraft.jerseyNumChoice = JERSEY_NUMBER_COLOR_OPTIONS[0];
  walkInDraft.jerseyNumCustom = "";
  walkInDraft.addColorChoice = ADDITIONAL_COLOR_DESIGN_OPTIONS[0];
  walkInDraft.addColorCustom = "";
  walkInDraft.suggestedChoice = SUGGESTED_DESIGN_CHANGES_OPTIONS[0];
  walkInDraft.suggestedNote = "";
  walkInDraft.printingOption = "Full Sublimation + Player Name & Number";
  walkInDraft.designDetails = "";
  walkInDraft.discountPercentage = 0;
  walkInDraft.initialPayment = 0;
  walkInDraft.paymentMethod = "Cash";
  walkInDraft.paymentReference = "";
  walkInDraft.orderNotes = "";
}

function openCustomOrderDetailModal(ord: CustomOrder): void {
  const sizeEntries = Object.entries(ord.sizes || {}).filter(([, q]) => q > 0);
  const subtotal =
    ord.orderSubtotal ?? ord.totalAmount + (ord.discountAmount || 0);
  const remaining =
    ord.remainingBalance ?? Math.max(0, ord.totalAmount - ord.amountPaid);

  const html = `
    <div class="cp-detail-grid">
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Customer &amp; Source</div>
        <div class="cp-detail-item-val">${escapeHtml(ord.clientName)}${
    ord.teamName ? ` (${escapeHtml(ord.teamName)})` : ""
  }</div>
        <div class="cp-muted-sm">${escapeHtml(ord.clientContact || "—")} • ${
    ord.orderSource === "online" ? "Online Order" : "Walk-In Order"
  }</div>
      </div>
      <div class="cp-detail-item">
        <div class="cp-detail-item-label">Apparel Package &amp; Stage</div>
        <div class="cp-detail-item-val">${escapeHtml(ord.sublimationType)}</div>
        <div class="cp-muted-sm">${ord.totalQty} pcs • ${formatPeso(
    ord.unitPrice
  )}/pc • <span class="cp-status-pill ${getStatusClass(ord.stage)}">${escapeHtml(
    ord.stage
  )}</span></div>
      </div>

      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Color Palette / Colorway</div>
        <div class="cp-detail-grid" style="margin-top:0.3rem;">
          <div><span class="cp-muted-sm">Fabric Base:</span> <strong>${escapeHtml(
            ord.fabricBaseColor || ord.colorway || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">Font Color:</span> <strong>${escapeHtml(
            ord.fontColor || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">Jersey Number:</span> <strong>${escapeHtml(
            ord.jerseyNumberColor || "—"
          )}</strong></div>
          <div><span class="cp-muted-sm">Additional Color Design:</span> <strong>${escapeHtml(
            ord.additionalColorDesign || "—"
          )}</strong></div>
        </div>
      </div>

      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Suggested Changes to Design Specifications</div>
        <div class="cp-detail-item-val">${escapeHtml(
          ord.suggestedDesignChanges || "None"
        )}${
    ord.suggestedDesignChangesNote
      ? ` — ${escapeHtml(ord.suggestedDesignChangesNote)}`
      : ""
  }</div>
      </div>

      ${
        sizeEntries.length > 0
          ? `<div class="cp-detail-item cp-col-span-2">
              <div class="cp-detail-item-label">Sizes</div>
              <div class="cp-size-pills">${sizeEntries
                .map(
                  ([s, q]) =>
                    `<span class="cp-size-pill">${escapeHtml(s)}: ${q}</span>`
                )
                .join("")}</div>
            </div>`
          : ""
      }

      <div class="cp-detail-item cp-col-span-2">
        <div class="cp-detail-item-label">Payment Breakdown</div>
        <div style="display:flex;gap:1rem;flex-wrap:wrap;font-size:0.84rem;margin-top:0.25rem;">
          <span>Subtotal: <strong>${formatPeso(subtotal)}</strong></span>
          <span>Discount (${ord.discountPercentage || 0}%): <strong>-${formatPeso(
            ord.discountAmount || 0
          )}</strong></span>
          <span>Total Due: <strong>${formatPeso(ord.totalAmount)}</strong></span>
          <span>Paid: <strong style="color:var(--green-text);">${formatPeso(
            ord.amountPaid
          )}</strong></span>
          <span>Remaining: <strong style="color:${
            remaining > 0 ? "var(--brand-red)" : "var(--green-text)"
          };">${formatPeso(remaining)}</strong></span>
        </div>
      </div>
    </div>

    <div class="cp-form-footer">
      <button type="button" class="cp-btn cp-btn-outline" id="spOrdPrintBtn">Print Receipt</button>
      <button type="button" class="cp-btn cp-btn-dark" id="spOrdCloseBtn">Close</button>
    </div>
  `;

  const body = openModal(
    `Custom Order ${ord.id}`,
    `${ord.clientName} • ${formatDateReadable(ord.createdAt)}`,
    html
  );
  body?.querySelector("#spOrdCloseBtn")?.addEventListener("click", closeModal);
  body?.querySelector("#spOrdPrintBtn")?.addEventListener("click", () => {
    openReceiptModal({
      title: "Custom Order Official Summary",
      receiptNo: `ORD-${ord.id.replace(/^#/, "")}`,
      orderCode: ord.id,
      customerName: ord.clientName,
      itemSummary: ord.sublimationType,
      qtyLabel: `${ord.totalQty} pcs`,
      subtotal,
      discountPct: ord.discountPercentage || 0,
      discountAmt: ord.discountAmount || 0,
      totalDue: ord.totalAmount,
      amountPaid: ord.amountPaid,
      remainingBalance: remaining,
      paymentMethod: "Store Record",
      paymentStatus:
        ord.paymentStatus ||
        (ord.amountPaid <= 0
          ? "Unpaid"
          : remaining <= 0
          ? "Fully Paid"
          : "Partially Paid"),
      dateLabel: formatDateReadable(ord.createdAt),
    });
  });
}

function renderWalkinOrdersTab(): void {
  const root = document.getElementById("spViewWalkinOrders");
  if (!root) return;

  const totalQty = sumWalkInSizes();
  const grossSubtotal = Math.max(0, totalQty * walkInDraft.unitPrice);
  const discAmt = Number(
    ((grossSubtotal * walkInDraft.discountPercentage) / 100).toFixed(2)
  );
  const totalDue = Math.max(0, Number((grossSubtotal - discAmt).toFixed(2)));
  const initPay = perms.canVerifyPayments
    ? Math.min(totalDue, Math.max(0, Number(walkInDraft.initialPayment) || 0))
    : 0;
  const remaining = Math.max(0, Number((totalDue - initPay).toFixed(2)));

  const q = customOrdersSearch.trim().toLowerCase();
  const filteredOrders = customOrders.filter((o) => {
    if (customSourceFilter !== "ALL" && o.orderSource !== customSourceFilter) {
      return false;
    }
    if (!q) return true;
    return [
      o.id,
      o.clientName,
      o.teamName || "",
      o.sublimationType,
      o.fabricBaseColor || o.colorway,
      o.stage,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  const renderPaletteSel = (
    id: string,
    customId: string,
    label: string,
    opts: readonly string[],
    choice: string,
    customVal: string
  ): string => `
    <div class="cp-field">
      <label for="${id}">${escapeHtml(label)}</label>
      <select id="${id}" class="cp-select">
        ${opts
          .map(
            (o) =>
              `<option value="${escapeHtml(o)}" ${
                choice === o ? "selected" : ""
              }>${escapeHtml(o)}</option>`
          )
          .join("")}
      </select>
      ${
        choice === CUSTOM_COLOR_REQUEST_OPTION
          ? `<input type="text" id="${customId}" class="cp-input cp-custom-subinput" value="${escapeHtml(
              customVal
            )}" placeholder="Enter custom color/design..." />`
          : ""
      }
    </div>`;

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyOrderIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Create Walk-In Custom Order</h2>
            <p class="cp-panel-subtitle">
              Link existing customers to avoid duplicates or register a new walk-in customer, apply authorized discounts, and generate receipts
            </p>
          </div>
        </div>
      </div>

      <form id="spWalkInOrderForm" class="cp-form-stack" novalidate>
        <div class="cp-form-section-title">1. Customer Information (Existing Search or New Walk-In)</div>
        <div class="cp-form-grid">
          <div class="cp-field cp-col-span-2">
            <label for="spWiCustomerSelect">Select Existing Customer (Prevents Duplicate Records)</label>
            <select id="spWiCustomerSelect" class="cp-select">
              <option value="">+ Register New Walk-In Customer</option>
              ${customers
                .map(
                  (c) =>
                    `<option value="${escapeHtml(c.dbId || "")}" ${
                      walkInDraft.customerDbId === (c.dbId || "")
                        ? "selected"
                        : ""
                    }>${escapeHtml(c.fullName)} (${escapeHtml(
                      c.customerCode
                    )})${
                      c.contactNumber
                        ? ` — ${escapeHtml(c.contactNumber)}`
                        : ""
                    }</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="cp-field">
            <label for="spWiName">Customer Full Name <span class="cp-req">*</span></label>
            <input type="text" id="spWiName" class="cp-input" value="${escapeHtml(
              walkInDraft.clientName
            )}" placeholder="Enter full name" />
          </div>
          <div class="cp-field">
            <label for="spWiContact">Phone Number <span class="cp-req">*</span></label>
            <input type="text" id="spWiContact" class="cp-input" value="${escapeHtml(
              walkInDraft.clientContact
            )}" placeholder="Enter text" />
          </div>
          <div class="cp-field">
            <label for="spWiTeam">Team / Organization (Optional)</label>
            <input type="text" id="spWiTeam" class="cp-input" value="${escapeHtml(
              walkInDraft.teamName
            )}" placeholder="Optional team name" />
          </div>
          <div class="cp-field">
            <label for="spWiAddress">Address (Optional)</label>
            <input type="text" id="spWiAddress" class="cp-input" value="${escapeHtml(
              walkInDraft.customerAddress
            )}" placeholder="Optional address" />
          </div>
        </div>

        <div class="cp-form-section-title">2. Product Selection &amp; Sizes</div>
        <div class="cp-form-grid">
          <div class="cp-field">
            <label for="spWiPackage">Apparel Package / Product</label>
            <select id="spWiPackage" class="cp-select">
              ${ORDER_PACKAGE_OPTIONS.map(
                (p) =>
                  `<option value="${escapeHtml(p.label)}" data-price="${
                    p.price
                  }" ${
                    walkInDraft.sublimationType === p.label ? "selected" : ""
                  }>${escapeHtml(p.label)} — ${formatPeso(p.price)}</option>`
              ).join("")}
              ${inventoryItems
                .map(
                  (i) =>
                    `<option value="${escapeHtml(i.itemName)}" data-price="${
                      i.unitPrice
                    }" ${
                      walkInDraft.sublimationType === i.itemName
                        ? "selected"
                        : ""
                    }>${escapeHtml(i.itemName)} (${escapeHtml(
                      i.id
                    )}) — ${formatPeso(i.unitPrice)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="cp-field">
            <label for="spWiUnitPrice">Unit Price (₱)</label>
            <input type="number" id="spWiUnitPrice" min="0" step="0.01" class="cp-input" value="${
              walkInDraft.unitPrice
            }" />
          </div>
        </div>

        <div class="cp-size-matrix-box">
          <div class="ms-picker-head">
            <span class="ms-picker-label">Size Breakdown (Total Quantity: ${totalQty} pcs)</span>
          </div>
          <div class="cp-size-matrix-grid">
            ${walkInDraft.sizeKeys
              .map(
                (sz) => `
              <div class="cp-size-cell">
                <span class="cp-size-cell-label">${escapeHtml(sz)}</span>
                <input type="number" min="0" max="9999" data-sp-wi-sz="${escapeHtml(
                  sz
                )}" value="${Math.max(
                  0,
                  Math.floor(Number(walkInDraft.sizes[sz]) || 0)
                )}" />
              </div>`
              )
              .join("")}
          </div>
          <div class="cp-size-add-row">
            <input type="text" id="spWiCustomSizeIn" class="ms-custom-input" style="max-width:200px;" placeholder="Add custom size (e.g. 3XL)" />
            <button type="button" id="spWiCustomSizeBtn" class="ms-add-btn">+ Add Size</button>
          </div>
        </div>

        <div class="cp-form-section-title">3. Color Palette / Colorway</div>
        <div class="cp-color-palette-grid">
          ${renderPaletteSel(
            "spWiFabricBase",
            "spWiFabricBaseCustom",
            "Fabric Base Color",
            FABRIC_BASE_COLOR_OPTIONS,
            walkInDraft.fabricBaseChoice,
            walkInDraft.fabricBaseCustom
          )}
          ${renderPaletteSel(
            "spWiFontColor",
            "spWiFontColorCustom",
            "Font Color",
            FONT_COLOR_OPTIONS,
            walkInDraft.fontColorChoice,
            walkInDraft.fontColorCustom
          )}
          ${renderPaletteSel(
            "spWiJerseyNum",
            "spWiJerseyNumCustom",
            "Jersey Number Color",
            JERSEY_NUMBER_COLOR_OPTIONS,
            walkInDraft.jerseyNumChoice,
            walkInDraft.jerseyNumCustom
          )}
          ${renderPaletteSel(
            "spWiAddColor",
            "spWiAddColorCustom",
            "Additional / Requested Color Design",
            ADDITIONAL_COLOR_DESIGN_OPTIONS,
            walkInDraft.addColorChoice,
            walkInDraft.addColorCustom
          )}
        </div>

        <div class="cp-form-section-title">4. Suggested Changes to Design Specifications</div>
        <div class="cp-field">
          <label for="spWiSuggested">Suggested Changes to Design Specifications</label>
          <select id="spWiSuggested" class="cp-select">
            ${SUGGESTED_DESIGN_CHANGES_OPTIONS.map(
              (opt) =>
                `<option value="${escapeHtml(opt)}" ${
                  walkInDraft.suggestedChoice === opt ? "selected" : ""
                }>${escapeHtml(opt)}</option>`
            ).join("")}
          </select>
          ${
            walkInDraft.suggestedChoice === CUSTOM_COLOR_REQUEST_OPTION
              ? `<textarea id="spWiSuggestedNote" class="cp-textarea cp-custom-subinput" placeholder="Explain custom design change...">${escapeHtml(
                  walkInDraft.suggestedNote
                )}</textarea>`
              : ""
          }
        </div>

        <div class="cp-form-section-title">5. Authorized Discount &amp; Initial Payment</div>
        <div class="cp-form-grid-3">
          <div class="cp-field">
            <label for="spWiDiscount">Discount Percentage</label>
            <select id="spWiDiscount" class="cp-select" ${
              perms.canApplyDiscounts ? "" : "disabled"
            }>
              ${renderDiscountOptionsHtml(walkInDraft.discountPercentage)}
            </select>
          </div>
          <div class="cp-field">
            <label for="spWiInitPay">Initial Payment / Downpayment (₱)</label>
            <input type="number" id="spWiInitPay" min="0" max="${totalDue}" step="0.01" class="cp-input" value="${initPay}" ${
              perms.canVerifyPayments ? "" : "disabled"
            } />
          </div>
          <div class="cp-field">
            <label for="spWiPayMethod">Payment Method</label>
            <select id="spWiPayMethod" class="cp-select" ${
              perms.canVerifyPayments ? "" : "disabled"
            }>
              ${(["Cash", "GCash", "Bank Transfer", "Maya"] as PaymentMethod[])
                .map(
                  (m) =>
                    `<option value="${m}" ${
                      walkInDraft.paymentMethod === m ? "selected" : ""
                    }>${m}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>

        <div class="cp-breakdown-grid">
          <div class="cp-breakdown-row">
            <span class="cp-breakdown-label">Original Order Subtotal</span>
            <span class="cp-breakdown-value">${formatPeso(grossSubtotal)}</span>
          </div>
          <div class="cp-breakdown-row">
            <span class="cp-breakdown-label">Discount Amount (${
              walkInDraft.discountPercentage
            }%)</span>
            <span class="cp-breakdown-value" style="color:var(--green-text);">- ${formatPeso(
              discAmt
            )}</span>
          </div>
          <div class="cp-breakdown-row is-highlight">
            <span class="cp-breakdown-label">Total Amount Due</span>
            <span class="cp-breakdown-value" style="color:var(--brand-red);">${formatPeso(
              totalDue
            )}</span>
          </div>
          <div class="cp-breakdown-row is-highlight">
            <span class="cp-breakdown-label">Remaining Balance</span>
            <span class="cp-breakdown-value" style="color:${
              remaining > 0 ? "var(--brand-red)" : "var(--green-text)"
            };">${formatPeso(remaining)}</span>
          </div>
        </div>

        <!-- FINAL SECTION: Notes / Additional Instructions -->
        <div class="cp-form-section-title">6. Notes / Additional Instructions</div>
        <div class="cp-field">
          <label for="spWiNotes">Notes / Additional Instructions</label>
          <textarea id="spWiNotes" class="cp-textarea" placeholder="Extra sizing instructions, rush requests, or release schedule...">${escapeHtml(
            walkInDraft.orderNotes
          )}</textarea>
        </div>

        <div class="cp-form-footer">
          <button type="button" class="cp-btn cp-btn-outline" id="spWiResetBtn">Reset</button>
          <button type="submit" class="cp-btn cp-btn-primary" id="spWiSubmitBtn">Save Walk-In Order &amp; Generate Receipt</button>
        </div>
      </form>
    </section>

    <section class="cp-panel cp-primary-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderJerseyIcon("slate", "md")}
          <div>
            <h2 class="cp-panel-title">All Custom Orders (Online &amp; Walk-In)</h2>
            <p class="cp-panel-subtitle">Update production stages, inspect color palettes, and print order receipts</p>
          </div>
        </div>
      </div>

      <div class="cp-toolbar">
        <div class="cp-toolbar-row">
          ${renderSearchBoxHtml({
            id: "spCustomSearch",
            value: customOrdersSearch,
            placeholder: "Search by order code, customer, package, or stage...",
          })}
        </div>
        <div class="cp-filter-pills">
          <button type="button" class="cp-filter-pill ${
            customSourceFilter === "ALL" ? "is-active" : ""
          }" data-sp-src="ALL">All (${customOrders.length})</button>
          <button type="button" class="cp-filter-pill ${
            customSourceFilter === "online" ? "is-active" : ""
          }" data-sp-src="online">Online (${
    customOrders.filter((o) => o.orderSource === "online").length
  })</button>
          <button type="button" class="cp-filter-pill ${
            customSourceFilter === "walk_in" ? "is-active" : ""
          }" data-sp-src="walk_in">Walk-In (${
    customOrders.filter((o) => o.orderSource !== "online").length
  })</button>
        </div>
      </div>

      <div class="cp-table-wrap">
        <table class="cp-table">
          <thead>
            <tr>
              <th>Order # &amp; Source</th>
              <th>Customer</th>
              <th>Item &amp; Qty</th>
              <th>Billing Summary</th>
              <th>Production Stage</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              filteredOrders.length === 0
                ? `<tr><td colspan="6" class="cp-table-empty-cell">No custom orders match your filter.</td></tr>`
                : filteredOrders
                    .map((ord) => {
                      const bal =
                        ord.remainingBalance ??
                        Math.max(0, ord.totalAmount - ord.amountPaid);
                      return `
                      <tr>
                        <td>
                          <strong>${escapeHtml(ord.id)}</strong>
                          <div style="margin-top:0.2rem;">
                            <span class="sp-source-pill ${
                              ord.orderSource === "online"
                                ? "sp-source-online"
                                : "sp-source-walkin"
                            }">${
                        ord.orderSource === "online" ? "Online" : "Walk-In"
                      }</span>
                          </div>
                        </td>
                        <td><strong>${escapeHtml(
                          ord.clientName
                        )}</strong><div class="cp-muted-sm">${escapeHtml(
                        ord.clientContact || ""
                      )}</div></td>
                        <td>${escapeHtml(ord.sublimationType)}<div class="cp-muted-sm">${
                        ord.totalQty
                      } pcs</div></td>
                        <td style="font-size:0.8rem;">
                          <div>Due: <strong>${formatPeso(
                            ord.totalAmount
                          )}</strong>${
                        (ord.discountPercentage || 0) > 0
                          ? ` <span style="color:var(--green-text);">(${ord.discountPercentage}% off)</span>`
                          : ""
                      }</div>
                          <div>Paid: <strong style="color:var(--green-text);">${formatPeso(
                            ord.amountPaid
                          )}</strong> &bull; Bal: <strong style="color:${
                        bal > 0 ? "var(--brand-red)" : "var(--green-text)"
                      };">${formatPeso(bal)}</strong></div>
                        </td>
                        <td>
                          <select class="cp-select" data-sp-stage-order="${escapeHtml(
                            ord.dbId || ""
                          )}" style="min-width:160px;">
                            ${STAFF_WORKFLOW_STAGES.map(
                              (st) =>
                                `<option value="${escapeHtml(st)}" ${
                                  ord.stage === st ? "selected" : ""
                                }>${escapeHtml(st)}</option>`
                            ).join("")}
                          </select>
                        </td>
                        <td>
                          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
                            <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-sp-view-ord="${escapeHtml(
                              ord.id
                            )}">Details</button>
                          </div>
                        </td>
                      </tr>`;
                    })
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  // Bind Walk-In Order Form events
  const custSel = root.querySelector<HTMLSelectElement>("#spWiCustomerSelect");
  custSel?.addEventListener("change", () => {
    walkInDraft.customerDbId = custSel.value;
    const match = customers.find((c) => c.dbId === custSel.value);
    if (match) {
      walkInDraft.clientName = match.fullName;
      walkInDraft.clientContact = match.contactNumber;
      walkInDraft.teamName = match.organization || "";
      walkInDraft.customerEmail = match.email || "";
      walkInDraft.customerAddress = match.address || "";
    }
    renderWalkinOrdersTab();
  });

  root
    .querySelector<HTMLInputElement>("#spWiName")
    ?.addEventListener("input", (e) => {
      walkInDraft.clientName = (e.target as HTMLInputElement).value;
    });
  root
    .querySelector<HTMLInputElement>("#spWiContact")
    ?.addEventListener("input", (e) => {
      walkInDraft.clientContact = (e.target as HTMLInputElement).value;
    });
  root
    .querySelector<HTMLInputElement>("#spWiTeam")
    ?.addEventListener("input", (e) => {
      walkInDraft.teamName = (e.target as HTMLInputElement).value;
    });
  root
    .querySelector<HTMLInputElement>("#spWiAddress")
    ?.addEventListener("input", (e) => {
      walkInDraft.customerAddress = (e.target as HTMLInputElement).value;
    });

  const pkgSel = root.querySelector<HTMLSelectElement>("#spWiPackage");
  pkgSel?.addEventListener("change", () => {
    walkInDraft.sublimationType = pkgSel.value;
    const selOpt = pkgSel.selectedOptions[0];
    const p = Number(selOpt?.getAttribute("data-price") || 0);
    if (p > 0) walkInDraft.unitPrice = p;
    renderWalkinOrdersTab();
  });
  root
    .querySelector<HTMLInputElement>("#spWiUnitPrice")
    ?.addEventListener("input", (e) => {
      walkInDraft.unitPrice = Math.max(
        0,
        Number((e.target as HTMLInputElement).value) || 0
      );
      renderWalkinOrdersTab();
    });

  root
    .querySelectorAll<HTMLInputElement>("[data-sp-wi-sz]")
    .forEach((inp) => {
      inp.addEventListener("change", () => {
        const sz = inp.getAttribute("data-sp-wi-sz") || "";
        walkInDraft.sizes[sz] = Math.max(
          0,
          Math.floor(Number(inp.value) || 0)
        );
        renderWalkinOrdersTab();
      });
    });

  root.querySelector("#spWiCustomSizeBtn")?.addEventListener("click", () => {
    const inp = root.querySelector<HTMLInputElement>("#spWiCustomSizeIn");
    const code = normalizeCustomSizeCode(inp?.value || "");
    if (!code) return;
    if (!walkInDraft.sizeKeys.includes(code)) {
      walkInDraft.sizeKeys = sortSizeCodes([...walkInDraft.sizeKeys, code]);
      walkInDraft.sizes[code] = 0;
      renderWalkinOrdersTab();
    }
  });

  const bindSel = (
    selId: string,
    custId: string,
    onChoice: (v: string) => void,
    onCustom: (v: string) => void
  ): void => {
    root.querySelector<HTMLSelectElement>(selId)?.addEventListener("change", (e) => {
      onChoice((e.target as HTMLSelectElement).value);
      renderWalkinOrdersTab();
    });
    root
      .querySelector<HTMLInputElement | HTMLTextAreaElement>(custId)
      ?.addEventListener("input", (e) => {
        onCustom((e.target as HTMLInputElement).value);
      });
  };
  bindSel(
    "#spWiFabricBase",
    "#spWiFabricBaseCustom",
    (v) => (walkInDraft.fabricBaseChoice = v),
    (v) => (walkInDraft.fabricBaseCustom = v)
  );
  bindSel(
    "#spWiFontColor",
    "#spWiFontColorCustom",
    (v) => (walkInDraft.fontColorChoice = v),
    (v) => (walkInDraft.fontColorCustom = v)
  );
  bindSel(
    "#spWiJerseyNum",
    "#spWiJerseyNumCustom",
    (v) => (walkInDraft.jerseyNumChoice = v),
    (v) => (walkInDraft.jerseyNumCustom = v)
  );
  bindSel(
    "#spWiAddColor",
    "#spWiAddColorCustom",
    (v) => (walkInDraft.addColorChoice = v),
    (v) => (walkInDraft.addColorCustom = v)
  );
  bindSel(
    "#spWiSuggested",
    "#spWiSuggestedNote",
    (v) => (walkInDraft.suggestedChoice = v),
    (v) => (walkInDraft.suggestedNote = v)
  );

  root
    .querySelector<HTMLSelectElement>("#spWiDiscount")
    ?.addEventListener("change", (e) => {
      walkInDraft.discountPercentage = Number(
        (e.target as HTMLSelectElement).value || 0
      );
      renderWalkinOrdersTab();
    });
  root
    .querySelector<HTMLInputElement>("#spWiInitPay")
    ?.addEventListener("change", (e) => {
      walkInDraft.initialPayment = Math.max(
        0,
        Number((e.target as HTMLInputElement).value) || 0
      );
      renderWalkinOrdersTab();
    });
  root
    .querySelector<HTMLSelectElement>("#spWiPayMethod")
    ?.addEventListener("change", (e) => {
      walkInDraft.paymentMethod = (e.target as HTMLSelectElement)
        .value as PaymentMethod;
    });
  root
    .querySelector<HTMLTextAreaElement>("#spWiNotes")
    ?.addEventListener("input", (e) => {
      walkInDraft.orderNotes = (e.target as HTMLTextAreaElement).value;
    });

  root.querySelector("#spWiResetBtn")?.addEventListener("click", () => {
    resetWalkInDraft();
    renderWalkinOrdersTab();
  });

  root
    .querySelector<HTMLFormElement>("#spWalkInOrderForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const qty = sumWalkInSizes();
      if (walkInDraft.clientName.trim().length < 2) {
        showToast("Please enter the customer's full name.", "error");
        return;
      }
      if (qty < 1) {
        showToast("Enter at least 1 piece in the Size Breakdown.", "error");
        return;
      }

      const cleanSizes: Record<string, number> = {};
      for (const [k, v] of Object.entries(walkInDraft.sizes)) {
        if (v > 0) cleanSizes[k] = v;
      }

      const resolveVal = (choice: string, custom: string): string =>
        choice === CUSTOM_COLOR_REQUEST_OPTION
          ? custom.trim()
            ? `Custom: ${custom.trim()}`
            : "Other / Custom Request"
          : choice;

      const fb = resolveVal(
        walkInDraft.fabricBaseChoice,
        walkInDraft.fabricBaseCustom
      );
      const fc = resolveVal(
        walkInDraft.fontColorChoice,
        walkInDraft.fontColorCustom
      );
      const jn = resolveVal(
        walkInDraft.jerseyNumChoice,
        walkInDraft.jerseyNumCustom
      );
      const ad = resolveVal(
        walkInDraft.addColorChoice,
        walkInDraft.addColorCustom
      );

      const submitBtn = root.querySelector<HTMLButtonElement>("#spWiSubmitBtn");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving Order...";
      }
      const res = await staffCreateWalkInOrPosCustomOrderAsync({
        clientName: walkInDraft.clientName,
        clientContact: walkInDraft.clientContact,
        teamName: walkInDraft.teamName,
        customerDbId: walkInDraft.customerDbId || null,
        customerEmail: walkInDraft.customerEmail,
        customerAddress: walkInDraft.customerAddress,
        sublimationType: walkInDraft.sublimationType,
        unitPrice: walkInDraft.unitPrice,
        sizes: cleanSizes,
        colorway: [fb, fc, jn, ad !== "None (Solid Base)" ? ad : ""]
          .filter(Boolean)
          .join(" / "),
        printingOption: walkInDraft.printingOption,
        designDetails: walkInDraft.designDetails,
        fabricBaseColor: fb,
        fontColor: fc,
        jerseyNumberColor: jn,
        additionalColorDesign: ad,
        suggestedDesignChanges: walkInDraft.suggestedChoice,
        suggestedDesignChangesNote:
          walkInDraft.suggestedChoice === CUSTOM_COLOR_REQUEST_OPTION
            ? walkInDraft.suggestedNote.trim()
            : "",
        orderNotes: walkInDraft.orderNotes,
        discountPercentage: perms.canApplyDiscounts
          ? walkInDraft.discountPercentage
          : 0,
        initialPayment: perms.canVerifyPayments ? initPay : 0,
        paymentMethod: walkInDraft.paymentMethod,
        paymentReference: walkInDraft.paymentReference || null,
        orderSource: "walk_in",
      });
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Save Walk-In Order & Generate Receipt";
      }

      if (!res.success || !res.orderCode) {
        showToast(res.error || "Unable to create walk-in order.", "error");
        return;
      }

      const receiptSnapshot = {
        title: "Walk-In Custom Order Receipt",
        receiptNo: `OR-${res.orderCode.replace(/^#/, "")}`,
        orderCode: res.orderCode,
        customerName: walkInDraft.clientName,
        itemSummary: walkInDraft.sublimationType,
        qtyLabel: `${qty} pcs`,
        subtotal: res.orderSubtotal ?? grossSubtotal,
        discountPct: res.discountPercentage ?? walkInDraft.discountPercentage,
        discountAmt: res.discountAmount ?? discAmt,
        totalDue: res.totalAmount ?? totalDue,
        amountPaid: res.amountPaid ?? initPay,
        remainingBalance: res.remainingBalance ?? remaining,
        paymentMethod: walkInDraft.paymentMethod,
        paymentStatus: res.paymentStatus || "Unpaid",
      };

      resetWalkInDraft();
      await refreshAllStaffDataAsync();
      showToast(
        `Walk-in custom order ${res.orderCode} saved to Supabase!`,
        "success"
      );
      openReceiptModal(receiptSnapshot);
    });

  // Bind All Custom Orders list controls
  const searchEl = root.querySelector<HTMLInputElement>("#spCustomSearch");
  searchEl?.addEventListener("input", () => {
    customOrdersSearch = searchEl.value;
    renderWalkinOrdersTab();
    const refocused = document.getElementById(
      "spCustomSearch"
    ) as HTMLInputElement | null;
    if (refocused) {
      refocused.focus();
      refocused.setSelectionRange(refocused.value.length, refocused.value.length);
    }
  });

  root.querySelectorAll<HTMLButtonElement>("[data-sp-src]").forEach((btn) => {
    btn.addEventListener("click", () => {
      customSourceFilter = (btn.getAttribute("data-sp-src") ||
        "ALL") as typeof customSourceFilter;
      renderWalkinOrdersTab();
    });
  });

  root
    .querySelectorAll<HTMLSelectElement>("[data-sp-stage-order]")
    .forEach((sel) => {
      sel.addEventListener("change", async () => {
        const orderDbId = sel.getAttribute("data-sp-stage-order") || "";
        const nextStage = sel.value as WorkflowStage;
        if (!orderDbId) return;
        const res = await staffUpdateCustomOrderProgressAsync(
          orderDbId,
          nextStage
        );
        if (!res.success) {
          showToast(res.error || "Unable to update order stage.", "error");
          await refreshAllStaffDataAsync();
          return;
        }
        await refreshAllStaffDataAsync();
        showToast(`Order stage updated to "${nextStage}".`, "success");
      });
    });

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-view-ord]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const code = btn.getAttribute("data-sp-view-ord");
        const found = customOrders.find((o) => o.id === code);
        if (found) openCustomOrderDetailModal(found);
      });
    });
}

// ============================================================================
// 4. POS MANAGEMENT (Stock Apparel POS from Existing Product Catalog)
// ============================================================================

function renderPosTab(): void {
  const root = document.getElementById("spViewPos");
  if (!root) return;

  const availableItems = inventoryItems.filter((i) => i.qty > 0);
  if (
    availableItems.length > 0 &&
    !availableItems.some((i) => i.dbId === posSelectedInvDbId)
  ) {
    posSelectedInvDbId = availableItems[0].dbId || "";
  }
  const activeItem =
    availableItems.find((i) => i.dbId === posSelectedInvDbId) || null;
  const sizeEntries = activeItem?.sizeBreakdown
    ? Object.entries(activeItem.sizeBreakdown).filter(([, q]) => q > 0)
    : [];
  if (
    sizeEntries.length > 0 &&
    !sizeEntries.some(([sz]) => sz === posSelectedSize)
  ) {
    posSelectedSize = sizeEntries[0][0];
  } else if (sizeEntries.length === 0) {
    posSelectedSize = "";
  }

  const maxStock = activeItem
    ? posSelectedSize && activeItem.sizeBreakdown
      ? activeItem.sizeBreakdown[posSelectedSize] || 0
      : activeItem.qty
    : 0;
  const safeQty = Math.min(Math.max(1, posQty), Math.max(1, maxStock));
  const unitPrice = activeItem?.unitPrice || 0;
  const gross = Number((unitPrice * safeQty).toFixed(2));
  const discAmt = Number(((gross * posDiscountPct) / 100).toFixed(2));
  const netTotal = Math.max(0, Number((gross - discAmt).toFixed(2)));

  root.innerHTML = `
    <div class="sp-two-col">
      <section class="cp-panel cp-primary-panel is-focused-panel">
        <div class="cp-panel-header">
          <div class="cp-panel-title-wrap">
            ${renderStackedJerseysIcon("red", "md")}
            <div>
              <h2 class="cp-panel-title">Walk-In POS Checkout</h2>
              <p class="cp-panel-subtitle">
                Sell Finished Goods directly from the centralized Product Catalog with live stock deduction and authorized discounts
              </p>
            </div>
          </div>
        </div>

        ${
          availableItems.length === 0
            ? `<div class="cp-empty-state">
                <strong>No in-stock Finished Goods available</strong>
                <p class="cp-muted-sm">Restock items in Catalog &amp; Inventory or create a Walk-In Custom Order.</p>
              </div>`
            : `<form id="spPosSaleForm" class="cp-form-stack" novalidate>
                <div class="cp-form-grid">
                  <div class="cp-field cp-col-span-2">
                    <label for="spPosCustomerSel">Associate Customer Account (Optional)</label>
                    <select id="spPosCustomerSel" class="cp-select">
                      <option value="">Walk-In Guest Buyer</option>
                      ${customers
                        .map(
                          (c) =>
                            `<option value="${escapeHtml(c.dbId || "")}" ${
                              posSelectedCustomerDbId === (c.dbId || "")
                                ? "selected"
                                : ""
                            }>${escapeHtml(c.fullName)} (${escapeHtml(
                              c.customerCode
                            )})</option>`
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="cp-field cp-col-span-2">
                    <label for="spPosBuyerName">Buyer Name <span class="cp-req">*</span></label>
                    <input type="text" id="spPosBuyerName" class="cp-input" value="${escapeHtml(
                      posBuyerName
                    )}" placeholder="Enter buyer name" />
                  </div>
                  <div class="cp-field cp-col-span-2">
                    <label for="spPosProductSel">Product (Live Product Catalog)</label>
                    <select id="spPosProductSel" class="cp-select">
                      ${availableItems
                        .map(
                          (i) =>
                            `<option value="${escapeHtml(i.dbId || "")}" ${
                              i.dbId === posSelectedInvDbId ? "selected" : ""
                            }>${escapeHtml(i.itemName)} (${escapeHtml(
                              i.id
                            )}) — ${formatPeso(i.unitPrice)} (${i.qty} in stock)</option>`
                        )
                        .join("")}
                    </select>
                  </div>
                  ${
                    sizeEntries.length > 0
                      ? `<div class="cp-field">
                          <label for="spPosSizeSel">Size</label>
                          <select id="spPosSizeSel" class="cp-select">
                            ${sizeEntries
                              .map(
                                ([sz, q]) =>
                                  `<option value="${escapeHtml(sz)}" ${
                                    posSelectedSize === sz ? "selected" : ""
                                  }>${escapeHtml(sz)} (${q} left)</option>`
                              )
                              .join("")}
                          </select>
                        </div>`
                      : ""
                  }
                  <div class="cp-field">
                    <label for="spPosQtyIn">Quantity (Max ${maxStock})</label>
                    <input type="number" id="spPosQtyIn" min="1" max="${maxStock}" class="cp-input" value="${safeQty}" />
                  </div>
                  <div class="cp-field">
                    <label for="spPosDiscountSel">Discount Percentage</label>
                    <select id="spPosDiscountSel" class="cp-select" ${
                      perms.canApplyDiscounts ? "" : "disabled"
                    }>
                      ${renderDiscountOptionsHtml(posDiscountPct)}
                    </select>
                  </div>
                  <div class="cp-field">
                    <label for="spPosPayMethodSel">Payment Method</label>
                    <select id="spPosPayMethodSel" class="cp-select">
                      ${(["Cash", "GCash", "Bank Transfer", "Maya"] as PaymentMethod[])
                        .map(
                          (m) =>
                            `<option value="${m}" ${
                              posPayMethod === m ? "selected" : ""
                            }>${m}</option>`
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="cp-field cp-col-span-2">
                    <label for="spPosPayRefIn">Payment Reference # (Optional for GCash/Bank/Maya)</label>
                    <input type="text" id="spPosPayRefIn" class="cp-input" value="${escapeHtml(
                      posPayRef
                    )}" placeholder="Optional reference number" />
                  </div>
                </div>

                <div class="cp-breakdown-grid">
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Original Subtotal</span>
                    <span class="cp-breakdown-value">${formatPeso(gross)}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Discount (${posDiscountPct}%)</span>
                    <span class="cp-breakdown-value" style="color:var(--green-text);">- ${formatPeso(
                      discAmt
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row is-highlight" style="grid-column:span 2;">
                    <span class="cp-breakdown-label">Total Amount Paid</span>
                    <span class="cp-breakdown-value" style="color:var(--brand-red);font-size:1.05rem;">${formatPeso(
                      netTotal
                    )}</span>
                  </div>
                </div>

                <div class="cp-form-footer">
                  <button type="submit" class="cp-btn cp-btn-primary" id="spPosRecordBtn">Record POS Sale &amp; Print Receipt</button>
                </div>
              </form>`
        }
      </section>

      <section class="cp-panel cp-primary-panel">
        <div class="cp-panel-header">
          <div class="cp-panel-title-wrap">
            ${renderPesoPaymentIcon("green", "md")}
            <div>
              <h2 class="cp-panel-title">Recent POS Transactions</h2>
              <p class="cp-panel-subtitle">Live sales ledger synced with Supabase</p>
            </div>
          </div>
        </div>
        <div class="cp-table-wrap">
          <table class="cp-table">
            <thead>
              <tr>
                <th>OR #</th>
                <th>Customer &amp; Item</th>
                <th>Paid</th>
              </tr>
            </thead>
            <tbody>
              ${
                salesTransactions.length === 0
                  ? `<tr><td colspan="3" class="cp-table-empty-cell">No sales recorded yet.</td></tr>`
                  : salesTransactions
                      .slice(0, 10)
                      .map(
                        (t) => `
                      <tr>
                        <td><strong>${escapeHtml(t.orNumber)}</strong><div class="cp-muted-sm">${escapeHtml(
                          formatDateReadable(t.isoDate)
                        )}</div></td>
                        <td><strong>${escapeHtml(t.clientName)}</strong><div class="cp-muted-sm">${escapeHtml(
                          t.particulars
                        )} (${t.qty})</div></td>
                        <td style="font-weight:700;color:var(--green-text);">${formatPeso(
                          t.amountPaid
                        )}</td>
                      </tr>`
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  root
    .querySelector<HTMLSelectElement>("#spPosCustomerSel")
    ?.addEventListener("change", (e) => {
      posSelectedCustomerDbId = (e.target as HTMLSelectElement).value;
      const match = customers.find((c) => c.dbId === posSelectedCustomerDbId);
      if (match) posBuyerName = match.fullName;
      renderPosTab();
    });
  root
    .querySelector<HTMLInputElement>("#spPosBuyerName")
    ?.addEventListener("input", (e) => {
      posBuyerName = (e.target as HTMLInputElement).value;
    });
  root
    .querySelector<HTMLSelectElement>("#spPosProductSel")
    ?.addEventListener("change", (e) => {
      posSelectedInvDbId = (e.target as HTMLSelectElement).value;
      posSelectedSize = "";
      posQty = 1;
      renderPosTab();
    });
  root
    .querySelector<HTMLSelectElement>("#spPosSizeSel")
    ?.addEventListener("change", (e) => {
      posSelectedSize = (e.target as HTMLSelectElement).value;
      posQty = 1;
      renderPosTab();
    });
  root
    .querySelector<HTMLInputElement>("#spPosQtyIn")
    ?.addEventListener("change", (e) => {
      posQty = Math.max(1, Math.floor(Number((e.target as HTMLInputElement).value) || 1));
      renderPosTab();
    });
  root
    .querySelector<HTMLSelectElement>("#spPosDiscountSel")
    ?.addEventListener("change", (e) => {
      posDiscountPct = Number((e.target as HTMLSelectElement).value || 0);
      renderPosTab();
    });
  root
    .querySelector<HTMLSelectElement>("#spPosPayMethodSel")
    ?.addEventListener("change", (e) => {
      posPayMethod = (e.target as HTMLSelectElement).value as PaymentMethod;
    });
  root
    .querySelector<HTMLInputElement>("#spPosPayRefIn")
    ?.addEventListener("input", (e) => {
      posPayRef = (e.target as HTMLInputElement).value;
    });

  root
    .querySelector<HTMLFormElement>("#spPosSaleForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeItem?.dbId) return;
      if (posBuyerName.trim().length < 2) {
        showToast("Please enter the buyer's name.", "error");
        return;
      }
      const btn = root.querySelector<HTMLButtonElement>("#spPosRecordBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Processing Sale...";
      }
      const res = await staffRecordWalkInStockSaleAsync({
        inventoryItemDbId: activeItem.dbId,
        clientName: posBuyerName,
        qty: safeQty,
        paymentMethod: posPayMethod,
        referenceNumber: posPayRef.trim() || null,
        sizeCode: posSelectedSize || null,
        discountPercentage: perms.canApplyDiscounts ? posDiscountPct : 0,
        customerDbId: posSelectedCustomerDbId || null,
      });
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Record POS Sale & Print Receipt";
      }
      if (!res.success) {
        showToast(res.error || "Unable to complete POS sale.", "error");
        return;
      }

      const recData = {
        title: "Official POS Sales Receipt",
        receiptNo: res.orNumber || res.logNo || "POS-SALE",
        orderCode: activeItem.id,
        customerName: posBuyerName.trim(),
        itemSummary: `${activeItem.itemName}${
          posSelectedSize ? ` (Size ${posSelectedSize})` : ""
        }`,
        qtyLabel: `${safeQty} pcs`,
        subtotal: res.grossAmount ?? gross,
        discountPct: res.discountPercentage ?? posDiscountPct,
        discountAmt: res.discountAmount ?? discAmt,
        totalDue: res.totalAmount ?? netTotal,
        amountPaid: res.totalAmount ?? netTotal,
        remainingBalance: 0,
        paymentMethod: posPayMethod,
        paymentStatus: "Fully Paid",
      };

      posBuyerName = "";
      posSelectedCustomerDbId = "";
      posQty = 1;
      posDiscountPct = 0;
      posPayRef = "";
      await refreshAllStaffDataAsync();
      showToast(`POS sale recorded (${recData.receiptNo})!`, "success");
      openReceiptModal(recData);
    });
}

// ============================================================================
// 5. PAYMENT MANAGEMENT (Record Payments + Apply Authorized Discount %)
// ============================================================================

function renderPaymentsTab(): void {
  const root = document.getElementById("spViewPayments");
  if (!root) return;

  const nonCancelled = customOrders.filter((o) => o.stage !== "Cancelled");
  const filtered = nonCancelled.filter((o) => {
    const status =
      o.paymentStatus ||
      (o.amountPaid <= 0
        ? "Unpaid"
        : (o.remainingBalance ?? Math.max(0, o.totalAmount - o.amountPaid)) <= 0
        ? "Fully Paid"
        : "Partially Paid");
    return paymentFilter === "ALL" || status === paymentFilter;
  });

  if (
    nonCancelled.length > 0 &&
    !nonCancelled.some((o) => o.dbId === selectedPaymentOrderDbId)
  ) {
    selectedPaymentOrderDbId =
      nonCancelled.find(
        (o) =>
          (o.remainingBalance ?? Math.max(0, o.totalAmount - o.amountPaid)) > 0
      )?.dbId ||
      nonCancelled[0].dbId ||
      "";
  }

  const focusOrder =
    nonCancelled.find((o) => o.dbId === selectedPaymentOrderDbId) || null;
  const focusSub = focusOrder
    ? focusOrder.orderSubtotal ??
      focusOrder.totalAmount + (focusOrder.discountAmount || 0)
    : 0;
  const focusRem = focusOrder
    ? focusOrder.remainingBalance ??
      Math.max(0, focusOrder.totalAmount - focusOrder.amountPaid)
    : 0;

  root.innerHTML = `
    <div class="sp-two-col">
      <section class="cp-panel cp-primary-panel is-focused-panel">
        <div class="cp-panel-header">
          <div class="cp-panel-title-wrap">
            ${renderPesoPaymentIcon("green", "md")}
            <div>
              <h2 class="cp-panel-title">Order Payment &amp; Balance Monitor</h2>
              <p class="cp-panel-subtitle">Click an order to record initial/subsequent payments or apply an Owner-authorized discount</p>
            </div>
          </div>
        </div>

        <div class="cp-filter-pills" style="margin-bottom:0.85rem;">
          ${(["ALL", "Unpaid", "Partially Paid", "Fully Paid"] as const)
            .map(
              (f) =>
                `<button type="button" class="cp-filter-pill ${
                  paymentFilter === f ? "is-active" : ""
                }" data-sp-pay-filter="${f}">${f}</button>`
            )
            .join("")}
        </div>

        <div class="cp-table-wrap">
          <table class="cp-table">
            <thead>
              <tr>
                <th>Order #</th>
                <th>Customer</th>
                <th>Subtotal / Discount</th>
                <th>Total Due</th>
                <th>Paid / Balance</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${
                filtered.length === 0
                  ? `<tr><td colspan="7" class="cp-table-empty-cell">No orders match this payment status filter.</td></tr>`
                  : filtered
                      .map((o) => {
                        const sub =
                          o.orderSubtotal ??
                          o.totalAmount + (o.discountAmount || 0);
                        const rem =
                          o.remainingBalance ??
                          Math.max(0, o.totalAmount - o.amountPaid);
                        const st =
                          o.paymentStatus ||
                          (o.amountPaid <= 0
                            ? "Unpaid"
                            : rem <= 0
                            ? "Fully Paid"
                            : "Partially Paid");
                        return `
                        <tr style="${
                          o.dbId === selectedPaymentOrderDbId
                            ? "background:var(--brand-red-soft);"
                            : ""
                        }">
                          <td><strong>${escapeHtml(o.id)}</strong></td>
                          <td><strong>${escapeHtml(
                            o.clientName
                          )}</strong><div class="cp-muted-sm">${escapeHtml(
                          o.sublimationType
                        )}</div></td>
                          <td>${formatPeso(sub)}<div class="cp-muted-sm">Disc: ${
                          o.discountPercentage || 0
                        }% (-${formatPeso(o.discountAmount || 0)})</div></td>
                          <td style="font-weight:700;">${formatPeso(
                            o.totalAmount
                          )}</td>
                          <td>
                            <div style="color:var(--green-text);font-weight:700;">Paid: ${formatPeso(
                              o.amountPaid
                            )}</div>
                            <div style="color:${
                              rem > 0 ? "var(--brand-red)" : "var(--green-text)"
                            };font-weight:700;">Bal: ${formatPeso(rem)}</div>
                          </td>
                          <td><span class="cp-status-pill ${getStatusClass(
                            st
                          )}">${escapeHtml(st)}</span></td>
                          <td>
                            <button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-sp-select-pay="${escapeHtml(
                              o.dbId || ""
                            )}">Manage</button>
                          </td>
                        </tr>`;
                      })
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </section>

      <section class="cp-panel cp-primary-panel">
        <div class="cp-panel-header">
          <div class="cp-panel-title-wrap">
            ${renderPesoPaymentIcon("red", "md")}
            <div>
              <h2 class="cp-panel-title">Payment &amp; Discount Action</h2>
              <p class="cp-panel-subtitle">${
                focusOrder
                  ? `${focusOrder.id} — ${focusOrder.clientName}`
                  : "Select an order from the left"
              }</p>
            </div>
          </div>
        </div>

        ${
          !focusOrder
            ? `<div class="cp-placeholder-box">Select an order to apply an authorized discount or record a payment.</div>`
            : `<div class="cp-form-stack">
                <div class="cp-breakdown-grid">
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Original Subtotal</span>
                    <span class="cp-breakdown-value">${formatPeso(focusSub)}</span>
                  </div>
                  <div class="cp-breakdown-row">
                    <span class="cp-breakdown-label">Discount (${
                      focusOrder.discountPercentage || 0
                    }%)</span>
                    <span class="cp-breakdown-value" style="color:var(--green-text);">- ${formatPeso(
                      focusOrder.discountAmount || 0
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row is-highlight">
                    <span class="cp-breakdown-label">Total Amount Due</span>
                    <span class="cp-breakdown-value">${formatPeso(
                      focusOrder.totalAmount
                    )}</span>
                  </div>
                  <div class="cp-breakdown-row is-highlight">
                    <span class="cp-breakdown-label">Remaining Balance</span>
                    <span class="cp-breakdown-value" style="color:${
                      focusRem > 0 ? "var(--brand-red)" : "var(--green-text)"
                    };">${formatPeso(focusRem)}</span>
                  </div>
                </div>

                <!-- Authorized Discount Dropdown -->
                <div class="cp-form-section-title">Apply Authorized Discount</div>
                <div style="display:flex;gap:0.5rem;align-items:flex-end;">
                  <div class="cp-field" style="flex:1;">
                    <label for="spPayDiscountSel">Discount Percentage</label>
                    <select id="spPayDiscountSel" class="cp-select" ${
                      perms.canApplyDiscounts ? "" : "disabled"
                    }>
                      ${renderDiscountOptionsHtml(
                        focusOrder.discountPercentage || 0
                      )}
                    </select>
                  </div>
                  <button type="button" id="spApplyDiscountBtn" class="cp-btn cp-btn-outline" ${
                    perms.canApplyDiscounts ? "" : "disabled"
                  }>Apply Discount</button>
                </div>

                <!-- Record Initial / Subsequent Payment -->
                <form id="spRecordPaymentForm" class="cp-form-stack" style="margin-top:0.4rem;">
                  <div class="cp-form-section-title">Record Initial or Subsequent Payment</div>
                  ${
                    focusRem <= 0
                      ? `<div class="cp-placeholder-box" style="color:var(--green-text);border-color:#a7f3d0;">
                          This order is Fully Paid — no remaining balance due.
                        </div>`
                      : `<div class="cp-form-grid">
                          <div class="cp-field">
                            <label for="spPayAmtIn">Amount Paid (₱) <span class="cp-req">*</span></label>
                            <input type="number" id="spPayAmtIn" min="1" max="${focusRem}" step="0.01" class="cp-input" value="${focusRem}" />
                          </div>
                          <div class="cp-field">
                            <label for="spPayMethodSel">Payment Method</label>
                            <select id="spPayMethodSel" class="cp-select">
                              <option value="Cash">Cash</option>
                              <option value="GCash">GCash</option>
                              <option value="Bank Transfer">Bank Transfer</option>
                              <option value="Maya">Maya</option>
                            </select>
                          </div>
                          <div class="cp-field">
                            <label for="spPayDateIn">Payment Date</label>
                            <input type="date" id="spPayDateIn" class="cp-input" value="${getTodayIsoDate()}" />
                          </div>
                          <div class="cp-field">
                            <label for="spPayRefIn">Reference Number</label>
                            <input type="text" id="spPayRefIn" class="cp-input" placeholder="Optional reference #" />
                          </div>
                          <div class="cp-field cp-col-span-2">
                            <label for="spPayRemarksIn">Remarks</label>
                            <input type="text" id="spPayRemarksIn" class="cp-input" placeholder="e.g., 50% downpayment or final balance" />
                          </div>
                        </div>
                        <button type="submit" id="spRecordPayBtn" class="cp-btn cp-btn-primary">Confirm &amp; Record Payment</button>`
                  }
                </form>
              </div>`
        }
      </section>
    </div>
  `;

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-pay-filter]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        paymentFilter = (btn.getAttribute("data-sp-pay-filter") ||
          "ALL") as typeof paymentFilter;
        renderPaymentsTab();
      });
    });

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-select-pay]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedPaymentOrderDbId = btn.getAttribute("data-sp-select-pay") || "";
        renderPaymentsTab();
      });
    });

  root
    .querySelector("#spApplyDiscountBtn")
    ?.addEventListener("click", async () => {
      if (!focusOrder?.dbId || !perms.canApplyDiscounts) return;
      const pct = Number(
        root.querySelector<HTMLSelectElement>("#spPayDiscountSel")?.value || 0
      );
      const btn = root.querySelector<HTMLButtonElement>("#spApplyDiscountBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Applying...";
      }
      const res = await staffApplyAuthorizedDiscountAsync(focusOrder.dbId, pct);
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Apply Discount";
      }
      if (!res.success) {
        showToast(res.error || "Unable to apply authorized discount.", "error");
        return;
      }
      await refreshAllStaffDataAsync();
      showToast(
        `Applied ${pct}% authorized discount to Order ${focusOrder.id}.`,
        "success"
      );
    });

  root
    .querySelector<HTMLFormElement>("#spRecordPaymentForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!focusOrder?.dbId || !perms.canVerifyPayments) return;
      const amt = Number(
        root.querySelector<HTMLInputElement>("#spPayAmtIn")?.value || 0
      );
      const method = (root.querySelector<HTMLSelectElement>("#spPayMethodSel")
        ?.value || "Cash") as PaymentMethod;
      const payDate =
        root.querySelector<HTMLInputElement>("#spPayDateIn")?.value ||
        getTodayIsoDate();
      const refNum =
        root.querySelector<HTMLInputElement>("#spPayRefIn")?.value.trim() ||
        null;
      const remarks =
        root.querySelector<HTMLInputElement>("#spPayRemarksIn")?.value.trim() ||
        "";

      if (!Number.isFinite(amt) || amt <= 0) {
        showToast("Enter a payment amount greater than ₱0.", "error");
        return;
      }
      if (amt > focusRem + 0.01) {
        showToast(
          `Payment cannot exceed the remaining balance (${formatPeso(focusRem)}).`,
          "error"
        );
        return;
      }

      const btn = root.querySelector<HTMLButtonElement>("#spRecordPayBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Recording...";
      }
      const res = await staffRecordOrderPaymentAsync({
        orderDbId: focusOrder.dbId,
        amount: amt,
        paymentMethod: method,
        referenceNumber: refNum,
        paymentDate: payDate,
        remarks,
      });
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Confirm & Record Payment";
      }
      if (!res.success) {
        showToast(res.error || "Unable to record payment.", "error");
        return;
      }

      await refreshAllStaffDataAsync();
      showToast(
        `Recorded ${formatPeso(amt)} payment for Order ${focusOrder.id}!`,
        "success"
      );
      openReceiptModal({
        title: "Official Payment Receipt",
        receiptNo: res.orNumber || res.logNo || `PAY-${focusOrder.id}`,
        orderCode: focusOrder.id,
        customerName: focusOrder.clientName,
        itemSummary: focusOrder.sublimationType,
        qtyLabel: `${focusOrder.totalQty} pcs`,
        subtotal: focusSub,
        discountPct: focusOrder.discountPercentage || 0,
        discountAmt: focusOrder.discountAmount || 0,
        totalDue: focusOrder.totalAmount,
        amountPaid: res.amountPaid ?? focusOrder.amountPaid + amt,
        remainingBalance: res.balanceRemaining ?? Math.max(0, focusRem - amt),
        paymentMethod: method,
        paymentStatus: res.paymentStatus || "Partially Paid",
        dateLabel: formatDateReadable(payDate),
      });
    });
}

// ============================================================================
// 6. PRODUCT CATALOG & INVENTORY (Stock Monitoring + Restock)
// ============================================================================

function openStaffRestockModal(item: InventoryItem): void {
  const existingSizes = sortSizeCodes([
    ...STANDARD_SIZES,
    ...Object.keys(item.sizeBreakdown || {}),
  ]);

  const html = `
    <form id="spRestockForm" class="cp-form-stack">
      <div class="cp-size-matrix-grid">
        ${existingSizes
          .map(
            (sz) => `
          <div class="cp-size-cell">
            <span class="cp-size-cell-label">${escapeHtml(sz)} (${
              item.sizeBreakdown?.[sz] || 0
            })</span>
            <input type="number" min="0" max="9999" data-sp-restock-sz="${escapeHtml(
              sz
            )}" value="0" />
          </div>`
          )
          .join("")}
      </div>
      <div class="cp-field">
        <label for="spRestockReason">Restock Note</label>
        <input type="text" id="spRestockReason" class="cp-input" value="Staff inventory restock" />
      </div>
      <div class="cp-form-footer">
        <button type="submit" id="spRestockSubmitBtn" class="cp-btn cp-btn-primary">Add Stock</button>
        <button type="button" id="spRestockCancelBtn" class="cp-btn cp-btn-dark">Cancel</button>
      </div>
    </form>
  `;

  const body = openModal(
    `Restock ${item.itemName}`,
    `${item.id} • Current Total Stock: ${item.qty} pcs`,
    html
  );
  body
    ?.querySelector("#spRestockCancelBtn")
    ?.addEventListener("click", closeModal);
  body
    ?.querySelector<HTMLFormElement>("#spRestockForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!item.dbId) return;
      const sizeQuantities: Record<string, number> = {};
      let added = 0;
      body
        .querySelectorAll<HTMLInputElement>("[data-sp-restock-sz]")
        .forEach((inp) => {
          const sz = inp.getAttribute("data-sp-restock-sz") || "";
          const n = Math.max(0, Math.floor(Number(inp.value) || 0));
          if (sz && n > 0) {
            sizeQuantities[sz] = n;
            added += n;
          }
        });
      if (added <= 0) {
        showToast("Enter at least 1 unit to restock.", "error");
        return;
      }
      const reason =
        body.querySelector<HTMLInputElement>("#spRestockReason")?.value.trim() ||
        "Staff restock";
      const btn = body.querySelector<HTMLButtonElement>("#spRestockSubmitBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Updating...";
      }
      const res = await staffRestockInventoryItemAsync({
        inventoryItemDbId: item.dbId,
        sizeQuantities,
        reason,
      });
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Add Stock";
      }
      if (!res.success) {
        showToast(res.error || "Unable to restock item.", "error");
        return;
      }
      closeModal();
      await refreshAllStaffDataAsync();
      showToast(
        `Restocked ${item.itemName} (+${added} pcs, new total: ${res.newQty} pcs).`,
        "success"
      );
    });
}

function renderInventoryTab(): void {
  const root = document.getElementById("spViewInventory");
  if (!root) return;

  const q = invSearch.trim().toLowerCase();
  const filtered = inventoryItems.filter((i) => {
    if (!q) return true;
    return [i.itemName, i.id, i.productSubcategory || "", i.colorInfo || ""]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  root.innerHTML = `
    <section class="cp-panel cp-primary-panel is-focused-panel">
      <div class="cp-panel-header">
        <div class="cp-panel-title-wrap">
          ${renderStackedJerseysIcon("red", "md")}
          <div>
            <h2 class="cp-panel-title">Product Catalog &amp; Finished Goods Inventory</h2>
            <p class="cp-panel-subtitle">Centralized product records shared across Customer, Staff, Owner, Custom Order, and POS modules</p>
          </div>
        </div>
      </div>

      <div class="cp-toolbar">
        ${renderSearchBoxHtml({
          id: "spInvSearch",
          value: invSearch,
          placeholder: "Search by product name, SKU, category, or colorway...",
        })}
      </div>

      <div class="cp-table-wrap">
        <table class="cp-table">
          <thead>
            <tr>
              <th>Product &amp; SKU</th>
              <th>Category &amp; Colorway</th>
              <th>Sizes In Stock</th>
              <th>Unit Price</th>
              <th>Total Stock</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              filtered.length === 0
                ? `<tr><td colspan="7" class="cp-table-empty-cell">No catalog items found.</td></tr>`
                : filtered
                    .map((item) => {
                      const szList = Object.entries(item.sizeBreakdown || {})
                        .filter(([, q]) => q > 0)
                        .map(
                          ([sz, q]) =>
                            `<span class="cp-size-pill">${escapeHtml(
                              sz
                            )}: ${q}</span>`
                        )
                        .join("");
                      return `
                      <tr>
                        <td><strong>${escapeHtml(
                          item.itemName
                        )}</strong><div class="cp-muted-sm">${escapeHtml(
                        item.id
                      )}</div></td>
                        <td>${escapeHtml(
                          item.productSubcategory || "Stock Apparel"
                        )}<div class="cp-muted-sm">${escapeHtml(
                        item.colorInfo || "Standard"
                      )}</div></td>
                        <td><div class="cp-size-pills">${
                          szList || `<span class="cp-muted-sm">—</span>`
                        }</div></td>
                        <td style="font-weight:700;color:var(--brand-red);">${formatPeso(
                          item.unitPrice
                        )}</td>
                        <td style="font-weight:700;">${item.qty} pcs</td>
                        <td><span class="cp-status-pill ${getStatusClass(
                          item.status
                        )}">${escapeHtml(item.status)}</span></td>
                        <td>
                          ${
                            perms.canManageInventory
                              ? `<button type="button" class="cp-btn cp-btn-outline cp-btn-sm" data-sp-restock="${escapeHtml(
                                  item.dbId || ""
                                )}">+ Restock</button>`
                              : `<span class="cp-muted-sm">View Only</span>`
                          }
                        </td>
                      </tr>`;
                    })
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  const searchIn = root.querySelector<HTMLInputElement>("#spInvSearch");
  searchIn?.addEventListener("input", () => {
    invSearch = searchIn.value;
    renderInventoryTab();
    const refocused = document.getElementById(
      "spInvSearch"
    ) as HTMLInputElement | null;
    if (refocused) {
      refocused.focus();
      refocused.setSelectionRange(refocused.value.length, refocused.value.length);
    }
  });

  root
    .querySelectorAll<HTMLButtonElement>("[data-sp-restock]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const dbId = btn.getAttribute("data-sp-restock");
        const found = inventoryItems.find((i) => i.dbId === dbId);
        if (found) openStaffRestockModal(found);
      });
    });
}

// ============================================================================
// SHELL BOOTSTRAP & ROLE GUARD
// ============================================================================

async function handleSignOut(): Promise<void> {
  if (!window.confirm("Sign out of the Staff Operations Portal?")) return;
  isSigningOut = true;
  unsubscribeRealtime?.();
  await signOutOwnerAsync();
  window.location.replace("./index.html");
}

function initShell(): void {
  document.getElementById("spBrandHomeBtn")?.addEventListener("click", () => {
    navigateToTab("overview");
  });
  document.getElementById("spRefreshBtn")?.addEventListener("click", () => {
    void refreshAllStaffDataAsync().then(() =>
      showToast("Staff workspace synchronized with Supabase.", "success")
    );
  });
  document.getElementById("spThemeToggleBtn")?.addEventListener("click", () => {
    const cur =
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : "light";
    applyTheme(cur === "dark" ? "light" : "dark", true);
  });
  document.getElementById("spSignOutBtn")?.addEventListener("click", () => {
    void handleSignOut();
  });

  document
    .querySelectorAll<HTMLButtonElement>("[data-sp-tab]")
    .forEach((btn) => {
      const tab = btn.getAttribute("data-sp-tab") as StaffTabId | null;
      const reqPerm = btn.getAttribute("data-sp-perm") as
        | keyof StaffPermissionsSession
        | null;
      if (reqPerm && !perms[reqPerm]) {
        btn.hidden = true;
        return;
      }
      btn.addEventListener("click", () => {
        if (tab) navigateToTab(tab);
      });
    });

  document
    .getElementById("spCloseModalBtn")
    ?.addEventListener("click", closeModal);
  document.getElementById("spModal")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "spModal") closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });
}

async function initStaffPortal(): Promise<void> {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    applyTheme(saved === "dark" ? "dark" : "light", false);
  } catch {
    applyTheme("light", false);
  }

  const session = isSupabaseConfigured()
    ? await hydrateOwnerSessionAsync()
    : getOwnerSession();

  if (!session) {
    window.location.replace("./index.html?tab=staff");
    return;
  }
  if (!isStaffSession(session)) {
    window.location.replace(
      isCustomerSession(session) ? "./customer.html" : "./dashboard.html"
    );
    return;
  }

  staffSession = session;
  if (session.staffPermissions) {
    perms = { ...session.staffPermissions };
  }

  const nameEl = document.getElementById("spStaffName");
  const roleEl = document.getElementById("spStaffRoleBadge");
  const initEl = document.getElementById("spProfileInitials");
  if (nameEl) nameEl.textContent = session.ownerName;
  if (roleEl) {
    roleEl.textContent = `${session.positionTitle || "Store Staff"}${
      session.staffCode ? ` • ${session.staffCode}` : ""
    }`;
  }
  if (initEl) initEl.textContent = getInitials(session.ownerName);

  if (isSupabaseConfigured() && supabase) {
    supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" && !isSigningOut) {
        unsubscribeRealtime?.();
        clearOwnerSession();
        window.location.replace("./index.html?tab=staff");
      }
    });
  }

  initShell();
  await refreshAllStaffDataAsync();
  unsubscribeRealtime?.();
  unsubscribeRealtime = subscribeToStaffPortalRealtime(() => {
    void refreshAllStaffDataAsync();
  });
  window.addEventListener("pagehide", () => {
    unsubscribeRealtime?.();
    unsubscribeRealtime = null;
  });
  navigateToTab("overview");
}

void initStaffPortal();
