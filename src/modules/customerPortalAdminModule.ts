// ============================================================================
// JM MAKER SPORTSWEAR — OWNER DASHBOARD: CUSTOMER PORTAL MANAGEMENT MODULE
// Integrates Registered Customer Account Records & Incoming Customer Custom
// Order Requests directly inside the existing Owner Dashboard, allowing the
// Owner to quote, update 10-stage order/delivery statuses, and convert requests
// into existing POS Custom Orders with zero duplicate admin systems.
// ============================================================================

import {
  getAllLocalCustomerOrderRequests,
  getAllLocalCustomerProfiles,
  ownerConvertRequestToPosOrder,
  ownerUpdateCustomerOrderRequest,
} from "../services/localCustomerPortalService";
import {
  CUSTOMER_ORDER_STATUSES,
  type CustomerOrderRequest,
  type CustomerOrderRequestStatus,
} from "../types/customer.types";
import { escapeHtml } from "../utils/dom";
import { formatPeso } from "../utils/formatters";
import {
  renderJerseyOrderIcon,
  renderPesoPaymentIcon,
  renderStackedJerseysIcon,
  renderStaffProfileIcon,
} from "../utils/icons";
import type { ModuleContext } from "./moduleTypes";

export function initCustomerPortalAdminModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("customerPortalPageContent");
  let expandedRequestId: string | null = null;

  function render(): void {
    if (!container) return;

    const localProfiles = getAllLocalCustomerProfiles();
    const requests = getAllLocalCustomerOrderRequests();
    const sysCustomers = ctx.state.customers || [];

    // Merge local portal profiles with existing SystemState.customers without duplicating
    const seenCodes = new Set(localProfiles.map((p) => p.customerCode));
    const mergedCustomers = [
      ...localProfiles.map((p) => ({
        code: p.customerCode,
        fullName: p.fullName,
        age: p.age,
        address: p.completeAddress,
        phone: p.phoneNumber,
        company: p.companyName,
        source: "Customer Portal",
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
            <div class="kpi-sub">${localProfiles.length} registered in portal</div>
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
                  requests.length === 0
                    ? `<tr>
                        <td colspan="7" style="text-align:center;padding:1.6rem;color:var(--text-muted);">
                          No custom order requests submitted by customers yet.
                        </td>
                      </tr>`
                    : requests
                        .map((req) => renderRequestRows(req))
                        .join("")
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
                Registered Customer Portal profiles and existing POS customer records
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
                  <th>Phone Number</th>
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
    const mainRow = `
      <tr>
        <td>
          <strong>${escapeHtml(req.referenceCode)}</strong>
          ${
            req.linkedOrderId
              ? `<div style="font-size:0.74rem;color:var(--green-text);font-weight:700;">POS ${escapeHtml(
                  req.linkedOrderId
                )}</div>`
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
            req.colorOptions.length > 0
              ? `<div style="font-size:0.75rem;color:var(--text-muted);">Colors: ${escapeHtml(
                  req.colorOptions.join(" / ")
                )}</div>`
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
        <td>${
          req.quotedAmount !== null
            ? `<strong>${formatPeso(req.quotedAmount)}</strong>`
            : `<span style="color:var(--text-muted);">Pending</span>`
        }</td>
        <td><span class="badge badge-neutral">${escapeHtml(req.status)}</span></td>
        <td>
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-light btn-sm" data-toggle-req="${escapeHtml(
              req.id
            )}">${isExpanded ? "Close" : "Manage"}</button>
            ${
              req.linkedOrderId
                ? `<button type="button" class="btn btn-light btn-sm" data-open-pos-order="${escapeHtml(
                    req.linkedOrderId
                  )}">Open POS</button>`
                : `<button type="button" class="btn btn-red btn-sm" data-convert-req="${escapeHtml(
                    req.id
                  )}">Convert to POS</button>`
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
              <label>Quoted Amount (&#8369;)</label>
              <input type="number" min="0" step="0.01" data-edit-quote="${escapeHtml(
                req.id
              )}" value="${req.quotedAmount ?? ""}" placeholder="e.g., 8000" />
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
              ${sizesSummary ? `<strong>Sizes:</strong> ${escapeHtml(sizesSummary)} &bull; ` : ""}
              ${req.requestedSpecs ? `<strong>Specs:</strong> ${escapeHtml(req.requestedSpecs)} &bull; ` : ""}
              ${
                req.attachmentUrl && req.attachmentMimeType?.startsWith("image/")
                  ? `<button type="button" class="link-mini-btn" data-preview-attach="${escapeHtml(
                      req.id
                    )}">View Attached Artwork (${escapeHtml(
                      req.attachmentName || "Image"
                    )})</button>`
                  : req.attachmentName
                    ? `<strong>Attachment:</strong> ${escapeHtml(req.attachmentName)}`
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
      .querySelectorAll<HTMLButtonElement>("[data-toggle-req]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-toggle-req");
          expandedRequestId = expandedRequestId === id ? null : id;
          render();
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-open-pos-order]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const orderId = btn.getAttribute("data-open-pos-order") || undefined;
          ctx.navigateTo("pos-specs", orderId);
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-preview-attach]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-preview-attach");
          const req = getAllLocalCustomerOrderRequests().find((r) => r.id === id);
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
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-save-req");
          if (!id) return;
          const statusEl = container.querySelector<HTMLSelectElement>(
            `[data-edit-status="${id}"]`
          );
          const quoteEl = container.querySelector<HTMLInputElement>(
            `[data-edit-quote="${id}"]`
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

          const res = ownerUpdateCustomerOrderRequest(id, {
            status: (statusEl?.value || "Submitted") as CustomerOrderRequestStatus,
            quotedAmount:
              parsedQuote !== null && Number.isFinite(parsedQuote)
                ? parsedQuote
                : null,
            ownerNotes: notesEl?.value || "",
            dispatchDate: dispatchEl?.value || null,
            expectedDeliveryDate: expectedEl?.value || null,
            actualDeliveryDate: actualEl?.value || null,
          });

          if (!res.success) {
            ctx.showToast(res.error || "Unable to update customer request.", "error");
            return;
          }
          ctx.showToast(
            `Updated ${res.request?.referenceCode} to "${res.request?.status}" and notified customer.`,
            "success"
          );
          render();
        });
      });

    container
      .querySelectorAll<HTMLButtonElement>("[data-convert-req]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-convert-req");
          if (!id) return;
          const res = ownerConvertRequestToPosOrder(ctx.state, id);
          if (!res.success) {
            ctx.showToast(res.error || "Unable to convert request.", "error");
            return;
          }
          ctx.refreshAll();
          ctx.showToast(
            `Created POS Custom Order ${res.orderId} linked to customer portal!`,
            "success"
          );
          ctx.navigateTo("pos-specs", res.orderId);
        });
      });
  }

  return { render };
}
