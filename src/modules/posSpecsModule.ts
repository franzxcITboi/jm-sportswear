// ============================================================================
// JM MAKER SPORTSWEAR — CUSTOM ORDERS & POS MODULE
// Overhauled per adviser feedback:
//   - Philippine +63 mobile number live validation on Customer Contact
//   - Hides "Initial Payment Reference # (GCash/Bank)" under Cash payment
//   - Automatic tokenized payment link generation on every custom order
//   - "Generate Receipt" button & modal with verified PAID vs TO PAY statuses,
//     printable, downloadable (.html), and copy/shareable
//   - Confirmation pop-ups on Place Order, Update Order, and Record Payment
//   - Crisp ⓘ info tooltips with minimal visual clutter
// ============================================================================

import {
  DEFAULT_LOGO_PATH,
  ORDER_PACKAGE_OPTIONS,
  SUBLIMATION_PRICES,
} from "../config/constants";
import { getOwnerSession } from "../services/authService";
import { paymentAdapter } from "../services/paymentAdapter";
import { generateNextFourDigitOrderId } from "../services/paymentLinkService";
import { isPaymentLinkExpired } from "../services/paymentValidation";
import {
  appendAuditLog,
  appendLogbookEntry,
  createEmptyFulfillmentChecklist,
  getSelectedOrder,
  hasDuplicatePaymentReference,
  normalizePaymentRef,
  pushNotification,
  recordManualOrderPayment,
} from "../store/systemStore";
import type {
  CustomOrder,
  LogbookPaymentType,
  PaymentMethod,
  SizeBreakdown,
} from "../types/system.types";
import {
  computeOrderPaymentStatus,
  computeOrderTotals,
  computeRemainingBalance,
  roundCurrency,
} from "../utils/calculations";
import {
  copyToClipboard,
  escapeHtml,
  handleImagePreviewClick,
} from "../utils/dom";
import {
  formatPeso,
  formatSizeSummary,
  formatStageEcommerce,
  formatTimeNow,
  getTodayIsoDate,
} from "../utils/formatters";
import { compressImageFile } from "../utils/imageCompressor";
import { renderInfoTip } from "../utils/infoTip";
import { logError } from "../utils/logger";
import {
  PH_MOBILE_ERROR_MESSAGE,
  PH_MOBILE_EXAMPLE,
  sanitizePhMobileInput,
  validatePhMobileNumber,
} from "../utils/phoneValidation";
import type { ModuleContext } from "./moduleTypes";

interface OrderFormDraft {
  clientName: string;
  clientContact: string;
  sublimationType: string;
  designDetails: string;
  colorway: string;
  printingOption: string;
  orderNotes: string;
  discountAmount: number;
  sizes: SizeBreakdown;
  initialPayment: number;
  initialPaymentMethod: PaymentMethod;
  initialPaymentRef: string;
  jerseyTemplateImage?: string;
  jerseyTemplateName?: string;
}

function createBlankDraft(): OrderFormDraft {
  return {
    clientName: "",
    clientContact: "",
    sublimationType: ORDER_PACKAGE_OPTIONS[0].label,
    designDetails: "",
    colorway: "",
    printingOption: "",
    orderNotes: "",
    discountAmount: 0,
    sizes: { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 },
    initialPayment: 0,
    initialPaymentMethod: "Cash",
    initialPaymentRef: "",
    jerseyTemplateImage: undefined,
    jerseyTemplateName: undefined,
  };
}

function createDraftFromOrder(order: CustomOrder): OrderFormDraft {
  return {
    clientName: order.clientName,
    clientContact: order.clientContact || "",
    sublimationType: order.sublimationType,
    designDetails: order.designDetails || "",
    colorway: order.colorway,
    printingOption: order.printingOption,
    orderNotes: order.orderNotes || "",
    discountAmount: order.discountAmount || 0,
    sizes: { ...order.sizes },
    initialPayment: order.amountPaid,
    initialPaymentMethod: "Cash",
    initialPaymentRef: "",
    jerseyTemplateImage: order.jerseyTemplateImage,
    jerseyTemplateName: order.jerseyTemplateName,
  };
}

function buildOfficialReceiptHtml(
  order: CustomOrder,
  orderPayments: Array<{
    logNo: string;
    orNumber: string;
    isoDate: string;
    paymentType: string;
    paymentMethod?: string;
    referenceNumber?: string;
    amountPaid: number;
  }>,
  isStandaloneDocument = false
): string {
  const balance = computeRemainingBalance(order.totalAmount, order.amountPaid);
  const isVerifiedPaid =
    order.totalAmount > 0 && balance <= 0;
  const receiptStatusLabel = isVerifiedPaid ? "PAID" : "TO PAY";
  const receiptNo =
    orderPayments[0]?.orNumber ||
    `RCPT-${new Date().getFullYear()}-${order.id}`;
  const txnDate = orderPayments[0]?.isoDate || order.createdAt || getTodayIsoDate();

  const chronologicalPayments = [...orderPayments].reverse();
  const initialPayEntry = chronologicalPayments[0];
  const additionalVerifiedPaid = roundCurrency(
    chronologicalPayments
      .slice(1)
      .reduce((sum, p) => sum + (Number(p.amountPaid) || 0), 0)
  );
  const paymentRows =
    orderPayments.length > 0
      ? orderPayments
          .map(
            (p) => `<tr>
              <td>${escapeHtml(p.isoDate)}</td>
              <td>${escapeHtml(p.paymentType)}</td>
              <td>${escapeHtml(p.paymentMethod || "Cash")}${
              p.referenceNumber ? ` (${escapeHtml(p.referenceNumber)})` : ""
            }</td>
              <td style="text-align:right;"><strong>${formatPeso(
                p.amountPaid,
                true
              )}</strong></td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="4" style="text-align:center;color:#64748b;">No payments recorded yet.</td></tr>`;

  const bodyContent = `
    <div class="print-box receipt-doc-box">
      <div class="receipt-brand-header">
        <img src="${DEFAULT_LOGO_PATH}" alt="JM Maker Sportswear" class="receipt-brand-logo" />
        <div>
          <h2 style="margin:0;font-size:1.15rem;letter-spacing:0.04em;">JM MAKER SPORTSWEAR</h2>
          <div style="font-size:0.78rem;color:#475569;">Customized Jersey Manufacturing &amp; Sublimation Printing</div>
          <div style="font-size:0.75rem;color:#64748b;">Official Customer Order Receipt</div>
        </div>
        <div class="receipt-status-stamp ${
          isVerifiedPaid ? "stamp-paid" : "stamp-topay"
        }">${receiptStatusLabel}</div>
      </div>

      <div class="receipt-meta-grid">
        <div><span>Receipt / Txn No:</span> <strong>${escapeHtml(receiptNo)}</strong></div>
        <div><span>Date:</span> <strong>${escapeHtml(txnDate)}</strong></div>
        <div><span>Order ID:</span> <strong>#${escapeHtml(order.id)}</strong></div>
        <div><span>Customer:</span> <strong>${escapeHtml(order.clientName)}</strong>${
    order.clientContact ? ` (${escapeHtml(order.clientContact)})` : ""
  }</div>
      </div>

      <table class="print-table" style="margin-top:10px;">
        <thead>
          <tr>
            <th>Order Description</th>
            <th>Size Breakdown</th>
            <th>Qty</th>
            <th style="text-align:right;">Unit Price</th>
            <th style="text-align:right;">Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <strong>${escapeHtml(order.sublimationType)}</strong><br/>
              <small>${escapeHtml(order.colorway)} &bull; ${escapeHtml(order.printingOption)}</small>
              ${
                order.designDetails
                  ? `<br/><small>Design: ${escapeHtml(order.designDetails)}</small>`
                  : ""
              }
            </td>
            <td>${formatSizeSummary(order.sizes)}</td>
            <td>${order.totalQty} pcs</td>
            <td style="text-align:right;">${formatPeso(order.unitPrice, true)}</td>
            <td style="text-align:right;"><strong>${formatPeso(
              order.totalAmount + (order.discountAmount || 0),
              true
            )}</strong></td>
          </tr>
        </tbody>
      </table>

      <div class="receipt-totals-box">
        ${
          (order.discountAmount || 0) > 0
            ? `<div class="receipt-total-row"><span>Discount</span><span>&minus;${formatPeso(
                order.discountAmount || 0,
                true
              )}</span></div>`
            : ""
        }
        <div class="receipt-total-row"><span>Total Order Amount</span><strong>${formatPeso(
          order.totalAmount,
          true
        )}</strong></div>
        ${
          initialPayEntry
            ? `<div class="receipt-total-row"><span>Initial Payment (${initialPayEntry.paymentMethod || "Cash"})</span><span>${formatPeso(
                initialPayEntry.amountPaid,
                true
              )}</span></div>`
            : ""
        }
        ${
          additionalVerifiedPaid > 0
            ? `<div class="receipt-total-row"><span>Additional Verified Payments</span><span>${formatPeso(
                additionalVerifiedPaid,
                true
              )}</span></div>`
            : ""
        }
        <div class="receipt-total-row"><span>Total Verified Paid</span><strong style="color:#15803d;">${formatPeso(
          order.amountPaid,
          true
        )}</strong></div>
        <div class="receipt-total-row receipt-balance-line">
          <span>${isVerifiedPaid ? "Remaining Balance" : "Amount Due (TO PAY)"}</span>
          <strong style="color:${isVerifiedPaid ? "#15803d" : "#b91c1c"};">${formatPeso(
    balance,
    true
  )}</strong>
        </div>
        <div class="receipt-total-row">
          <span>Payment Status</span>
          <strong style="color:${isVerifiedPaid ? "#15803d" : "#b45309"};">${receiptStatusLabel}</strong>
        </div>
      </div>

      <h4 style="margin:12px 0 6px;font-size:0.8rem;text-transform:uppercase;color:#475569;">Verified Payment History</h4>
      <table class="print-table">
        <thead>
          <tr><th>Date</th><th>Type</th><th>Method / Ref</th><th style="text-align:right;">Amount</th></tr>
        </thead>
        <tbody>${paymentRows}</tbody>
      </table>
    </div>
  `;

  if (!isStandaloneDocument) return bodyContent;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Receipt ${receiptNo} — JM Maker Sportswear</title>
  <style>
    body { font-family: Inter, Arial, sans-serif; background: #f8fafc; color: #111827; padding: 24px; }
    .print-box { max-width: 720px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; }
    .receipt-brand-header { display: flex; align-items: center; gap: 14px; border-bottom: 2px solid #c62828; padding-bottom: 12px; margin-bottom: 12px; }
    .receipt-brand-logo { width: 52px; height: 52px; border-radius: 50%; object-fit: cover; border: 2px solid #c62828; }
    .receipt-status-stamp { margin-left: auto; padding: 6px 14px; border-radius: 999px; font-weight: 800; font-size: 0.9rem; letter-spacing: 0.06em; }
    .stamp-paid { background: #dcfce7; color: #15803d; border: 1.5px solid #86efac; }
    .stamp-topay { background: #fef3c7; color: #b45309; border: 1.5px solid #fcd34d; }
    .receipt-meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 14px; font-size: 0.85rem; }
    .print-table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
    .print-table th, .print-table td { border: 1px solid #e2e8f0; padding: 8px; text-align: left; }
    .print-table th { background: #f8fafc; font-size: 0.76rem; text-transform: uppercase; }
    .receipt-totals-box { margin-top: 12px; margin-left: auto; max-width: 340px; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; background: #f8fafc; }
    .receipt-total-row { display: flex; justify-content: space-between; padding: 3px 0; font-size: 0.86rem; }
    .receipt-balance-line { border-top: 1px solid #cbd5e1; margin-top: 4px; padding-top: 6px; font-size: 0.94rem; }
  </style>
</head>
<body>${bodyContent}</body>
</html>`;
}

export function initPosSpecsModule(ctx: ModuleContext): { render: () => void } {
  const container = document.getElementById("posSpecsPageContent");
  let formMode: "create" | "edit" = "create";
  let draft: OrderFormDraft = createBlankDraft();
  let contactErrorMsg = "";
  let receiptModalOrderId: string | null = null;
  let manualPayMethod: PaymentMethod = "Cash";
  let isSubmittingOrder = false;
  let isSubmittingPayment = false;

  function ensureAutoLinkForOrder(order: CustomOrder): string | null {
    if (order.stage === "Cancelled") return null;
    const balance = computeRemainingBalance(order.totalAmount, order.amountPaid);
    if (balance <= 0) return null;

    const existing = (ctx.state.paymentVerificationLinks || []).find(
      (l) =>
        l.orderId === order.id &&
        l.status === "Active" &&
        !isPaymentLinkExpired(l)
    );
    if (existing) {
      if (roundCurrency(existing.expectedAmount) !== balance) {
        existing.expectedAmount = balance;
      }
      return paymentAdapter.buildVerificationUrl(existing.token);
    }

    const ownerSession = getOwnerSession();
    const created = paymentAdapter.createVerificationLink(
      ctx.state,
      ownerSession,
      {
        orderId: order.id,
        buyerName: order.clientName,
        expectedAmount: balance,
        expiresInDays: 7,
      }
    );
    if (created.success && created.data) {
      return paymentAdapter.buildVerificationUrl(created.data.token);
    }
    return null;
  }

  function updateLiveCalculations(): void {
    const unitPrice = SUBLIMATION_PRICES[draft.sublimationType] || 800;
    const computed = computeOrderTotals(
      draft.sizes,
      unitPrice,
      draft.discountAmount
    );
    const totalField = document.getElementById(
      "posAutoTotalInput"
    ) as HTMLInputElement | null;
    if (totalField) totalField.value = String(computed.totalAmount);

    const calcFormulaEl = document.getElementById("posCalcFormula");
    if (calcFormulaEl) {
      calcFormulaEl.textContent = `${computed.totalQty} pcs \u00D7 ${formatPeso(
        unitPrice
      )}${
        computed.discountAmount > 0
          ? ` \u2212 Discount (${formatPeso(computed.discountAmount)})`
          : ""
      } = ${formatPeso(computed.totalAmount, true)}`;
    }
  }

  function render(): void {
    if (!container) return;

    const orders = ctx.state.orders || [];
    const activeOrder = getSelectedOrder(ctx.state);
    if (formMode === "edit" && !activeOrder) {
      formMode = "create";
      draft = createBlankDraft();
    }

    const currentUnitPrice = SUBLIMATION_PRICES[draft.sublimationType] || 800;
    const computed = computeOrderTotals(
      draft.sizes,
      currentUnitPrice,
      draft.discountAmount
    );
    const s = draft.sizes;

    const orderOptions =
      orders.length > 0
        ? orders
            .map(
              (o) =>
                `<option value="${escapeHtml(o.id)}" ${
                  activeOrder && o.id === activeOrder.id ? "selected" : ""
                }>#${escapeHtml(o.id)} — ${escapeHtml(o.clientName)} (${formatStageEcommerce(
                  o.stage
                )})</option>`
            )
            .join("")
        : `<option value="">No custom orders yet</option>`;

    const packageOptionsHtml = ORDER_PACKAGE_OPTIONS.map(
      (pkg) =>
        `<option value="${pkg.label}" ${
          draft.sublimationType === pkg.label ? "selected" : ""
        }>${pkg.label} — ${formatPeso(pkg.price)}/pc</option>`
    ).join("");

    const balance = activeOrder
      ? computeRemainingBalance(activeOrder.totalAmount, activeOrder.amountPaid)
      : 0;
    const orderPaymentStatus = activeOrder
      ? computeOrderPaymentStatus(activeOrder.totalAmount, activeOrder.amountPaid)
      : "Unpaid";
    const isVerifiedPaid = orderPaymentStatus === "Fully Paid";

    const orderPayments = activeOrder
      ? (ctx.state.salesLogbook || []).filter(
          (entry) => entry.orderId === `#${activeOrder.id}`
        )
      : [];

    const activeOrderLink =
      activeOrder && balance > 0 && activeOrder.stage !== "Cancelled"
        ? (ctx.state.paymentVerificationLinks || []).find(
            (l) =>
              l.orderId === activeOrder.id &&
              l.status === "Active" &&
              !isPaymentLinkExpired(l)
          )
        : undefined;

    if (
      activeOrderLink &&
      roundCurrency(activeOrderLink.expectedAmount) !== balance
    ) {
      activeOrderLink.expectedAmount = balance;
    }

    const autoPaymentUrl = activeOrderLink
      ? paymentAdapter.buildVerificationUrl(activeOrderLink.token)
      : "";

    const paymentHistoryRows =
      orderPayments.length > 0
        ? orderPayments
            .map(
              (p) => `<tr>
                <td style="white-space:nowrap;"><strong>${escapeHtml(p.isoDate)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(p.logNo)}</small></td>
                <td><span class="module-tag tag-blue">${escapeHtml(p.paymentType)}</span></td>
                <td><strong>${escapeHtml(p.paymentMethod || "Cash")}</strong>${
                p.referenceNumber
                  ? `<br/><small style="color:var(--text-muted);">Ref: <code>${escapeHtml(p.referenceNumber)}</code></small>`
                  : ""
              }</td>
                <td><strong style="color:var(--green-text);">${formatPeso(
                  p.amountPaid,
                  true
                )}</strong></td>
                <td>${
                  p.balanceRemaining === 0
                    ? `<span style="color:var(--green-text);font-weight:700;">PAID</span>`
                    : `<strong style="color:var(--brand-red);">TO PAY ${formatPeso(
                        p.balanceRemaining,
                        true
                      )}</strong>`
                }</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:10px;">No payments recorded yet.</td></tr>`;

    // Cash payment hides Initial Payment Reference # field completely (Requirement 7)
    const showInitialRefField =
      formMode === "create" && draft.initialPaymentMethod !== "Cash";
    const showManualRefField = manualPayMethod !== "Cash";

    const rightPanelHtml = activeOrder
      ? `<section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>Order Checkout &amp; Receipt</h2>
              ${renderInfoTip("Record payments, copy the auto-generated payment link, or generate an official PAID / TO PAY receipt.")}
            </div>
            <span class="module-tag ${isVerifiedPaid ? "tag-green" : "tag-amber"}">${
          isVerifiedPaid ? "PAID" : "TO PAY"
        }</span>
          </div>

          <div class="spec-body">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <p class="spec-client">Order <strong>#${escapeHtml(activeOrder.id)} — ${escapeHtml(
          activeOrder.clientName
        )}</strong></p>
              ${
                activeOrder.jerseyTemplateImage
                  ? `<button type="button" class="proof-inline-chip" data-preview-src="${escapeHtml(activeOrder.jerseyTemplateImage)}" data-preview-title="Template — Order #${escapeHtml(activeOrder.id)}">
                      <img src="${escapeHtml(activeOrder.jerseyTemplateImage)}" alt="Template" />
                      <span>Template</span>
                    </button>`
                  : ""
              }
            </div>
            <p class="spec-detail">${escapeHtml(activeOrder.sublimationType)} &bull; ${
          activeOrder.totalQty
        } pcs (${formatSizeSummary(activeOrder.sizes)})</p>
            <p class="spec-subdetail">${escapeHtml(activeOrder.colorway)} &bull; ${escapeHtml(
          activeOrder.printingOption
        )}${
          activeOrder.clientContact
            ? ` &bull; Mobile: <strong>${escapeHtml(activeOrder.clientContact)}</strong>`
            : ""
        }</p>
            ${
              activeOrder.designDetails || activeOrder.orderNotes
                ? `<p class="spec-subdetail" style="padding:6px 8px;border-radius:6px;background:var(--bg-subtle);border:1px solid var(--border-color);">
                    ${
                      activeOrder.designDetails
                        ? `<strong>Design:</strong> ${escapeHtml(activeOrder.designDetails)}`
                        : ""
                    }${
                    activeOrder.designDetails && activeOrder.orderNotes
                      ? " &bull; "
                      : ""
                  }${
                    activeOrder.orderNotes
                      ? `<strong>Notes:</strong> ${escapeHtml(activeOrder.orderNotes)}`
                      : ""
                  }
                  </p>`
                : ""
            }

            <div class="pos-billing-box">
              <div>
                <span class="billing-caption">Order Total &amp; Status</span>
                <div class="billing-figures">
                  <strong class="total-figure">${formatPeso(
                    activeOrder.totalAmount,
                    true
                  )}</strong>
                  <span class="balance-figure ${isVerifiedPaid ? "paid-clear" : ""}">
                    ${
                      isVerifiedPaid
                        ? "PAID"
                        : `TO PAY: ${formatPeso(balance, true)}`
                    }
                  </span>
                </div>
                <span style="font-size:0.75rem;color:var(--text-secondary);">Paid: <strong>${formatPeso(
                  activeOrder.amountPaid,
                  true
                )}</strong>${
          (activeOrder.discountAmount || 0) > 0
            ? ` &bull; Discount: ${formatPeso(activeOrder.discountAmount || 0)}`
            : ""
        }</span>
              </div>
              <button type="button" id="posGenerateReceiptBtn" class="btn btn-red btn-sm">
                Generate Receipt
              </button>
            </div>

            <!-- Automatic Order Payment Link (Matches exact outstanding balance) -->
            <div class="auto-link-strip">
              <div style="min-width:0;flex:1;">
                <strong>Payment Link (#${activeOrder.id}${
          balance > 0 ? ` &bull; ${formatPeso(balance, true)}` : ""
        })</strong>
                <div class="auto-link-url">
                  ${
                    balance <= 0
                      ? `<span style="color:var(--green-text);font-weight:600;">Fully Paid &mdash; No balance due</span>`
                      : autoPaymentUrl
                      ? `<a href="${autoPaymentUrl}" target="_blank" rel="noopener noreferrer">${autoPaymentUrl}</a>`
                      : `<span>Click Generate Payment Link for remaining balance (${formatPeso(
                          balance,
                          true
                        )}).</span>`
                  }
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${
                  balance <= 0
                    ? ""
                    : autoPaymentUrl
                    ? `<button type="button" id="posCopyAutoLinkBtn" class="btn btn-red btn-sm">Copy Link</button>
                       <a href="${autoPaymentUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-light btn-sm" style="text-decoration:none;">Open &#8599;</a>`
                    : `<button type="button" id="posGenAutoLinkBtn" class="btn btn-red btn-sm">Generate Payment Link</button>`
                }
              </div>
            </div>

            ${
              balance > 0 && activeOrder.stage !== "Cancelled"
                ? `<form id="posRecordPaymentForm" novalidate class="compact-subform">
                    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                      <strong style="font-size:0.8rem;">Record Payment</strong>
                      <span style="font-size:0.72rem;color:var(--brand-red);font-weight:700;">Due: ${formatPeso(
                        balance,
                        true
                      )}</span>
                    </div>
                    <div class="form-grid-3">
                      <div class="field">
                        <label for="posPayAmountInput">Amount (\u20B1) *</label>
                        <input type="number" id="posPayAmountInput" min="1" max="${balance}" step="0.01" value="${balance}" required />
                      </div>
                      <div class="field">
                        <label for="posPayMethodSelect">Method</label>
                        <select id="posPayMethodSelect">
                          <option value="Cash" ${manualPayMethod === "Cash" ? "selected" : ""}>Cash</option>
                          <option value="GCash" ${manualPayMethod === "GCash" ? "selected" : ""}>GCash</option>
                          <option value="Bank Transfer" ${manualPayMethod === "Bank Transfer" ? "selected" : ""}>Bank Transfer</option>
                          <option value="Maya" ${manualPayMethod === "Maya" ? "selected" : ""}>Maya</option>
                        </select>
                      </div>
                      <div class="field">
                        <label for="posPayDateInput">Date</label>
                        <input type="date" id="posPayDateInput" value="${getTodayIsoDate()}" />
                      </div>
                    </div>
                    ${
                      showManualRefField
                        ? `<div class="form-grid-2">
                            <div class="field">
                              <label for="posPayRefInput">Reference # ${
                                manualPayMethod === "GCash" ? "*" : "(Optional)"
                              }</label>
                              <input type="text" id="posPayRefInput" placeholder="e.g., 902184756123" />
                            </div>
                            <div class="field">
                              <label for="posPayRemarksInput">Notes</label>
                              <input type="text" id="posPayRemarksInput" placeholder="Optional payment note" />
                            </div>
                          </div>`
                        : `<div class="field">
                            <label for="posPayRemarksInput">Notes</label>
                            <input type="text" id="posPayRemarksInput" placeholder="Optional cash payment note" />
                          </div>`
                    }
                    <div class="module-footer-actions">
                      <button type="submit" class="btn btn-red btn-sm">+ Record Payment</button>
                    </div>
                  </form>`
                : ""
            }

            <div>
              <strong style="font-size:0.75rem;text-transform:uppercase;color:var(--text-secondary);">Payment History (${
                orderPayments.length
              })</strong>
              <div class="table-scroll" style="margin-top:4px;">
                <table class="clean-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Type</th><th>Method</th><th>Amount</th><th>Status</th>
                    </tr>
                  </thead>
                  <tbody>${paymentHistoryRows}</tbody>
                </table>
              </div>
            </div>

            <div class="module-footer-actions">
              <button type="button" id="posGoFulfillmentBtn" class="btn btn-light btn-sm">Order Fulfillment &rarr;</button>
              <button type="button" id="posGoPaymentsBtn" class="btn btn-light btn-sm">Payment Proofs &rarr;</button>
            </div>
          </div>
        </section>`
      : `<section class="module-card">
          <div class="module-top">
            <h2>Order Checkout &amp; Receipt</h2>
            <span class="module-tag tag-blue">No Order Selected</span>
          </div>
          <div class="empty-state-panel">
            <p class="empty-state-title">No custom order yet</p>
            <p class="empty-state-desc">Fill out the form on the left and click <strong>Place Order</strong>.</p>
          </div>
        </section>`;

    // Receipt Modal Pop-Up (Requirement 10)
    const receiptOrder = receiptModalOrderId
      ? ctx.state.orders.find((o) => o.id === receiptModalOrderId) || null
      : null;
    const receiptOrderPayments = receiptOrder
      ? (ctx.state.salesLogbook || []).filter(
          (e) => e.orderId === `#${receiptOrder.id}`
        )
      : [];
    const receiptModalHtml = receiptOrder
      ? `
      <div id="posReceiptModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="posReceiptModalTitle">
        <div class="jm-modal-card jm-receipt-modal">
          <div class="jm-modal-head">
            <h3 id="posReceiptModalTitle">Custom Order Receipt &mdash; #${receiptOrder.id}</h3>
            <button type="button" class="modal-close-btn" id="posCloseReceiptModalBtn" aria-label="Close">&times;</button>
          </div>
          <div class="receipt-modal-preview">
            ${buildOfficialReceiptHtml(receiptOrder, receiptOrderPayments, false)}
          </div>
          <div class="jm-modal-actions" style="flex-wrap:wrap;">
            <button type="button" id="posCopyReceiptSummaryBtn" class="btn btn-light btn-sm">Copy / Share Text</button>
            <button type="button" id="posDownloadReceiptBtn" class="btn btn-light btn-sm">Save Receipt (.html)</button>
            <button type="button" id="posPrintReceiptModalBtn" class="btn btn-red btn-sm">Print Receipt</button>
          </div>
        </div>
      </div>
    `
      : "";

    container.innerHTML = `
      <div class="order-bar-strip">
        <div class="toolbar-group" style="flex:1;">
          <label for="posOrderSelect" style="font-size:0.78rem;font-weight:700;color:var(--text-secondary);">Order:</label>
          <select id="posOrderSelect" class="toolbar-input" style="max-width:300px;" ${
            orders.length === 0 ? "disabled" : ""
          }>${orderOptions}</select>
        </div>
        <div class="toolbar-group">
          ${
            activeOrder
              ? `<button type="button" id="posEditCurrentBtn" class="btn ${
                  formMode === "edit" ? "btn-red" : "btn-light"
                } btn-sm">Edit #${activeOrder.id}</button>`
              : ""
          }
          <button type="button" id="posNewOrderBtn" class="btn ${
            formMode === "create" ? "btn-red" : "btn-light"
          } btn-sm">+ New Order</button>
        </div>
      </div>

      <div class="control-grid-2">
        <!-- LEFT: CREATE / EDIT CUSTOM ORDER -->
        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>${
                formMode === "edit" && activeOrder
                  ? `Edit Order #${activeOrder.id}`
                  : "Create Custom Order"
              }</h2>
              ${renderInfoTip("Enter customer details, jersey specs, sizes, discount, and initial payment. Placing an order automatically generates a payment link.")}
            </div>
            <span class="module-tag tag-red">${
              formMode === "edit" ? "Editing" : "New Order"
            }</span>
          </div>

          <form id="posCreateOrderForm" novalidate>
            <div class="form-grid-2">
              <div class="field">
                <label for="posClientInput">Customer / Team Name *</label>
                <input type="text" id="posClientInput" value="${escapeHtml(
                  draft.clientName
                )}" placeholder="e.g., Cabuyao Eagles" required />
              </div>
              <div class="field">
                <label for="posClientContactInput">Philippine Mobile *</label>
                <input
                  type="tel"
                  id="posClientContactInput"
                  value="${escapeHtml(draft.clientContact)}"
                  maxlength="13"
                  placeholder="${PH_MOBILE_EXAMPLE}"
                  class="${contactErrorMsg ? "input-error" : ""}"
                  required
                />
                <span id="posClientContactError" class="field-error-text">${escapeHtml(contactErrorMsg)}</span>
              </div>
            </div>

            <div class="form-grid-2">
              <div class="field">
                <label for="posSublimationSelect">Apparel Package</label>
                <select id="posSublimationSelect">${packageOptionsHtml}</select>
              </div>
              <div class="field">
                <label for="posColorwayInput">Colorway / Colors</label>
                <input type="text" id="posColorwayInput" value="${escapeHtml(
                  draft.colorway
                )}" placeholder="e.g., Red / Black / Gold" />
              </div>
            </div>

            <div class="form-grid-2">
              <div class="field">
                <label for="posPrintingInput">Printing Method</label>
                <input type="text" id="posPrintingInput" value="${escapeHtml(
                  draft.printingOption
                )}" placeholder="e.g., Full Sublimation + Numbers" />
              </div>
              <div class="field">
                <label for="posDesignDetailsInput">Design Specs</label>
                <input type="text" id="posDesignDetailsInput" value="${escapeHtml(
                  draft.designDetails
                )}" placeholder="e.g., V-neck, chest crest" />
              </div>
            </div>

            <div class="field">
              <label for="posOrderNotesInput">Order Notes</label>
              <input type="text" id="posOrderNotesInput" value="${escapeHtml(
                draft.orderNotes
              )}" placeholder="Optional pickup date or jersey notes" />
            </div>

            <div class="upload-box">
              <input type="file" id="posTemplateInput" accept="image/jpeg,image/png,image/webp,image/*" hidden />
              <div class="upload-left">
                ${
                  draft.jerseyTemplateImage
                    ? `<img src="${escapeHtml(draft.jerseyTemplateImage)}" alt="Template" class="upload-thumb" data-preview-src="${escapeHtml(draft.jerseyTemplateImage)}" data-preview-title="Jersey Template" />`
                    : `<div class="upload-placeholder-icon">+</div>`
                }
                <div class="upload-meta">
                  <span class="upload-title">Jersey Design Template</span>
                  <span class="upload-sub">${escapeHtml(
                    draft.jerseyTemplateName || "Optional mockup (JPG, PNG, WEBP)"
                  )}</span>
                </div>
              </div>
              <div class="upload-actions">
                <button type="button" class="btn btn-light btn-sm" id="posTriggerTemplateBtn">${
                  draft.jerseyTemplateImage ? "Replace" : "Upload"
                }</button>
                ${
                  draft.jerseyTemplateImage
                    ? `<button type="button" class="btn btn-danger-outline btn-sm" id="posRemoveTemplateBtn">Remove</button>`
                    : ""
                }
              </div>
            </div>

            <div class="size-matrix-box">
              <span class="matrix-title">Size Breakdown (XS &ndash; XXL)</span>
              <div class="size-grid">
                <div class="field size-cell"><label for="sizeXS">XS</label><input type="number" id="sizeXS" min="0" step="1" inputmode="numeric" value="${s.XS}" /></div>
                <div class="field size-cell"><label for="sizeS">S</label><input type="number" id="sizeS" min="0" step="1" inputmode="numeric" value="${s.S}" /></div>
                <div class="field size-cell"><label for="sizeM">M</label><input type="number" id="sizeM" min="0" step="1" inputmode="numeric" value="${s.M}" /></div>
                <div class="field size-cell"><label for="sizeL">L</label><input type="number" id="sizeL" min="0" step="1" inputmode="numeric" value="${s.L}" /></div>
                <div class="field size-cell"><label for="sizeXL">XL</label><input type="number" id="sizeXL" min="0" step="1" inputmode="numeric" value="${s.XL}" /></div>
                <div class="field size-cell"><label for="sizeXXL">XXL</label><input type="number" id="sizeXXL" min="0" step="1" inputmode="numeric" value="${s.XXL}" /></div>
              </div>
            </div>

            <div class="form-grid-3">
              <div class="field">
                <label for="posDiscountInput">Discount (\u20B1)</label>
                <input type="number" id="posDiscountInput" min="0" value="${
                  draft.discountAmount
                }" />
              </div>
              <div class="field">
                <label for="posAutoTotalInput">Net Total (\u20B1)</label>
                <input type="number" id="posAutoTotalInput" value="${
                  computed.totalAmount
                }" readonly style="font-weight:800;color:var(--brand-red);background:var(--bg-subtle);" />
              </div>
              ${
                formMode === "create"
                  ? `<div class="field">
                      <label for="posInitialPayInput">Initial Payment (\u20B1)</label>
                      <input type="number" id="posInitialPayInput" min="0" value="${draft.initialPayment}" />
                    </div>`
                  : `<div class="field">
                      <label>Already Paid (\u20B1)</label>
                      <input type="text" value="${formatPeso(
                        activeOrder?.amountPaid || 0,
                        true
                      )}" readonly style="background:var(--bg-subtle);font-weight:700;" />
                    </div>`
              }
            </div>

            ${
              formMode === "create"
                ? `<div class="${showInitialRefField ? "form-grid-2" : ""}">
                    <div class="field">
                      <label for="posInitialPayMethodSelect">Initial Payment Method</label>
                      <select id="posInitialPayMethodSelect">
                        <option value="Cash" ${draft.initialPaymentMethod === "Cash" ? "selected" : ""}>Cash</option>
                        <option value="GCash" ${draft.initialPaymentMethod === "GCash" ? "selected" : ""}>GCash</option>
                        <option value="Bank Transfer" ${draft.initialPaymentMethod === "Bank Transfer" ? "selected" : ""}>Bank Transfer</option>
                        <option value="Maya" ${draft.initialPaymentMethod === "Maya" ? "selected" : ""}>Maya</option>
                      </select>
                    </div>
                    ${
                      showInitialRefField
                        ? `<div class="field" id="posInitialRefFieldWrap">
                            <label for="posInitialPayRefInput">Reference # (${escapeHtml(draft.initialPaymentMethod)})</label>
                            <input type="text" id="posInitialPayRefInput" value="${escapeHtml(draft.initialPaymentRef)}" placeholder="Enter reference number" />
                          </div>`
                        : ""
                    }
                  </div>`
                : ""
            }

            <div class="calc-summary-strip">
              <strong id="posCalcFormula">${computed.totalQty} pcs &times; ${formatPeso(
      currentUnitPrice
    )} = ${formatPeso(computed.totalAmount, true)}</strong>
              <button type="submit" class="btn btn-red">${
                formMode === "edit" ? "Save Order Changes" : "Place Order"
              }</button>
            </div>
          </form>
        </section>

        ${rightPanelHtml}
      </div>

      ${receiptModalHtml}
    `;
  }

  // ---------------- Event Listeners ----------------
  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "posClientInput") draft.clientName = target.value;
    else if (target.id === "posClientContactInput") {
      const sanitized = sanitizePhMobileInput(target.value);
      if (sanitized !== target.value) target.value = sanitized;
      draft.clientContact = sanitized;
      const check = validatePhMobileNumber(sanitized, true);
      contactErrorMsg = !sanitized
        ? ""
        : check.valid
        ? ""
        : check.error || PH_MOBILE_ERROR_MESSAGE;
      target.classList.toggle("input-error", Boolean(contactErrorMsg));
      target.classList.toggle("input-valid", check.valid && Boolean(sanitized));
      const errEl = document.getElementById("posClientContactError");
      if (errEl) errEl.textContent = contactErrorMsg;
    } else if (target.id === "posColorwayInput") draft.colorway = target.value;
    else if (target.id === "posPrintingInput") draft.printingOption = target.value;
    else if (target.id === "posDesignDetailsInput")
      draft.designDetails = target.value;
    else if (target.id === "posOrderNotesInput") draft.orderNotes = target.value;
    else if (target.id === "posInitialPayInput") {
      draft.initialPayment = Math.max(0, Number(target.value) || 0);
    } else if (target.id === "posInitialPayRefInput") {
      draft.initialPaymentRef = target.value;
    } else if (target.id === "posDiscountInput") {
      draft.discountAmount = Math.max(0, Number(target.value) || 0);
      updateLiveCalculations();
    } else if (target.id.startsWith("size")) {
      const key = target.id.replace("size", "") as keyof SizeBreakdown;
      if (key in draft.sizes) {
        const raw = target.value.trim();
        const qty = raw === "" ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
        draft.sizes[key] = qty;
        // Strip accidental leading zeros like "01" -> "1" while keeping empty editable
        if (raw !== "" && raw !== String(qty)) {
          target.value = String(qty);
        }
        updateLiveCalculations();
      }
    }
  });

  container?.addEventListener("focusin", (e) => {
    const target = e.target as HTMLInputElement;
    if (
      target.tagName === "INPUT" &&
      (target.id.startsWith("size") ||
        target.id === "posDiscountInput" ||
        target.id === "posInitialPayInput") &&
      target.value === "0"
    ) {
      target.select();
    }
  });

  container?.addEventListener("focusout", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "posClientContactInput") {
      const check = validatePhMobileNumber(target.value, true);
      if (check.valid && check.normalized) {
        target.value = check.normalized;
        draft.clientContact = check.normalized;
        contactErrorMsg = "";
        target.classList.remove("input-error");
        target.classList.add("input-valid");
        const errEl = document.getElementById("posClientContactError");
        if (errEl) errEl.textContent = "";
      }
    } else if (target.id.startsWith("size") && target.value.trim() === "") {
      target.value = "0";
    }
  });

  container?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    if (target.id === "posOrderSelect") {
      ctx.state.selectedOrderId = target.value;
      if (formMode === "edit") {
        const chosen = getSelectedOrder(ctx.state);
        draft = chosen ? createDraftFromOrder(chosen) : createBlankDraft();
      }
      ctx.refreshAll();
      return;
    }

    if (target.id === "posSublimationSelect") {
      draft.sublimationType = target.value;
      updateLiveCalculations();
      return;
    }

    if (target.id === "posInitialPayMethodSelect") {
      draft.initialPaymentMethod = target.value as PaymentMethod;
      if (draft.initialPaymentMethod === "Cash") {
        draft.initialPaymentRef = "";
      }
      render();
      return;
    }

    if (target.id === "posPayMethodSelect") {
      manualPayMethod = target.value as PaymentMethod;
      render();
      return;
    }

    if (target.id === "posTemplateInput") {
      const file = (target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        draft.jerseyTemplateImage = await compressImageFile(file, 640, 0.82);
        draft.jerseyTemplateName = file.name;
        render();
      } catch (err) {
        logError("POS", "Failed to compress jersey template.", err);
        ctx.showToast("Could not load template image.");
      }
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (handleImagePreviewClick(target, ctx.openImagePreview, "Design Template")) {
      return;
    }

    if (target.closest("#posNewOrderBtn")) {
      formMode = "create";
      draft = createBlankDraft();
      contactErrorMsg = "";
      render();
      return;
    }

    if (target.closest("#posEditCurrentBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (active) {
        formMode = "edit";
        draft = createDraftFromOrder(active);
        contactErrorMsg = "";
        render();
      }
      return;
    }

    if (target.closest("#posTriggerTemplateBtn")) {
      document.getElementById("posTemplateInput")?.click();
      return;
    }

    if (target.closest("#posRemoveTemplateBtn")) {
      draft.jerseyTemplateImage = undefined;
      draft.jerseyTemplateName = undefined;
      render();
      return;
    }

    if (target.closest("#posGenerateReceiptBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (!active) return;
      receiptModalOrderId = active.id;
      render();
      return;
    }

    if (
      target.closest("#posCloseReceiptModalBtn") ||
      target.id === "posReceiptModal"
    ) {
      receiptModalOrderId = null;
      render();
      return;
    }

    if (target.closest("#posPrintReceiptModalBtn")) {
      const ord = ctx.state.orders.find((o) => o.id === receiptModalOrderId);
      if (!ord) return;
      const pays = (ctx.state.salesLogbook || []).filter(
        (p) => p.orderId === `#${ord.id}`
      );
      ctx.printHtml(buildOfficialReceiptHtml(ord, pays, false));
      return;
    }

    if (target.closest("#posDownloadReceiptBtn")) {
      const ord = ctx.state.orders.find((o) => o.id === receiptModalOrderId);
      if (!ord) return;
      const pays = (ctx.state.salesLogbook || []).filter(
        (p) => p.orderId === `#${ord.id}`
      );
      const htmlDoc = buildOfficialReceiptHtml(ord, pays, true);
      const blob = new Blob([htmlDoc], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `JM-Maker-Receipt-Order-${ord.id}.html`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ctx.showToast(`Receipt saved for Order #${ord.id}.`);
      return;
    }

    if (target.closest("#posCopyReceiptSummaryBtn")) {
      const ord = ctx.state.orders.find((o) => o.id === receiptModalOrderId);
      if (!ord) return;
      const bal = Math.max(0, ord.totalAmount - ord.amountPaid);
      const status =
        ord.totalAmount > 0 && ord.amountPaid >= ord.totalAmount
          ? "PAID"
          : `TO PAY (${formatPeso(bal, true)})`;
      const summary = [
        `JM MAKER SPORTSWEAR — OFFICIAL RECEIPT`,
        `Order #${ord.id} | Customer: ${ord.clientName}`,
        `Item: ${ord.sublimationType} (${ord.totalQty} pcs: ${formatSizeSummary(ord.sizes)})`,
        `Total: ${formatPeso(ord.totalAmount, true)} | Paid: ${formatPeso(ord.amountPaid, true)}`,
        `Remaining Balance: ${formatPeso(bal, true)} | Status: ${status}`,
        `Date: ${ord.createdAt}`,
      ].join("\n");
      const ok = await copyToClipboard(summary);
      ctx.showToast(ok ? "Receipt summary copied to clipboard." : "Unable to copy.");
      return;
    }

    if (target.closest("#posCopyAutoLinkBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (!active) return;
      const url = ensureAutoLinkForOrder(active);
      if (url) {
        const ok = await copyToClipboard(url);
        ctx.showToast(
          ok
            ? `Payment link copied for Order #${active.id}.`
            : "Could not copy link."
        );
      }
      return;
    }

    if (target.closest("#posGenAutoLinkBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (!active) return;
      const url = ensureAutoLinkForOrder(active);
      if (url) {
        ctx.refreshAll();
        ctx.showToast(`Payment link generated for Order #${active.id}.`);
      }
      return;
    }

    if (target.closest("#posGoFulfillmentBtn")) {
      ctx.navigateTo("workflow", getSelectedOrder(ctx.state)?.id);
      return;
    }

    if (target.closest("#posGoPaymentsBtn")) {
      ctx.navigateTo("payment-proofs", getSelectedOrder(ctx.state)?.id);
    }
  });

  container?.addEventListener("submit", async (e) => {
    const form = e.target as HTMLFormElement;

    // 1. Record Manual Order Payment
    if (form.id === "posRecordPaymentForm") {
      e.preventDefault();
      if (isSubmittingPayment) return;
      const active = getSelectedOrder(ctx.state);
      if (!active) return;

      const amount = Number(
        (document.getElementById("posPayAmountInput") as HTMLInputElement | null)
          ?.value || "0"
      );
      const method = (
        (document.getElementById("posPayMethodSelect") as HTMLSelectElement | null)
          ?.value || "Cash"
      ) as PaymentMethod;
      const paymentDate =
        (document.getElementById("posPayDateInput") as HTMLInputElement | null)
          ?.value || getTodayIsoDate();
      const refNum =
        method === "Cash"
          ? ""
          : (document.getElementById("posPayRefInput") as HTMLInputElement | null)
              ?.value || "";
      const remarks =
        (document.getElementById("posPayRemarksInput") as HTMLInputElement | null)
          ?.value || "";

      isSubmittingPayment = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: "Record Payment",
          message: `Are you sure you want to record a ${method} payment of ${formatPeso(
            amount,
            true
          )} for Order #${active.id}?`,
          confirmLabel: "Confirm",
        });
        if (!confirmed) return;

        const result = recordManualOrderPayment(ctx.state, {
          orderId: active.id,
          amount,
          paymentMethod: method,
          referenceNumber: refNum,
          paymentDate,
          remarks,
        });

        if (!result.success) {
          ctx.showToast(result.error || "Unable to record payment.");
          return;
        }

        // Sync or revoke any active payment link to reflect updated balance
        const updatedBal = computeRemainingBalance(
          active.totalAmount,
          active.amountPaid
        );
        (ctx.state.paymentVerificationLinks || []).forEach((lnk) => {
          if (lnk.orderId === active.id && lnk.status === "Active") {
            if (updatedBal <= 0) {
              lnk.status = "Revoked";
            } else {
              lnk.expectedAmount = updatedBal;
            }
          }
        });

        ctx.refreshAll();
        ctx.showToast(
          `Payment recorded (${formatPeso(amount, true)}). Status: ${
            result.paymentStatus === "Fully Paid" ? "PAID" : "TO PAY"
          }.`
        );
      } finally {
        isSubmittingPayment = false;
      }
      return;
    }

    // 2. Place New Custom Order OR Update Existing Order
    if (form.id !== "posCreateOrderForm") return;
    e.preventDefault();
    if (isSubmittingOrder) return;

    const clientName = draft.clientName.trim();
    if (!clientName) {
      ctx.showToast("Please enter the customer / team name.");
      return;
    }

    // Strict Philippine +63 mobile number validation (Requirement 16)
    const phoneCheck = validatePhMobileNumber(draft.clientContact, true);
    if (!phoneCheck.valid) {
      contactErrorMsg = phoneCheck.error || PH_MOBILE_ERROR_MESSAGE;
      render();
      ctx.showToast(contactErrorMsg);
      return;
    }
    contactErrorMsg = "";
    const validPhone = phoneCheck.normalized;

    const unitPrice = SUBLIMATION_PRICES[draft.sublimationType] || 800;
    const computed = computeOrderTotals(
      draft.sizes,
      unitPrice,
      draft.discountAmount
    );
    if (computed.totalQty < 1) {
      ctx.showToast("Enter at least 1 jersey piece in the size breakdown.");
      return;
    }

    if (formMode === "edit") {
      const existing = getSelectedOrder(ctx.state);
      if (!existing) return;
      if (computed.totalAmount < existing.amountPaid) {
        ctx.showToast(
          `Order total cannot be lower than already paid amount (${formatPeso(
            existing.amountPaid,
            true
          )}).`
        );
        return;
      }

      isSubmittingOrder = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: "Update Custom Order",
          message: `Are you sure you want to save updates to Order #${existing.id} (${clientName})?`,
          confirmLabel: "Confirm",
        });
        if (!confirmed) return;

        existing.clientName = clientName;
        existing.clientContact = validPhone;
        existing.sublimationType = draft.sublimationType;
        existing.designDetails = draft.designDetails.trim();
        existing.colorway = draft.colorway.trim() || "Standard Colorway";
        existing.printingOption = draft.printingOption.trim() || "Full Sublimation";
        existing.orderNotes = draft.orderNotes.trim();
        existing.unitPrice = unitPrice;
        existing.sizes = { ...draft.sizes };
        existing.totalQty = computed.totalQty;
        existing.discountAmount = computed.discountAmount;
        existing.totalAmount = computed.totalAmount;
        existing.jerseyTemplateImage = draft.jerseyTemplateImage;
        existing.jerseyTemplateName = draft.jerseyTemplateName;

        // Keep any active payment link synced with the revised balance
        const revisedBalance = computeRemainingBalance(
          existing.totalAmount,
          existing.amountPaid
        );
        (ctx.state.paymentVerificationLinks || []).forEach((lnk) => {
          if (lnk.orderId === existing.id && lnk.status === "Active") {
            if (revisedBalance <= 0) {
              lnk.status = "Revoked";
            } else {
              lnk.expectedAmount = revisedBalance;
              lnk.buyerName = existing.clientName;
            }
          }
        });

        appendAuditLog(
          ctx.state,
          "POS",
          `Updated Order #${existing.id} (${clientName}).`,
          {
            actionType: "order_update",
            relatedOrderId: existing.id,
            recordAffected: `Order #${existing.id}`,
          }
        );

        formMode = "create";
        draft = createBlankDraft();
        ctx.refreshAll();
        ctx.showToast(`Order #${existing.id} updated.`);
      } finally {
        isSubmittingOrder = false;
      }
      return;
    }

    // Validate Initial Payment on New Order
    const initPay = Math.min(
      computed.totalAmount,
      Math.max(0, Number(draft.initialPayment) || 0)
    );
    const payMethod: PaymentMethod = draft.initialPaymentMethod || "Cash";
    const normRef =
      payMethod === "Cash" ? "" : normalizePaymentRef(draft.initialPaymentRef);

    if (initPay > 0 && payMethod === "GCash" && normRef.length < 4) {
      ctx.showToast("Enter the GCash reference number for initial GCash payment.");
      return;
    }
    if (normRef && hasDuplicatePaymentReference(ctx.state, normRef)) {
      ctx.showToast(`Duplicate reference number "${normRef}" already exists.`);
      return;
    }

    // Confirmation Pop-Up (Requirement 14) with double-submit protection
    isSubmittingOrder = true;
    try {
      const confirmed = await ctx.confirmAction({
        title: "Place Custom Order",
        message: `Are you sure you want to place this order for ${clientName} (${
          computed.totalQty
        } pcs, ${formatPeso(computed.totalAmount, true)})?`,
        confirmLabel: "Confirm",
      });
      if (!confirmed) return;

      const newId = generateNextFourDigitOrderId(ctx.state);
      const newOrder: CustomOrder = {
        id: newId,
        clientName,
        clientContact: validPhone,
        sublimationType: draft.sublimationType,
        designDetails: draft.designDetails.trim(),
        colorway: draft.colorway.trim() || "Standard Colorway",
        printingOption: draft.printingOption.trim() || "Full Sublimation",
        orderNotes: draft.orderNotes.trim(),
        unitPrice,
        sizes: { ...draft.sizes },
        totalQty: computed.totalQty,
        discountAmount: computed.discountAmount,
        totalAmount: computed.totalAmount,
        amountPaid: initPay,
        stage: "Order Received",
        specsVerified: false,
        fulfillmentChecklist: createEmptyFulfillmentChecklist(),
        fulfillmentEditHistory: [],
        createdAt: getTodayIsoDate(),
        jerseyTemplateImage: draft.jerseyTemplateImage,
        jerseyTemplateName: draft.jerseyTemplateName,
      };

      ctx.state.orders.unshift(newOrder);
      ctx.state.selectedOrderId = newOrder.id;

      if (initPay > 0) {
        const remBal = Math.max(0, computed.totalAmount - initPay);
        const payType: LogbookPaymentType =
          remBal === 0 ? "Full Payment" : "Downpayment";
        appendLogbookEntry(ctx.state, {
          orderId: `#${newOrder.id}`,
          clientName: newOrder.clientName,
          particulars: `${newOrder.sublimationType} (${formatSizeSummary(
            newOrder.sizes
          )})`,
          qty: newOrder.totalQty,
          unitPrice: newOrder.unitPrice,
          paymentType: payType,
          paymentMethod: payMethod,
          referenceNumber: normRef || undefined,
          amountPaid: initPay,
          balanceRemaining: remBal,
          remarks: `${payType} via ${payMethod}`,
        });
      }

      // Automatically generate tokenized payment link for this custom order (Requirement 9)
      ensureAutoLinkForOrder(newOrder);

      pushNotification(ctx.state, {
        title: `New Order #${newOrder.id}`,
        message: `${newOrder.clientName} (${newOrder.totalQty} pcs • ${formatPeso(
          newOrder.totalAmount,
          true
        )}) placed.`,
        category: "Orders & Payments",
        severity: "info",
        targetPage: "workflow",
        linkedOrderId: newOrder.id,
      });

      appendAuditLog(
        ctx.state,
        "Orders",
        `Placed Order #${newOrder.id} for ${newOrder.clientName} at ${formatTimeNow()}.`,
        {
          actionType: "order_update",
          relatedOrderId: newOrder.id,
          recordAffected: `Order #${newOrder.id}`,
        }
      );

      draft = createBlankDraft();
      ctx.refreshAll();
      ctx.showToast(
        `Order #${newOrder.id} placed and payment link auto-generated!`
      );
    } finally {
      isSubmittingOrder = false;
    }
  });

  return { render };
}
