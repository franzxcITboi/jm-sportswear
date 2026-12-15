// ============================================================================
// JM MAKER SPORTSWEAR — OWNER DASHBOARD: CUSTOMER PORTAL MANAGEMENT MODULE
// Integrates Live Supabase Registered Customer Account Records & Incoming
// Customer Custom Order Requests inside the Owner Dashboard, allowing the Owner
// to quote, update 10-stage order/delivery statuses, preview private attachments,
// and convert requests into POS Custom Orders linked in PostgreSQL.
// ============================================================================

import { DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES } from "../config/constants";
import { isSupabaseConfigured } from "../lib/supabaseClient";
import { getOwnerSession } from "../services/authService";
import {
  ownerFetchCustomerPortalAdminDataAsync,
  ownerLinkRequestToOrderInSupabaseAsync,
  ownerUpdateOrderRequestInSupabaseAsync,
  subscribeToOwnerCustomerPortalRealtime,
} from "../services/customerPortalService";
import {
  flushSupabaseStateSync,
  getAuthorizedDiscountPercentagesFromSupabase,
} from "../services/supabaseRepository";
import {
  appendAuditLog,
  findOrCreateCustomer,
  saveSystemState,
} from "../store/systemStore";
import {
  CUSTOMER_ORDER_STATUSES,
  type CustomerOrderRequest,
  type CustomerOrderRequestStatus,
  type CustomerProfile,
} from "../types/customer.types";
import type { CustomOrder } from "../types/system.types";
import {
  computeOrderPaymentStatus,
  computeRemainingBalance,
} from "../utils/calculations";
import { escapeHtml } from "../utils/dom";
import { formatLogbookDateNow, formatPeso } from "../utils/formatters";
import {
  renderJerseyOrderIcon,
  renderPesoPaymentIcon,
  renderStackedJerseysIcon,
  renderStaffProfileIcon,
} from "../utils/icons";
import type { ModuleContext } from "./moduleTypes";

let activeCustomerPortalUnsubscribe: (() => void) | null = null;

export function initCustomerPortalAdminModule(ctx: ModuleContext): {
  render: () => void;
  destroy: () => void;
} {
  const container = document.getElementById("customerPortalPageContent");
  let expandedRequestId: string | null = null;
  let requests: CustomerOrderRequest[] = [];
  let registeredCustomers: CustomerProfile[] = [];
  let authorizedDiscounts: number[] = [
    ...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES,
  ];
  let isLoadingRemote = false;
  let hasLoadedOnce = false;
  let isDestroyed = false;

  async function syncFromSupabaseAsync(): Promise<void> {
    if (!isSupabaseConfigured() || isLoadingRemote || isDestroyed) return;
    isLoadingRemote = true;
    try {
      const [data, discounts] = await Promise.all([
        ownerFetchCustomerPortalAdminDataAsync(),
        getAuthorizedDiscountPercentagesFromSupabase(),
      ]);
      if (isDestroyed) return;
      requests = data.requests;
      registeredCustomers = data.registeredCustomers;
      authorizedDiscounts = discounts;
      hasLoadedOnce = true;
      renderMarkup();
    } catch (err) {
      console.error("[CustomerPortalAdmin] Failed to sync from Supabase:", err);
    } finally {
      isLoadingRemote = false;
    }
  }

  function cleanupRealtimeSubscription(): void {
    if (activeCustomerPortalUnsubscribe) {
      activeCustomerPortalUnsubscribe();
      activeCustomerPortalUnsubscribe = null;
    }
  }

  cleanupRealtimeSubscription();
  if (isSupabaseConfigured()) {
    activeCustomerPortalUnsubscribe = subscribeToOwnerCustomerPortalRealtime(
      () => {
        if (!isDestroyed) {
          void syncFromSupabaseAsync();
        }
      }
    );
  }

  const handlePageHide = (): void => {
    cleanupRealtimeSubscription();
  };
  window.addEventListener("pagehide", handlePageHide);

  function destroy(): void {
    isDestroyed = true;
    window.removeEventListener("pagehide", handlePageHide);
    cleanupRealtimeSubscription();
  }

  function render(): void {
    if (!container || isDestroyed) return;
    renderMarkup();
    if (isSupabaseConfigured() && !hasLoadedOnce) {
      void syncFromSupabaseAsync();
    }
  }

  function renderMarkup(): void {
    if (!container) return;

    const sysCustomers = ctx.state.customers || [];
    const seenCodes = new Set(registeredCustomers.map((p) => p.customerCode));

    const mergedCustomers = [
      ...registeredCustomers.map((p) => ({
        code: p.customerCode,
        fullName: p.fullName,
        age: p.age,
        address: p.completeAddress,
        phone: p.phoneNumber || p.email,
        company: p.companyName,
        source: p.isVerified
          ? "Customer Portal (Verified)"
          : "Customer Portal (Pending OTP)",
        requestCount: requests.filter((r) => r.customerId === p.id).length,
      })),
      ...sysCustomers
        .filter((c) => !seenCodes.has(c.customerCode || c.id))
        .map((c) => ({
          code: c.customerCode || c.id,
          fullName: c.fullName,
          age: c.age ?? null,
          address: c.address || "",
          phone: c.contactNumber || "",
          company: c.organization || "",
          source: "POS Walk-In",
          requestCount: 0,
        })),
    ];

    const pendingQuoteCount = requests.filter(
      (r) => r.status === "Submitted" || r.status === "Under Review"
    ).length;
    const stockCount = (ctx.state.inventory || []).filter(
      (i) => i.category === "Stock Apparel"
    ).length;

    container.innerHTML = `
      <div class="dashboard-section-stack">
        <div class="kpi-grid-4">
          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">Customer Accounts</span>
              ${renderStaffProfileIcon("red", "sm")}
            </div>
            <div class="kpi-value">${mergedCustomers.length}</div>
            <div class="kpi-sub">${registeredCustomers.length} registered in portal</div>
          </div>

          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">Custom Order Requests</span>
              ${renderJerseyOrderIcon("red", "sm")}
            </div>
            <div class="kpi-value">${requests.length}</div>
            <div class="kpi-sub">${pendingQuoteCount} awaiting review/quote</div>
          </div>

          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">Finished Goods Stock</span>
              ${renderStackedJerseysIcon("slate", "sm")}
            </div>
            <div class="kpi-value">${stockCount}</div>
            <div class="kpi-sub">Managed in Finished Goods</div>
          </div>

          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">Recorded Transactions</span>
              ${renderPesoPaymentIcon("green", "sm")}
            </div>
            <div class="kpi-value">${(ctx.state.salesLogbook || []).length}</div>
            <div class="kpi-sub">Synced to customer monitoring</div>
          </div>
        </div>

        <!-- Incoming Customer Custom Order Requests -->
        <section class="card">
          <div class="card-head">
            <div>
              <h2 class="card-title">Customer Custom Order Requests (${requests.length})</h2>
              <p class="card-subtitle">
                Quote requests, update 10-stage order &amp; delivery statuses, or convert into POS Custom Orders
              </p>
            </div>
            <button type="button" class="btn btn-light btn-sm" id="cpAdminRefreshBtn">
              Refresh
            </button>
          </div>

          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Reference #</th>
                  <th>Customer</th>
                  <th>Product &amp; Specs</th>
                  <th>Qty</th>
                  <th>Quotation</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${
                  !hasLoadedOnce && isLoadingRemote
                    ? `<tr>
                        <td colspan="7" style="text-align:center;padding:1.6rem;color:var(--text-muted);">
                          Loading customer order requests from Supabase...
                        </td>
                      </tr>`
                    : requests.length === 0
                      ? `<tr>
                          <td colspan="7" style="text-align:center;padding:1.6rem;color:var(--text-muted);">
                            No custom order requests submitted by customers yet.
                          </td>
                        </tr>`
                      : requests.map((req) => renderRequestRows(req)).join("")
                }
              </tbody>
            </table>
          </div>
        </section>

        <!-- Unified Customer Account Records -->
        <section class="card">
          <div class="card-head">
            <div>
              <h2 class="card-title">Customer Account Records (${mergedCustomers.length})</h2>
              <p class="card-subtitle">
                Registered Customer Portal accounts and existing POS customer records
              </p>
            </div>
          </div>

          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Customer Code</th>
                  <th>Full Name</th>
                  <th>Age</th>
                  <th>Complete Address</th>
                  <th>Phone / Contact</th>
                  <th>Source</th>
                  <th>Requests</th>
                </tr>
              </thead>
              <tbody>
                ${
                  mergedCustomers.length === 0
                    ? `<tr>
                        <td colspan="7" style="text-align:center;padding:1.5rem;color:var(--text-muted);">
                          No customer accounts recorded yet.
                        </td>
                      </tr>`
                    : mergedCustomers
                        .map(
                          (c) => `
                        <tr>
                          <td><strong>${escapeHtml(c.code)}</strong></td>
                          <td><strong>${escapeHtml(c.fullName)}</strong>${
                            c.company
                              ? `<div style="font-size:0.75rem;color:var(--text-muted);">${escapeHtml(
                                  c.company
                                )}</div>`
                              : ""
                          }</td>
                          <td>${c.age ?? "&mdash;"}</td>
                          <td>${escapeHtml(c.address || "—")}</td>
                          <td>${escapeHtml(c.phone || "—")}</td>
                          <td><span class="badge badge-neutral">${escapeHtml(
                            c.source
                          )}</span></td>
                          <td>${c.requestCount}</td>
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

    bindEvents();
  }

  function renderRequestRows(req: CustomerOrderRequest): string {
    const isExpanded = expandedRequestId === req.id;
    const posCode = req.linkedOrderCode || "";

    const mainRow = `
      <tr>
        <td>
          <strong>${escapeHtml(req.referenceCode)}</strong>
          ${
            posCode
              ? `<div style="font-size:0.74rem;color:var(--green-text);font-weight:700;">POS ${escapeHtml(
                  posCode
                )}</div>`
              : req.linkedOrderId
                ? `<div style="font-size:0.74rem;color:var(--green-text);font-weight:700;">Linked POS Order</div>`
                : ""
          }
        </td>
        <td>
          <strong>${escapeHtml(req.customerName)}</strong>
          <div style="font-size:0.75rem;color:var(--text-muted);">${escapeHtml(
            req.contactInfo
          )}</div>
        </td>
        <td>
          <strong>${escapeHtml(req.productDescription)}</strong>
          ${
            req.fabricBaseColor || req.fontColor || req.jerseyNumberColor
              ? `<div style="font-size:0.74rem;color:var(--text-muted);">Palette: Base <strong>${escapeHtml(
                  req.fabricBaseColor || "—"
                )}</strong> &bull; Font <strong>${escapeHtml(
                  req.fontColor || "—"
                )}</strong> &bull; No. <strong>${escapeHtml(
                  req.jerseyNumberColor || "—"
                )}</strong></div>`
              : req.colorOptions.length > 0
                ? `<div style="font-size:0.75rem;color:var(--text-muted);">Colors: ${escapeHtml(
                    req.colorOptions.join(" / ")
                  )}</div>`
                : ""
          }
          ${
            req.suggestedDesignChanges
              ? `<div style="font-size:0.74rem;color:var(--brand-red);">Design Change: ${escapeHtml(
                  req.suggestedDesignChanges
                )}${
                  req.suggestedDesignChangesNote
                    ? ` (${escapeHtml(req.suggestedDesignChangesNote)})`
                    : ""
                }</div>`
              : ""
          }
          ${
            req.designSpecOptions.length > 0
              ? `<div style="font-size:0.75rem;color:var(--text-muted);">Specs: ${escapeHtml(
                  req.designSpecOptions.join(", ")
                )}</div>`
              : ""
          }
        </td>
        <td><strong>${req.quantity}</strong> ${escapeHtml(req.unitOfMeasurement)}</td>
        <td>
          ${
            req.totalAmountDue > 0 || req.quotedAmount !== null
              ? `<strong>${formatPeso(
                  req.totalAmountDue > 0
                    ? req.totalAmountDue
                    : req.quotedAmount || 0
                )}</strong>${
                  req.discountPercentage > 0
                    ? `<div style="font-size:0.72rem;color:var(--green-text);">${req.discountPercentage}% disc (-${formatPeso(
                        req.discountAmount
                      )})</div>`
                    : ""
                }<div style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(
                  req.paymentStatus
                )}</div>`
              : `<span style="color:var(--text-muted);">Pending</span>`
          }
        </td>
        <td><span class="badge badge-neutral">${escapeHtml(req.status)}</span></td>
        <td>
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-light btn-sm" data-toggle-req="${escapeHtml(
              req.id
            )}">${isExpanded ? "Close" : "Manage"}</button>
            ${
              posCode
                ? `<button type="button" class="btn btn-light btn-sm" data-open-pos-order="${escapeHtml(
                    posCode
                  )}">Open POS</button>`
                : !req.linkedOrderId
                  ? `<button type="button" class="btn btn-red btn-sm" data-convert-req="${escapeHtml(
                      req.id
                    )}">Convert to POS</button>`
                  : ""
            }
          </div>
        </td>
      </tr>
    `;

    if (!isExpanded) return mainRow;

    const sizesSummary = Object.entries(req.sizeBreakdown || {})
      .filter(([, q]) => q > 0)
      .map(([s, q]) => `${s}: ${q}`)
      .join(", ");

    const editorRow = `
      <tr>
        <td colspan="7" style="background:var(--bg-subtle);padding:1rem 1.15rem;">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.75rem;margin-bottom:0.85rem;">
            <div class="field">
              <label>Order Status (10 Stages)</label>
              <select data-edit-status="${escapeHtml(req.id)}">
                ${CUSTOMER_ORDER_STATUSES.map(
                  (st) =>
                    `<option value="${escapeHtml(st)}" ${
                      req.status === st ? "selected" : ""
                    }>${escapeHtml(st)}</option>`
                ).join("")}
              </select>
            </div>
            <div class="field">
              <label>Order Subtotal / Quote (&#8369;)</label>
              <input type="number" min="0" step="0.01" data-edit-quote="${escapeHtml(
                req.id
              )}" value="${
      req.orderSubtotal > 0
        ? req.orderSubtotal
        : req.quotedAmount ?? ""
    }" placeholder="e.g., 8000" />
            </div>
            <div class="field">
              <label>Discount Percentage</label>
              <select data-edit-discount="${escapeHtml(req.id)}">
                ${Array.from(
                  new Set([...authorizedDiscounts, req.discountPercentage])
                )
                  .sort((a, b) => a - b)
                  .map(
                    (pct) =>
                      `<option value="${pct}" ${
                        req.discountPercentage === pct ? "selected" : ""
                      }>${pct === 0 ? "0% (No Discount)" : `${pct}% Authorized`}</option>`
                  )
                  .join("")}
              </select>
            </div>
            <div class="field">
              <label>Dispatch Date</label>
              <input type="date" data-edit-dispatch="${escapeHtml(
                req.id
              )}" value="${escapeHtml(req.dispatchDate || "")}" />
            </div>
            <div class="field">
              <label>Expected Delivery Date</label>
              <input type="date" data-edit-expected="${escapeHtml(
                req.id
              )}" value="${escapeHtml(req.expectedDeliveryDate || "")}" />
            </div>
            <div class="field">
              <label>Actual Delivery Date</label>
              <input type="date" data-edit-actual="${escapeHtml(
                req.id
              )}" value="${escapeHtml(req.actualDeliveryDate || "")}" />
            </div>
          </div>

          <div style="margin-bottom:0.7rem;padding:0.65rem 0.85rem;border-radius:8px;background:var(--bg-card);border:1px solid var(--border-color);font-size:0.78rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:0.45rem;">
            <div><strong>Fabric Base:</strong> ${escapeHtml(req.fabricBaseColor || "—")}</div>
            <div><strong>Font Color:</strong> ${escapeHtml(req.fontColor || "—")}</div>
            <div><strong>Jersey Number:</strong> ${escapeHtml(req.jerseyNumberColor || "—")}</div>
            <div><strong>Additional Design:</strong> ${escapeHtml(req.additionalColorDesign || "—")}</div>
            <div style="grid-column:1 / -1;"><strong>Suggested Design Changes:</strong> ${escapeHtml(
              req.suggestedDesignChanges || "None"
            )}${
              req.suggestedDesignChangesNote
                ? ` — ${escapeHtml(req.suggestedDesignChangesNote)}`
                : ""
            }</div>
            <div style="grid-column:1 / -1;">
              <strong>Billing:</strong> Subtotal ${formatPeso(req.orderSubtotal)} &bull;
              Discount ${req.discountPercentage}% (-${formatPeso(req.discountAmount)}) &bull;
              Total Due <strong>${formatPeso(req.totalAmountDue)}</strong> &bull;
              Paid <strong>${formatPeso(req.amountPaid)}</strong> &bull;
              Balance <strong>${formatPeso(req.remainingBalance)}</strong> (${escapeHtml(req.paymentStatus)})
            </div>
          </div>

          <div class="field" style="margin-bottom:0.75rem;">
            <label>Owner Quotation / Status Note (Visible to Customer)</label>
            <input type="text" data-edit-notes="${escapeHtml(
              req.id
            )}" value="${escapeHtml(
      req.ownerNotes
    )}" placeholder="e.g., Quotation sent — 50% downpayment required to start production." />
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;">
            <div style="font-size:0.78rem;color:var(--text-secondary);">
              ${
                sizesSummary
                  ? `<strong>Sizes:</strong> ${escapeHtml(sizesSummary)} &bull; `
                  : ""
              }
              ${
                req.requestedSpecs
                  ? `<strong>Specs:</strong> ${escapeHtml(req.requestedSpecs)} &bull; `
                  : ""
              }
              ${
                req.attachmentUrl && req.attachmentMimeType?.startsWith("image/")
                  ? `<button type="button" class="link-mini-btn" data-preview-attach="${escapeHtml(
                      req.id
                    )}">View Attached Artwork (${escapeHtml(
                      req.attachmentName || "Image"
                    )})</button>`
                  : req.attachmentUrl
                    ? `<a href="${escapeHtml(
                        req.attachmentUrl
                      )}" target="_blank" rel="noopener noreferrer" class="link-mini-btn">Open Attached File (${escapeHtml(
                        req.attachmentName || "Document"
                      )})</a>`
                    : "No attachment"
              }
            </div>
            <button type="button" class="btn btn-red btn-sm" data-save-req="${escapeHtml(
              req.id
            )}">Save Update &amp; Notify Customer</button>
          </div>
        </td>
      </tr>
    `;

    return mainRow + editorRow;
  }

  function bindEvents(): void {
    if (!container) return;

    container
      .querySelector("#cpAdminRefreshBtn")
      ?.addEventListener("click", () => {
        void syncFromSupabaseAsync();
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-toggle-req]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-toggle-req");
          expandedRequestId = expandedRequestId === id ? null : id;
          renderMarkup();
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-open-pos-order]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const orderCode =
            btn.getAttribute("data-open-pos-order") || undefined;
          ctx.navigateTo("pos-specs", orderCode);
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-preview-attach]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-preview-attach");
          const req = requests.find((r) => r.id === id);
          if (req?.attachmentUrl) {
            ctx.openImagePreview(
              req.attachmentUrl,
              `${req.referenceCode} — ${req.attachmentName || "Reference"}`
            );
          }
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-save-req]")
      .forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-save-req");
          if (!id) return;
          const statusEl = container.querySelector<HTMLSelectElement>(
            `[data-edit-status="${id}"]`
          );
          const quoteEl = container.querySelector<HTMLInputElement>(
            `[data-edit-quote="${id}"]`
          );
          const discountEl = container.querySelector<HTMLSelectElement>(
            `[data-edit-discount="${id}"]`
          );
          const dispatchEl = container.querySelector<HTMLInputElement>(
            `[data-edit-dispatch="${id}"]`
          );
          const expectedEl = container.querySelector<HTMLInputElement>(
            `[data-edit-expected="${id}"]`
          );
          const actualEl = container.querySelector<HTMLInputElement>(
            `[data-edit-actual="${id}"]`
          );
          const notesEl = container.querySelector<HTMLInputElement>(
            `[data-edit-notes="${id}"]`
          );

          const rawQuote = quoteEl?.value.trim() || "";
          const parsedQuote = rawQuote !== "" ? Number(rawQuote) : null;
          const parsedDiscount = discountEl ? Number(discountEl.value) : null;

          btn.disabled = true;
          btn.textContent = "Saving...";

          const res = await ownerUpdateOrderRequestInSupabaseAsync(id, {
            status: (statusEl?.value ||
              "Submitted") as CustomerOrderRequestStatus,
            quotedAmount:
              parsedQuote !== null && Number.isFinite(parsedQuote)
                ? parsedQuote
                : null,
            discountPercentage:
              parsedDiscount !== null && Number.isFinite(parsedDiscount)
                ? parsedDiscount
                : null,
            ownerNotes: notesEl?.value || "",
            dispatchDate: dispatchEl?.value || null,
            expectedDeliveryDate: expectedEl?.value || null,
            actualDeliveryDate: actualEl?.value || null,
          });

          btn.disabled = false;
          btn.textContent = "Save Update & Notify Customer";

          if (!res.success) {
            ctx.showToast(
              res.error || "Unable to update customer request.",
              "error"
            );
            return;
          }

          await syncFromSupabaseAsync();
          ctx.showToast(
            `Updated ${res.request?.referenceCode} to "${res.request?.status}" and notified customer.`,
            "success"
          );
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-convert-req]")
      .forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-convert-req");
          if (!id) return;
          const req = requests.find((r) => r.id === id);
          if (!req) return;

          btn.disabled = true;
          btn.textContent = "Converting...";

          const cust = findOrCreateCustomer(ctx.state, {
            customerId: req.customerCode || undefined,
            fullName: req.customerName,
            contactNumber: req.contactInfo,
            organization: req.companyName,
          });

          const usedNums = ctx.state.orders
            .map((o) => Number.parseInt(o.id.replace(/\D/g, ""), 10))
            .filter((n) => !Number.isNaN(n));
          const nextNum = usedNums.length > 0 ? Math.max(...usedNums) + 1 : 1001;
          const orderCode = `#${nextNum}`;

          const qty = Math.max(1, req.quantity);
          const subtotal =
            req.orderSubtotal > 0
              ? req.orderSubtotal
              : req.quotedAmount && req.quotedAmount > 0
              ? req.quotedAmount
              : qty * (req.unitPrice > 0 ? req.unitPrice : 800);
          const discountPct = Math.max(0, req.discountPercentage || 0);
          const discountAmt =
            req.discountAmount > 0
              ? req.discountAmount
              : Math.round(((subtotal * discountPct) / 100) * 100) / 100;
          const totalAmount = Math.max(
            0,
            Math.round((subtotal - discountAmt) * 100) / 100
          );
          const unitPrice =
            req.unitPrice > 0
              ? req.unitPrice
              : Math.round((subtotal / qty) * 100) / 100;

          const sizes: CustomOrder["sizes"] = {
            XS: 0,
            S: 0,
            M: 0,
            L: 0,
            XL: 0,
            XXL: 0,
          };
          let sizeSum = 0;
          for (const [k, v] of Object.entries(req.sizeBreakdown || {})) {
            const cleanQty = Math.max(0, Math.floor(Number(v) || 0));
            if (cleanQty > 0) {
              sizes[k] = cleanQty;
              sizeSum += cleanQty;
            }
          }
          if (sizeSum === 0) {
            sizes.L = qty;
          }

          const newOrder: CustomOrder = {
            id: orderCode,
            customerId: cust?.id || req.customerCode || undefined,
            clientName: req.customerName,
            teamName: req.companyName || undefined,
            clientContact: req.contactInfo,
            sublimationType: req.productDescription,
            designDetails: [req.designSpecOptions.join(", "), req.requestedSpecs]
              .filter(Boolean)
              .join(" — "),
            colorway:
              [
                req.fabricBaseColor,
                req.fontColor,
                req.jerseyNumberColor,
                req.additionalColorDesign !== "None (Solid Base)"
                  ? req.additionalColorDesign
                  : "",
              ]
                .filter(Boolean)
                .join(" / ") ||
              req.colorOptions.join(" / ") ||
              "Custom Colorway",
            printingOption:
              req.designSpecOptions.join(", ") || "Custom Sublimation",
            orderNotes: [
              `Converted from Customer Portal ${req.referenceCode}`,
              req.dimensionsOrSizes
                ? `Sizes/Dims: ${req.dimensionsOrSizes}`
                : "",
              req.additionalInstructions,
            ]
              .filter(Boolean)
              .join(" | "),
            unitPrice,
            sizes,
            totalQty: qty,
            orderSource: "online",
            orderSubtotal: subtotal,
            discountPercentage: discountPct,
            discountAmount: discountAmt,
            discountAuthorizedByName: req.discountAuthorizedByName || undefined,
            initialPayment: req.initialPayment || 0,
            totalAmount,
            amountPaid: req.amountPaid || 0,
            remainingBalance: computeRemainingBalance(
              totalAmount,
              req.amountPaid || 0
            ),
            paymentStatus: computeOrderPaymentStatus(
              totalAmount,
              req.amountPaid || 0
            ),
            fabricBaseColor: req.fabricBaseColor || undefined,
            fontColor: req.fontColor || undefined,
            jerseyNumberColor: req.jerseyNumberColor || undefined,
            additionalColorDesign: req.additionalColorDesign || undefined,
            suggestedDesignChanges: req.suggestedDesignChanges || undefined,
            suggestedDesignChangesNote:
              req.suggestedDesignChangesNote || undefined,
            stage: "Order Received",
            specsVerified: true,
            createdAt: formatLogbookDateNow(),
            jerseyTemplateImage:
              req.rawAttachmentRef && req.attachmentMimeType?.startsWith("image/")
                ? req.attachmentUrl || undefined
                : undefined,
            jerseyTemplateName: req.attachmentName || undefined,
          };

          ctx.state.orders.unshift(newOrder);
          ctx.state.selectedOrderId = orderCode;
          appendAuditLog(
            ctx.state,
            "Customer Portal",
            `Converted customer request ${req.referenceCode} into POS Custom Order ${orderCode}.`,
            { actionType: "order_update", relatedOrderId: orderCode }
          );
          saveSystemState(ctx.state);
          ctx.refreshAll();

          const ownerSess = getOwnerSession();
          if (isSupabaseConfigured() && ownerSess?.userId) {
            await flushSupabaseStateSync(ownerSess.userId, ctx.state);
            const linkRes = await ownerLinkRequestToOrderInSupabaseAsync(
              req.id,
              orderCode
            );
            if (!linkRes.success) {
              ctx.showToast(
                linkRes.error ||
                  `Order ${orderCode} created, but portal link will complete after sync.`,
                "advisory"
              );
            }
          }

          await syncFromSupabaseAsync();
          ctx.showToast(
            `Created POS Custom Order ${orderCode} linked to customer portal!`,
            "success"
          );
          ctx.navigateTo("pos-specs", orderCode);
        });
      });
  }

  return { render, destroy };
}
