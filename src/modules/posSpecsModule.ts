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
  addCustomMultiValues,
  formatMultiValues,
  parseMultiValues,
  PREDEFINED_DESIGN_SPECS,
  PREDEFINED_JERSEY_COLORS,
  removeMultiValue,
  renderMultiSelectPickerHtml,
  renderMultiValueBadgesHtml,
  toggleMultiValue,
} from "../components/multiSelectPicker";
import {
  DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES,
  DEFAULT_LOGO_PATH,
  normalizeCustomSizeCode,
  ORDER_PACKAGE_OPTIONS,
  sortSizeCodes,
  STANDARD_SIZES,
  SUBLIMATION_PRICES,
} from "../config/constants";
import { isSupabaseConfigured } from "../lib/supabaseClient";
import { getOwnerSession } from "../services/authService";
import { paymentAdapter } from "../services/paymentAdapter";
import { generateNextFourDigitOrderId } from "../services/paymentLinkService";
import { isPaymentLinkExpired } from "../services/paymentValidation";
import {
  removeImageFromSupabaseStorage,
  uploadImageToSupabaseStorage,
} from "../services/storageService";
import { isUuid } from "../services/supabaseMappers";
import {
  applyAuthorizedOrderDiscountInSupabase,
  flushSupabaseStateSync,
  getAuthorizedDiscountPercentagesFromSupabase,
  recordOrderPaymentInSupabase,
  recordWalkInStockSaleInSupabase,
  updateAuthorizedDiscountPercentagesInSupabase,
} from "../services/supabaseRepository";
import {
  appendAuditLog,
  appendLogbookEntry,
  createEmptyFulfillmentChecklist,
  findOrCreateCustomer,
  getSelectedOrder,
  hasDuplicatePaymentReference,
  normalizePaymentRef,
  pushNotification,
  recordFinishedGoodsSale,
  recordManualOrderPayment,
  syncOrderFinancialState,
} from "../store/systemStore";
import type {
  CustomOrder,
  LogbookPaymentType,
  PaymentMethod,
  SalesCategory,
  SizeBreakdown,
} from "../types/system.types";
import {
  computeOrderTotals,
  computeRemainingBalance,
  getOrderFinancialSummary,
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
import { renderInfoTip } from "../utils/infoTip";
import { renderJerseyOrderIcon, renderPesoPaymentIcon } from "../utils/icons";
import { logError } from "../utils/logger";
import {
  PH_MOBILE_ERROR_MESSAGE,
  PH_MOBILE_EXAMPLE,
  sanitizePhMobileInput,
  validatePhMobileNumber,
} from "../utils/phoneValidation";
import type { ModuleContext } from "./moduleTypes";

interface OrderFormDraft {
  customerId?: string;
  clientName: string;
  teamName: string;
  clientContact: string;
  sublimationType: string;
  designDetails: string;
  colorway: string;
  printingOption: string;
  orderNotes: string;
  discountPercentage: number;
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
    customerId: undefined,
    clientName: "",
    teamName: "",
    clientContact: "",
    sublimationType: ORDER_PACKAGE_OPTIONS[0].label,
    designDetails: "",
    colorway: "",
    printingOption: "",
    orderNotes: "",
    discountPercentage: 0,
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
    customerId: order.customerId,
    clientName: order.clientName,
    teamName: order.teamName || "",
    clientContact: order.clientContact || "",
    sublimationType: order.sublimationType,
    designDetails: order.designDetails || "",
    colorway: order.colorway,
    printingOption: order.printingOption,
    orderNotes: order.orderNotes || "",
    discountPercentage: order.discountPercentage || 0,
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
  const fin = getOrderFinancialSummary(order);
  const balance = fin.remainingBalance;
  const isVerifiedPaid = fin.isFullyPaid;
  const receiptStatusLabel = fin.isFullyPaid
    ? "PAID"
    : fin.isPartiallyPaid
    ? "PARTIALLY PAID"
    : "TO PAY";
  const receiptStatusCls = fin.isFullyPaid
    ? "stamp-paid"
    : fin.isPartiallyPaid
    ? "stamp-partial"
    : "stamp-topay";
  const receiptNo =
    orderPayments[0]?.orNumber ||
    `RCPT-${new Date().getFullYear()}-${order.id}`;
  const txnDate = orderPayments[0]?.isoDate || order.createdAt || getTodayIsoDate();
  const grossSubtotal = roundCurrency(
    order.totalAmount + (order.discountAmount || 0)
  );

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
              <td class="rcpt-col-date">${escapeHtml(p.isoDate)}</td>
              <td class="rcpt-col-desc">
                <div class="rcpt-pay-type">${escapeHtml(p.paymentType)}</div>
                <div class="rcpt-pay-meta">${escapeHtml(p.paymentMethod || "Cash")}${
              p.referenceNumber ? ` &bull; Ref: ${escapeHtml(p.referenceNumber)}` : ""
            }</div>
              </td>
              <td class="rcpt-col-amt">${formatPeso(p.amountPaid, true)}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="3" class="rcpt-empty-cell">No verified payments recorded yet.</td></tr>`;

  const bodyContent = `
    <div class="print-box receipt-doc-box receipt-portrait-sheet">
      <div class="rcpt-header-vertical">
        <img src="${DEFAULT_LOGO_PATH}" alt="JM Maker Sportswear" class="receipt-brand-logo" />
        <h2 class="rcpt-brand-name">JM MAKER SPORTSWEAR</h2>
        <div class="rcpt-brand-sub">Customized Jersey Manufacturing &amp; Sublimation Printing</div>
        <div class="rcpt-brand-sub">Cabuyao, Laguna, Philippines</div>
        <div class="rcpt-doc-title">OFFICIAL CUSTOMER RECEIPT</div>
        <div class="receipt-status-stamp ${receiptStatusCls}">${receiptStatusLabel}</div>
      </div>

      <div class="rcpt-section-block">
        <div class="rcpt-kv-row"><span class="rcpt-k">Receipt / Txn No.</span><strong class="rcpt-v">${escapeHtml(receiptNo)}</strong></div>
        <div class="rcpt-kv-row"><span class="rcpt-k">Order Number</span><strong class="rcpt-v">#${escapeHtml(order.id)}</strong></div>
        <div class="rcpt-kv-row"><span class="rcpt-k">Transaction Date</span><strong class="rcpt-v">${escapeHtml(txnDate)}</strong></div>
        <div class="rcpt-kv-row"><span class="rcpt-k">Sales Category</span><strong class="rcpt-v">Custom Order</strong></div>
        <div class="rcpt-kv-row"><span class="rcpt-k">Customer Name</span><strong class="rcpt-v">${escapeHtml(order.clientName)}</strong></div>
        ${
          order.teamName
            ? `<div class="rcpt-kv-row"><span class="rcpt-k">Team / Organization</span><strong class="rcpt-v">${escapeHtml(order.teamName)}</strong></div>`
            : ""
        }
        ${
          order.clientContact
            ? `<div class="rcpt-kv-row"><span class="rcpt-k">Contact Number</span><strong class="rcpt-v">${escapeHtml(order.clientContact)}</strong></div>`
            : ""
        }
      </div>

      <div class="rcpt-divider"></div>

      <div class="rcpt-section-label">Order Details</div>
      <div class="rcpt-item-card">
        <div class="rcpt-item-title">${escapeHtml(order.sublimationType)}</div>
        <div class="rcpt-item-meta">${escapeHtml(order.colorway)} &bull; ${escapeHtml(order.printingOption)}</div>
        ${
          order.designDetails
            ? `<div class="rcpt-item-meta">Design: ${escapeHtml(order.designDetails)}</div>`
            : ""
        }
        ${
          order.orderNotes
            ? `<div class="rcpt-item-meta">Notes: ${escapeHtml(order.orderNotes)}</div>`
            : ""
        }
        <div class="rcpt-item-meta"><strong>Sizes:</strong> ${escapeHtml(formatSizeSummary(order.sizes))}</div>
        <div class="rcpt-item-pricing">
          <span>${order.totalQty} pcs &times; ${formatPeso(order.unitPrice, true)}</span>
          <strong>${formatPeso(grossSubtotal, true)}</strong>
        </div>
      </div>

      <div class="rcpt-divider"></div>

      <div class="rcpt-section-label">Payment Summary</div>
      <div class="receipt-totals-box rcpt-portrait-totals">
        <div class="receipt-total-row">
          <span>Subtotal</span>
          <span class="rcpt-num">${formatPeso(grossSubtotal, true)}</span>
        </div>
        ${
          (order.discountAmount || 0) > 0
            ? `<div class="receipt-total-row">
                <span>Discount</span>
                <span class="rcpt-num">&minus;${formatPeso(order.discountAmount || 0, true)}</span>
              </div>`
            : ""
        }
        <div class="receipt-total-row rcpt-strong-row">
          <span>Total Order Amount</span>
          <strong class="rcpt-num">${formatPeso(fin.totalAmount, true)}</strong>
        </div>
        ${
          initialPayEntry
            ? `<div class="receipt-total-row">
                <span>Initial Payment (${escapeHtml(initialPayEntry.paymentMethod || "Cash")})</span>
                <span class="rcpt-num">${formatPeso(initialPayEntry.amountPaid, true)}</span>
              </div>`
            : ""
        }
        ${
          additionalVerifiedPaid > 0
            ? `<div class="receipt-total-row">
                <span>Additional Verified Payments</span>
                <span class="rcpt-num">${formatPeso(additionalVerifiedPaid, true)}</span>
              </div>`
            : ""
        }
        <div class="receipt-total-row rcpt-strong-row">
          <span>Total Verified Payments</span>
          <strong class="rcpt-num" style="color:#15803d;">${formatPeso(fin.verifiedPaid, true)}</strong>
        </div>
        <div class="receipt-total-row receipt-balance-line">
          <span>${isVerifiedPaid ? "Remaining Balance" : "Remaining Balance (Due)"}</span>
          <strong class="rcpt-num" style="color:${isVerifiedPaid ? "#15803d" : "#b91c1c"};">${formatPeso(balance, true)}</strong>
        </div>
        <div class="receipt-total-row rcpt-status-line">
          <span>Payment Status</span>
          <strong style="color:${isVerifiedPaid ? "#15803d" : "#b45309"};">${receiptStatusLabel}</strong>
        </div>
      </div>

      <div class="rcpt-divider"></div>

      <div class="rcpt-section-label">Verified Payment History (${orderPayments.length})</div>
      <table class="rcpt-history-table">
        <thead>
          <tr>
            <th class="rcpt-col-date">Date</th>
            <th class="rcpt-col-desc">Payment Details</th>
            <th class="rcpt-col-amt">Amount</th>
          </tr>
        </thead>
        <tbody>${paymentRows}</tbody>
      </table>

      <div class="rcpt-footer-note">
        <div>Thank you for trusting JM Maker Sportswear!</div>
        <div>Status reflects owner-verified payments only.</div>
      </div>
    </div>
  `;

  if (!isStandaloneDocument) return bodyContent;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Receipt ${escapeHtml(receiptNo)} — JM Maker Sportswear</title>
  <style>
    @page { size: portrait; margin: 8mm; }
    * { box-sizing: border-box; }
    body { font-family: Inter, "Segoe UI", Arial, sans-serif; background: #f1f5f9; color: #111827; margin: 0; padding: 16px; }
    .receipt-portrait-sheet { width: 100%; max-width: 440px; margin: 0 auto; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px 18px; }
    .rcpt-header-vertical { text-align: center; padding-bottom: 9px; border-bottom: 2px solid #b71c1c; margin-bottom: 9px; }
    .receipt-brand-logo { width: 46px; height: 46px; border-radius: 50%; object-fit: cover; border: 2px solid #b71c1c; margin: 0 auto 5px; display: block; }
    .rcpt-brand-name { margin: 0; font-size: 1.02rem; font-weight: 800; letter-spacing: 0.05em; color: #111827; }
    .rcpt-brand-sub { font-size: 0.72rem; color: #475569; line-height: 1.3; }
    .rcpt-doc-title { margin-top: 6px; font-size: 0.74rem; font-weight: 800; letter-spacing: 0.1em; color: #b71c1c; }
    .receipt-status-stamp { display: inline-block; margin-top: 6px; padding: 3px 13px; border-radius: 999px; font-weight: 800; font-size: 0.75rem; letter-spacing: 0.06em; }
    .stamp-paid { background: #dcfce7; color: #15803d; border: 1.5px solid #86efac; }
    .stamp-partial { background: #dbeafe; color: #1d4ed8; border: 1.5px solid #93c5fd; }
    .stamp-topay { background: #fef3c7; color: #b45309; border: 1.5px solid #fcd34d; }
    .rcpt-section-block { display: flex; flex-direction: column; gap: 4px; font-size: 0.79rem; }
    .rcpt-kv-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
    .rcpt-k { color: #64748b; flex-shrink: 0; }
    .rcpt-v { color: #111827; text-align: right; word-break: break-word; }
    .rcpt-divider { border-top: 1px dashed #cbd5e1; margin: 8px 0; }
    .rcpt-section-label { font-size: 0.7rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; color: #475569; margin-bottom: 5px; }
    .rcpt-item-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 10px; }
    .rcpt-item-title { font-weight: 800; font-size: 0.86rem; color: #111827; margin-bottom: 2px; word-break: break-word; }
    .rcpt-item-meta { font-size: 0.74rem; color: #475569; line-height: 1.35; word-break: break-word; }
    .rcpt-item-pricing { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; margin-top: 6px; padding-top: 5px; border-top: 1px solid #e2e8f0; font-size: 0.82rem; font-variant-numeric: tabular-nums; }
    .rcpt-portrait-totals { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 10px; max-width: 100%; margin: 0; }
    .receipt-total-row { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 2px 0; font-size: 0.8rem; }
    .rcpt-num { font-variant-numeric: tabular-nums; white-space: nowrap; text-align: right; }
    .rcpt-strong-row { font-weight: 700; }
    .receipt-balance-line { border-top: 1.5px solid #cbd5e1; margin-top: 4px; padding-top: 5px; font-size: 0.88rem; font-weight: 800; }
    .rcpt-status-line { margin-top: 2px; font-size: 0.82rem; }
    .rcpt-history-table { width: 100%; border-collapse: collapse; font-size: 0.76rem; table-layout: fixed; }
    .rcpt-history-table th { text-align: left; font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.04em; color: #475569; padding: 5px 5px; border-bottom: 1.5px solid #cbd5e1; background: #f8fafc; }
    .rcpt-history-table td { padding: 5px 5px; border-bottom: 1px solid #e2e8f0; vertical-align: top; word-break: break-word; }
    .rcpt-col-date { width: 26%; white-space: nowrap; }
    .rcpt-col-desc { width: 47%; }
    .rcpt-col-amt { width: 27%; text-align: right !important; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .rcpt-pay-type { font-weight: 700; color: #111827; }
    .rcpt-pay-meta { font-size: 0.71rem; color: #64748b; margin-top: 1px; }
    .rcpt-empty-cell { text-align: center; color: #64748b; padding: 8px; }
    .rcpt-footer-note { margin-top: 9px; padding-top: 7px; border-top: 1px dashed #cbd5e1; text-align: center; font-size: 0.7rem; color: #64748b; line-height: 1.4; }
    @media print {
      body { background: #ffffff; padding: 0; }
      .receipt-portrait-sheet { border: none; border-radius: 0; max-width: 100%; padding: 3mm; }
    }
  </style>
</head>
<body>${bodyContent}</body>
</html>`;
}

export function initPosSpecsModule(ctx: ModuleContext): { render: () => void } {
  const container = document.getElementById("posSpecsPageContent");
  let posSalesCategory: SalesCategory = "custom_orders";
  let formMode: "create" | "edit" = "create";
  let draft: OrderFormDraft = createBlankDraft();
  let customerNameErrorMsg = "";
  let contactErrorMsg = "";
  const touchedFields = new Set<string>();
  let receiptModalOrderId: string | null = null;
  let manualPayMethod: PaymentMethod = "Cash";
  let isSubmittingOrder = false;
  let isSubmittingPayment = false;
  // Finished Goods Quick Sale state inside POS
  let fgItemId = "";
  let fgSizeCode = "";
  let fgQty = 1;
  let fgClientName = "";
  let fgPayMethod: PaymentMethod = "Cash";
  let fgPayRef = "";
  let fgRemarks = "";
  let fgDiscountPct = 0;
  let isSubmittingFgSale = false;
  // Owner-configured authorized discount percentages
  let authorizedDiscounts: number[] = [
    ...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES,
  ];
  let discountConfigModalOpen = false;
  let hasLoadedDiscounts = false;

  async function syncAuthorizedDiscountsAsync(): Promise<void> {
    if (!isSupabaseConfigured()) return;
    authorizedDiscounts = await getAuthorizedDiscountPercentagesFromSupabase();
    hasLoadedDiscounts = true;
    render();
  }

  function computeDraftDiscountAmount(unitPrice: number): number {
    const grossQty = Object.values(draft.sizes).reduce(
      (s, n) => s + Math.max(0, Math.floor(Number(n) || 0)),
      0
    );
    const grossSubtotal = roundCurrency(grossQty * unitPrice);
    if (draft.discountPercentage > 0) {
      return roundCurrency((grossSubtotal * draft.discountPercentage) / 100);
    }
    return 0;
  }

  function renderDiscountPctOptionsHtml(selectedPct: number): string {
    const list = Array.from(
      new Set([...authorizedDiscounts, selectedPct])
    ).sort((a, b) => a - b);
    return list
      .map(
        (pct) =>
          `<option value="${pct}" ${selectedPct === pct ? "selected" : ""}>${
            pct === 0 ? "0% (No Discount)" : `${pct}% Authorized`
          }</option>`
      )
      .join("");
  }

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
    draft.discountAmount = computeDraftDiscountAmount(unitPrice);
    const computed = computeOrderTotals(
      draft.sizes,
      unitPrice,
      draft.discountAmount
    );
    const totalField = document.getElementById(
      "posAutoTotalInput"
    ) as HTMLInputElement | null;
    if (totalField) totalField.value = String(computed.totalAmount);

    const discAmtLabel = document.getElementById("posDiscountAmtPreview");
    if (discAmtLabel) {
      discAmtLabel.textContent =
        computed.discountAmount > 0
          ? `Discount: -${formatPeso(computed.discountAmount, true)}`
          : "No discount applied";
    }

    const badgeEl = document.getElementById("posSizeTotalBadge");
    if (badgeEl) {
      badgeEl.textContent = `Total Pieces: ${computed.totalQty} pcs`;
      badgeEl.className = `status-pill ${
        computed.totalQty > 0 ? "status-available" : "status-pending"
      }`;
    }

    const calcFormulaEl = document.getElementById("posCalcFormula");
    if (calcFormulaEl) {
      calcFormulaEl.textContent = `${computed.totalQty} pcs \u00D7 ${formatPeso(
        unitPrice
      )}${
        computed.discountAmount > 0
          ? ` \u2212 Discount ${draft.discountPercentage}% (${formatPeso(
              computed.discountAmount
            )})`
          : ""
      } = ${formatPeso(computed.totalAmount, true)}`;
    }
  }

  function getPosSizeKeys(): string[] {
    return sortSizeCodes([
      ...STANDARD_SIZES,
      ...Object.keys(draft.sizes || {}),
    ]);
  }

  function renderPosSizeMatrixHtml(): string {
    const unitPrice = SUBLIMATION_PRICES[draft.sublimationType] || 800;
    if (draft.discountPercentage > 0) {
      draft.discountAmount = computeDraftDiscountAmount(unitPrice);
    }
    const computed = computeOrderTotals(
      draft.sizes,
      unitPrice,
      draft.discountAmount
    );
    const stdSet = new Set<string>(STANDARD_SIZES);
    const cellsHtml = getPosSizeKeys()
      .map((sz) => {
        const val = Math.max(0, Math.floor(Number(draft.sizes[sz]) || 0));
        const isCustom = !stdSet.has(sz);
        return `<div class="field size-cell" style="margin-bottom:0;">
          <label for="posSizeQty_${escapeHtml(sz)}" style="display:flex;align-items:center;justify-content:center;gap:4px;">
            <span>${escapeHtml(sz)}</span>
            ${
              isCustom
                ? `<button type="button" data-pos-remove-size="${escapeHtml(
                    sz
                  )}" title="Remove custom size ${escapeHtml(
                    sz
                  )}" style="border:none;background:transparent;color:var(--brand-red);cursor:pointer;font-size:0.78rem;padding:0 2px;line-height:1;">&times;</button>`
                : ""
            }
          </label>
          <input
            type="number"
            id="posSizeQty_${escapeHtml(sz)}"
            data-pos-size-qty="${escapeHtml(sz)}"
            min="0"
            step="1"
            inputmode="numeric"
            value="${val}"
            class="${val > 0 ? "input-valid" : ""}"
            aria-label="${escapeHtml(sz)} quantity"
          />
        </div>`;
      })
      .join("");

    return `<div class="size-matrix-box" data-pos-size-matrix>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <span class="matrix-title" style="margin:0;">Size Breakdown (XS &ndash; XXL) *</span>
        <span id="posSizeTotalBadge" class="status-pill ${
          computed.totalQty > 0 ? "status-available" : "status-pending"
        }">Total Pieces: ${computed.totalQty} pcs</span>
      </div>
      <div class="size-grid">
        ${cellsHtml}
      </div>
      <div class="ms-custom-row" style="margin-top:8px;">
        <input
          type="text"
          id="posAddCustomSizeInput"
          placeholder="Add custom size (e.g., 3XL, 4XL, FREE)..."
          maxlength="20"
        />
        <button type="button" id="posAddCustomSizeBtn" class="btn btn-light btn-sm">+ Add Size</button>
      </div>
    </div>`;
  }

  function patchPosSizeMatrixInPlace(): void {
    if (!container) return;
    const existingEl = container.querySelector<HTMLElement>("[data-pos-size-matrix]");
    if (!existingEl) {
      render();
      return;
    }
    const temp = document.createElement("div");
    temp.innerHTML = renderPosSizeMatrixHtml();
    const replacement = temp.firstElementChild as HTMLElement | null;
    if (replacement) existingEl.replaceWith(replacement);
    updateLiveCalculations();
  }

  function addCustomSizeToPosDraft(raw: string): void {
    const clean = normalizeCustomSizeCode(raw);
    if (!clean) {
      ctx.showToast("Enter a custom size label (e.g., 3XL, 4XL, FREE).", "advisory");
      return;
    }
    if (getPosSizeKeys().includes(clean)) {
      ctx.showToast(`Size ${clean} is already in the size grid.`, "advisory");
      return;
    }
    draft.sizes[clean] = 0;
    patchPosSizeMatrixInPlace();
    document
      .getElementById(`posSizeQty_${clean}`)
      ?.focus({ preventScroll: true });
  }

  function render(): void {
    if (!container) return;
    if (!hasLoadedDiscounts && isSupabaseConfigured()) {
      hasLoadedDiscounts = true;
      void syncAuthorizedDiscountsAsync();
    }

    const orders = ctx.state.orders || [];
    const activeOrder = getSelectedOrder(ctx.state);
    if (formMode === "edit" && !activeOrder) {
      formMode = "create";
      draft = createBlankDraft();
    }

    const currentUnitPrice = SUBLIMATION_PRICES[draft.sublimationType] || 800;
    draft.discountAmount = computeDraftDiscountAmount(currentUnitPrice);
    const computed = computeOrderTotals(
      draft.sizes,
      currentUnitPrice,
      draft.discountAmount
    );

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

    const orderFin = activeOrder ? getOrderFinancialSummary(activeOrder) : null;
    const balance = orderFin ? orderFin.remainingBalance : 0;
    const orderPaymentStatus = orderFin ? orderFin.paymentStatus : "Unpaid";
    const isVerifiedPaid = Boolean(orderFin?.isFullyPaid);
    const isPartiallyPaid = Boolean(orderFin?.isPartiallyPaid);

    const orderPayments = activeOrder
      ? (ctx.state.salesLogbook || []).filter(
          (entry) => entry.isVerified !== false && entry.orderId === `#${activeOrder.id}`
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
                <td class="ph-col-date">
                  <strong>${escapeHtml(p.isoDate)}</strong>
                  <div class="ph-sub-meta"><code>${escapeHtml(p.logNo)}</code>${
                p.orNumber ? ` &bull; ${escapeHtml(p.orNumber)}` : ""
              }</div>
                </td>
                <td class="ph-col-type">
                  <span class="module-tag tag-blue">${escapeHtml(p.paymentType)}</span>
                  ${
                    p.remarks
                      ? `<div class="ph-sub-meta">${escapeHtml(p.remarks)}</div>`
                      : ""
                  }
                </td>
                <td class="ph-col-method">
                  <strong>${escapeHtml(p.paymentMethod || "Cash")}</strong>
                  ${
                    p.referenceNumber
                      ? `<div class="ph-sub-meta">Ref: <code>${escapeHtml(p.referenceNumber)}</code></div>`
                      : `<div class="ph-sub-meta">Direct Counter / Store</div>`
                  }
                </td>
                <td class="ph-col-amount">
                  <strong class="ph-amount-val">${formatPeso(p.amountPaid, true)}</strong>
                </td>
                <td class="ph-col-status">
                  <span class="status-pill status-available">VERIFIED</span>
                  ${
                    isVerifiedPaid
                      ? `<div class="ph-sub-meta" style="color:var(--green-text);font-weight:700;">PAID &bull; Bal: &#8369;0.00</div>`
                      : `<div class="ph-sub-meta">Order Bal: <strong>${formatPeso(
                          balance,
                          true
                        )}</strong></div>`
                  }
                </td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:16px;">No verified payments recorded yet for Order #${escapeHtml(
            activeOrder?.id || ""
          )}.</td></tr>`;

    const paymentHistoryLandscapeHtml = activeOrder
      ? `<section class="module-card payment-history-landscape-card">
          <div class="module-top ph-landscape-head">
            <div class="ph-head-left">
              <div class="title-with-tip">
                ${renderPesoPaymentIcon("green", "sm")}
                <h2>Payment History (${orderPayments.length})</h2>
                ${renderInfoTip("Full verified payment ledger for the selected custom order, including transaction IDs, reference numbers, and live remaining balance.")}
              </div>
              <div class="ph-order-summary-pills">
                <span class="module-tag tag-blue">Order #${escapeHtml(activeOrder.id)} &mdash; ${escapeHtml(activeOrder.clientName)}</span>
                <span class="module-tag ${isVerifiedPaid ? "tag-green" : isPartiallyPaid ? "tag-blue" : "tag-amber"}">
                  ${
                    isVerifiedPaid
                      ? "PAID • Balance: \u20B10.00"
                      : `Verified Paid: ${formatPeso(activeOrder.amountPaid, true)} • Order Bal: ${formatPeso(balance, true)}`
                  }
                </span>
              </div>
            </div>
            <div class="ph-head-actions">
              <button type="button" id="posGoFulfillmentBtn" class="btn btn-light btn-sm">Order Fulfillment &rarr;</button>
              <button type="button" id="posGoPaymentsBtn" class="btn btn-red btn-sm">Payment Proofs &rarr;</button>
            </div>
          </div>

          <div class="table-scroll">
            <table class="clean-table ph-landscape-table">
              <thead>
                <tr>
                  <th class="ph-col-date">Date &amp; Transaction ID</th>
                  <th class="ph-col-type">Type</th>
                  <th class="ph-col-method">Method &amp; Reference #</th>
                  <th class="ph-col-amount">Amount</th>
                  <th class="ph-col-status">Status &amp; Order Balance</th>
                </tr>
              </thead>
              <tbody>${paymentHistoryRows}</tbody>
            </table>
          </div>
        </section>`
      : "";

    // Cash payment hides Initial Payment Reference # field completely (Requirement 7)
    const showInitialRefField =
      formMode === "create" && draft.initialPaymentMethod !== "Cash";
    const showManualRefField = manualPayMethod !== "Cash";

    const rightPanelHtml = activeOrder
      ? `<section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              ${renderJerseyOrderIcon("red", "sm")}
              <h2>Order Checkout &amp; Receipt</h2>
              ${renderInfoTip("Record payments, copy the auto-generated payment link, or generate an official PAID / TO PAY receipt.")}
            </div>
            <span class="module-tag ${
              isVerifiedPaid ? "tag-green" : isPartiallyPaid ? "tag-blue" : "tag-amber"
            }">${
          isVerifiedPaid ? "PAID" : isPartiallyPaid ? "PARTIALLY PAID" : "TO PAY"
        }</span>
          </div>

          <div class="spec-body">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <p class="spec-client">Order <strong>#${escapeHtml(activeOrder.id)} — ${escapeHtml(
          activeOrder.clientName
        )}</strong>${
          activeOrder.teamName
            ? ` <span class="module-tag tag-blue" style="margin-left:4px;">${escapeHtml(
                activeOrder.teamName
              )}</span>`
            : ""
        }</p>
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
            <div class="spec-subdetail" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
              <strong>Colors:</strong> ${renderMultiValueBadgesHtml(
                activeOrder.colorway,
                /[/,|•]+/,
                true,
                "Standard Colorway"
              )}
              <span>&bull; ${escapeHtml(activeOrder.printingOption)}</span>
              ${
                activeOrder.clientContact
                  ? `<span>&bull; Mobile: <strong>${escapeHtml(activeOrder.clientContact)}</strong></span>`
                  : ""
              }
            </div>
            ${
              activeOrder.fabricBaseColor ||
              activeOrder.fontColor ||
              activeOrder.jerseyNumberColor ||
              activeOrder.additionalColorDesign ||
              activeOrder.suggestedDesignChanges
                ? `<div class="spec-subdetail" style="padding:7px 9px;border-radius:6px;background:var(--bg-subtle);border:1px solid var(--border-color);display:flex;flex-direction:column;gap:3px;font-size:0.76rem;">
                    ${
                      activeOrder.fabricBaseColor ||
                      activeOrder.fontColor ||
                      activeOrder.jerseyNumberColor
                        ? `<div><strong>Color Palette:</strong> Base: ${escapeHtml(
                            activeOrder.fabricBaseColor || "—"
                          )} &bull; Font: ${escapeHtml(
                            activeOrder.fontColor || "—"
                          )} &bull; Jersey #: ${escapeHtml(
                            activeOrder.jerseyNumberColor || "—"
                          )}${
                            activeOrder.additionalColorDesign
                              ? ` &bull; Extra: ${escapeHtml(
                                  activeOrder.additionalColorDesign
                                )}`
                              : ""
                          }</div>`
                        : ""
                    }
                    ${
                      activeOrder.suggestedDesignChanges
                        ? `<div><strong>Suggested Design Changes:</strong> ${escapeHtml(
                            activeOrder.suggestedDesignChanges
                          )}${
                            activeOrder.suggestedDesignChangesNote
                              ? ` — ${escapeHtml(
                                  activeOrder.suggestedDesignChangesNote
                                )}`
                              : ""
                          }</div>`
                        : ""
                    }
                  </div>`
                : ""
            }
            ${
              activeOrder.designDetails || activeOrder.orderNotes
                ? `<div class="spec-subdetail" style="padding:7px 9px;border-radius:6px;background:var(--bg-subtle);border:1px solid var(--border-color);display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
                    ${
                      activeOrder.designDetails
                        ? `<strong>Design Specs:</strong> ${renderMultiValueBadgesHtml(
                            activeOrder.designDetails,
                            /[,|•]+/,
                            false,
                            "—"
                          )}`
                        : ""
                    }
                    ${
                      activeOrder.orderNotes
                        ? `<span>${
                            activeOrder.designDetails ? "&bull; " : ""
                          }<strong>Notes:</strong> ${escapeHtml(activeOrder.orderNotes)}</span>`
                        : ""
                    }
                  </div>`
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
                        : isPartiallyPaid
                        ? `PARTIALLY PAID &bull; TO PAY: ${formatPeso(balance, true)}`
                        : `TO PAY: ${formatPeso(balance, true)}`
                    }
                  </span>
                </div>
                <span style="font-size:0.75rem;color:var(--text-secondary);">Paid: <strong>${formatPeso(
                  activeOrder.amountPaid,
                  true
                )}</strong>${
          (activeOrder.discountAmount || 0) > 0
            ? ` &bull; Discount (${activeOrder.discountPercentage || 0}%): ${formatPeso(
                activeOrder.discountAmount || 0
              )}`
            : ""
        }</span>
              </div>
              <button type="button" id="posGenerateReceiptBtn" class="btn btn-red btn-sm">
                Generate Receipt
              </button>
            </div>

            ${
              activeOrder.stage !== "Cancelled"
                ? `<div style="display:flex;align-items:flex-end;gap:8px;padding:8px 10px;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-color);margin-bottom:8px;">
                    <div class="field" style="flex:1;margin-bottom:0;">
                      <label for="posActiveDiscountSelect">Discount Percentage (Authorized Only)</label>
                      <select id="posActiveDiscountSelect">${renderDiscountPctOptionsHtml(
                        activeOrder.discountPercentage || 0
                      )}</select>
                    </div>
                    <button type="button" id="posApplyActiveDiscountBtn" class="btn btn-light btn-sm">Apply Discount</button>
                  </div>`
                : ""
            }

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
                        <input type="number" id="posPayAmountInput" min="1" max="${balance}" step="0.01" value="${balance}" class="input-valid" required />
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
                        <input type="date" id="posPayDateInput" value="${getTodayIsoDate()}" max="${getTodayIsoDate()}" class="input-valid" />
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
          (e) => e.orderId === `#${receiptOrder.id}` && e.isVerified !== false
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

    const stockedFgItems = (ctx.state.inventory || []).filter(
      (i) => i.category === "Stock Apparel" && i.qty > 0
    );
    const activeFgItem =
      stockedFgItems.find((i) => i.id === fgItemId) || stockedFgItems[0] || null;
    if (activeFgItem) fgItemId = activeFgItem.id;
    const fgSizeEntries = activeFgItem?.sizeBreakdown
      ? Object.entries(activeFgItem.sizeBreakdown).filter(([, q]) => q > 0)
      : [];
    if (fgSizeEntries.length > 0) {
      if (!fgSizeEntries.some(([sz]) => sz === fgSizeCode)) {
        fgSizeCode = fgSizeEntries[0][0];
      }
    } else {
      fgSizeCode = "";
    }
    const fgAvailableMaxQty = activeFgItem
      ? fgSizeCode && activeFgItem.sizeBreakdown?.[fgSizeCode]
        ? activeFgItem.sizeBreakdown[fgSizeCode]
        : activeFgItem.qty
      : 1;
    const clampedFgQty = activeFgItem
      ? Math.min(fgAvailableMaxQty, Math.max(1, fgQty))
      : 1;
    const fgGrossAmt = activeFgItem
      ? roundCurrency(clampedFgQty * (activeFgItem.unitPrice || 0))
      : 0;
    const fgDiscAmt = roundCurrency((fgGrossAmt * fgDiscountPct) / 100);
    const fgTotalAmt = Math.max(0, roundCurrency(fgGrossAmt - fgDiscAmt));
    const recentFgSales = (ctx.state.salesLogbook || [])
      .filter(
        (e) =>
          e.salesCategory === "finished_goods" ||
          e.paymentType === "Walk-In Stock Sale" ||
          e.orderId === "STOCK"
      )
      .slice(0, 8);

    const finishedGoodsPosHtml = `
      <div class="control-grid-2">
        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>Record Finished Goods Sale</h2>
              ${renderInfoTip("Record ready-to-sell Finished Goods stock sales. Stock is deducted immediately and attributed strictly to the Finished Goods category in Sales Reports.")}
            </div>
            <span class="module-tag tag-green">Finished Goods</span>
          </div>
          ${
            activeFgItem
              ? `<form id="posFinishedGoodsSaleForm" novalidate>
                  <div class="field">
                    <label for="posFgItemSelect">Finished Goods Product *</label>
                    <select id="posFgItemSelect" required>
                      ${stockedFgItems
                        .map(
                          (item) =>
                            `<option value="${escapeHtml(item.id)}" ${
                              item.id === activeFgItem.id ? "selected" : ""
                            }>${escapeHtml(item.itemName)} (${escapeHtml(
                              item.sizeInfo || "Assorted"
                            )}) — ${item.qty} pcs @ ${formatPeso(
                              item.unitPrice || 0,
                              true
                            )}</option>`
                        )
                        .join("")}
                    </select>
                  </div>
                  ${
                    fgSizeEntries.length > 0
                      ? `<div class="field">
                          <label for="posFgSizeSelect">Select Size *</label>
                          <select id="posFgSizeSelect" required>
                            ${fgSizeEntries
                              .map(
                                ([sz, q]) =>
                                  `<option value="${escapeHtml(sz)}" ${
                                    sz === fgSizeCode ? "selected" : ""
                                  }>${escapeHtml(sz)} &mdash; ${q} pc${
                                    q === 1 ? "" : "s"
                                  } in stock</option>`
                              )
                              .join("")}
                          </select>
                        </div>`
                      : ""
                  }
                  <div class="form-grid-2">
                    <div class="field">
                      <label for="posFgBuyerInput">Customer Name</label>
                      <input type="text" id="posFgBuyerInput" value="${escapeHtml(
                        fgClientName
                      )}" placeholder="Walk-In Customer" />
                    </div>
                    <div class="field">
                      <label for="posFgQtyInput">Units Sold (Max ${fgAvailableMaxQty}) *</label>
                      <input type="number" id="posFgQtyInput" min="1" max="${fgAvailableMaxQty}" step="1" value="${clampedFgQty}" required />
                    </div>
                  </div>
                  <div class="form-grid-3">
                    <div class="field">
                      <label for="posFgDiscountSelect">Discount Percentage</label>
                      <select id="posFgDiscountSelect">${renderDiscountPctOptionsHtml(
                        fgDiscountPct
                      )}</select>
                    </div>
                    <div class="field">
                      <label for="posFgMethodSelect">Payment Method</label>
                      <select id="posFgMethodSelect">
                        <option value="Cash" ${fgPayMethod === "Cash" ? "selected" : ""}>Cash</option>
                        <option value="GCash" ${fgPayMethod === "GCash" ? "selected" : ""}>GCash</option>
                        <option value="Bank Transfer" ${fgPayMethod === "Bank Transfer" ? "selected" : ""}>Bank Transfer</option>
                        <option value="Maya" ${fgPayMethod === "Maya" ? "selected" : ""}>Maya</option>
                      </select>
                    </div>
                    ${
                      fgPayMethod !== "Cash"
                        ? `<div class="field">
                            <label for="posFgRefInput">Reference # ${
                              fgPayMethod === "GCash" ? "*" : "(Optional)"
                            }</label>
                            <input type="text" id="posFgRefInput" value="${escapeHtml(fgPayRef)}" placeholder="e.g., 902184756123" />
                          </div>`
                        : `<div class="field">
                            <label for="posFgRemarksInput">Remarks</label>
                            <input type="text" id="posFgRemarksInput" value="${escapeHtml(fgRemarks)}" placeholder="Optional walk-in sale note" />
                          </div>`
                    }
                  </div>
                  <div class="calc-summary-strip">
                    <strong id="posFgTotalLabel">${clampedFgQty} pcs &times; ${formatPeso(
                  activeFgItem.unitPrice || 0,
                  true
                )}${
                  fgDiscAmt > 0
                    ? ` &minus; ${fgDiscountPct}% (${formatPeso(fgDiscAmt, true)})`
                    : ""
                } = ${formatPeso(fgTotalAmt, true)}</strong>
                    <button type="submit" class="btn btn-red" ${isSubmittingFgSale ? "disabled" : ""}>${
                  isSubmittingFgSale ? "Saving..." : "Record Finished Goods Sale"
                }</button>
                  </div>
                </form>`
              : `<div class="empty-state-panel">
                  <p class="empty-state-title">No Finished Goods in stock</p>
                  <p class="empty-state-desc">Add or restock ready-to-sell products in <strong>Finished Goods Inventory</strong> first.</p>
                  <button type="button" id="posGoInventoryBtn" class="btn btn-red btn-sm">Open Finished Goods &rarr;</button>
                </div>`
          }
        </section>

        <section class="module-card">
          <div class="module-top">
            <h2>Recent Finished Goods Sales (${recentFgSales.length})</h2>
            <button type="button" id="posGoInventoryBtn2" class="btn btn-light btn-sm">Manage Stock &rarr;</button>
          </div>
          <div class="table-scroll">
            <table class="clean-table">
              <thead>
                <tr><th>Date</th><th>Product</th><th>Qty</th><th>Method</th><th>Amount</th></tr>
              </thead>
              <tbody>
                ${
                  recentFgSales.length > 0
                    ? recentFgSales
                        .map(
                          (e) => `<tr>
                            <td style="white-space:nowrap;"><strong>${escapeHtml(e.isoDate)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(e.logNo)}</small></td>
                            <td><strong>${escapeHtml(e.particulars)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(e.clientName)}</small></td>
                            <td>${e.qty} pcs</td>
                            <td>${escapeHtml(e.paymentMethod || "Cash")}</td>
                            <td><strong style="color:var(--green-text);">${formatPeso(e.amountPaid, true)}</strong></td>
                          </tr>`
                        )
                        .join("")
                    : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:14px;">No Finished Goods sales recorded yet.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    container.innerHTML = `
      <div class="order-bar-strip">
        <div class="toolbar-group" style="gap:6px;">
          <span style="font-size:0.74rem;font-weight:700;text-transform:uppercase;color:var(--text-muted);">Sale Category:</span>
          <div class="pos-category-pills" role="tablist" aria-label="Sales Category">
            <button type="button" role="tab" aria-selected="${
              posSalesCategory === "custom_orders" ? "true" : "false"
            }" class="btn ${
              posSalesCategory === "custom_orders" ? "btn-red" : "btn-light"
            } btn-sm" data-pos-sales-cat="custom_orders">Custom Orders</button>
            <button type="button" role="tab" aria-selected="${
              posSalesCategory === "finished_goods" ? "true" : "false"
            }" class="btn ${
              posSalesCategory === "finished_goods" ? "btn-red" : "btn-light"
            } btn-sm" data-pos-sales-cat="finished_goods">Finished Goods</button>
          </div>
        </div>
        ${
          posSalesCategory === "custom_orders"
            ? `<div class="toolbar-group" style="flex:1;justify-content:flex-end;">
                <label for="posOrderSelect" style="font-size:0.78rem;font-weight:700;color:var(--text-secondary);">Order:</label>
                <select id="posOrderSelect" class="toolbar-input" style="max-width:280px;" ${
                  orders.length === 0 ? "disabled" : ""
                }>${orderOptions}</select>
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
                <button type="button" id="posConfigDiscountsBtn" class="btn btn-light btn-sm" title="Configure Owner-authorized discount percentages">Discount Options (%)</button>
              </div>`
            : `<div class="toolbar-group" style="justify-content:flex-end;">
                <button type="button" id="posConfigDiscountsBtn" class="btn btn-light btn-sm">Discount Options (%)</button>
                <button type="button" id="posGoInventoryRestockBtn" class="btn btn-red btn-sm">+ Restock Products</button>
              </div>`
        }
      </div>

      ${
        posSalesCategory === "finished_goods"
          ? finishedGoodsPosHtml
          : `<div class="control-grid-2">
        <!-- LEFT: CREATE / EDIT CUSTOM ORDER (Photo 8 Rearranged Layout: Template UP, Order Notes DOWN) -->
        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>${
                formMode === "edit" && activeOrder
                  ? `Edit Order #${activeOrder.id}`
                  : "Create Custom Order"
              }</h2>
              ${renderInfoTip("Enter jersey design template, customer details, specs, sizes, discount, initial payment, and notes. Placing an order automatically generates a payment link.")}
            </div>
            <span class="module-tag tag-red">${
              formMode === "edit" ? "Editing" : "New Order"
            }</span>
          </div>

          <form id="posCreateOrderForm" novalidate>
            <!-- PHOTO 8: Jersey Design Template moved UP to top of Create Custom Order -->
            <div class="upload-box">
              <input type="file" id="posTemplateInput" accept="image/jpeg,image/png,image/webp" hidden />
              <div class="upload-left">
                ${
                  draft.jerseyTemplateImage
                    ? `<img src="${escapeHtml(draft.jerseyTemplateImage)}" alt="Template" class="upload-thumb" data-preview-src="${escapeHtml(draft.jerseyTemplateImage)}" data-preview-title="Jersey Template" />`
                    : `<button type="button" class="upload-placeholder-icon" data-pos-trigger-template title="Upload jersey design template" aria-label="Upload jersey design template">+</button>`
                }
                <div class="upload-meta">
                  <span class="upload-title">Jersey Design Template</span>
                  <span class="upload-sub">${escapeHtml(
                    draft.jerseyTemplateName || "JPG, PNG, WEBP (max 5 MB)"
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

            <!-- DEDICATED CUSTOMER INFORMATION PANEL -->
            ${(() => {
              const nameValid = draft.clientName.trim().length >= 2;
              const teamValid = draft.teamName.trim().length >= 2;
              const phoneValid = Boolean(
                draft.clientContact.trim() &&
                  validatePhMobileNumber(draft.clientContact, true).valid
              );
              const nameCls = customerNameErrorMsg
                ? "input-error"
                : nameValid
                ? "input-valid"
                : "";
              const teamCls = teamValid ? "input-valid" : "";
              const phoneCls = contactErrorMsg
                ? "input-error"
                : phoneValid
                ? "input-valid"
                : "";
              return `<div class="size-matrix-box">
              <span class="matrix-title">Customer Information</span>
              <div class="field">
                <label for="posClientInput">Customer Name *</label>
                <input
                  type="text"
                  id="posClientInput"
                  list="posKnownCustomersList"
                  value="${escapeHtml(draft.clientName)}"
                  placeholder="Enter customer full name (e.g., Juan Dela Cruz)"
                  class="${nameCls}"
                  autocomplete="name"
                  required
                />
                <datalist id="posKnownCustomersList">
                  ${(ctx.state.customers || [])
                    .map(
                      (c) =>
                        `<option value="${escapeHtml(c.fullName)}">${escapeHtml(
                          c.organization
                            ? `${c.organization} • ${c.contactNumber || ""}`
                            : c.contactNumber || c.customerCode
                        )}</option>`
                    )
                    .join("")}
                </datalist>
                <span id="posClientNameError" class="field-error-text">${escapeHtml(customerNameErrorMsg)}</span>
              </div>
              <div class="form-grid-2">
                <div class="field" style="margin-bottom:0;">
                  <label for="posTeamNameInput">Team / Organization (Optional)</label>
                  <input
                    type="text"
                    id="posTeamNameInput"
                    value="${escapeHtml(draft.teamName)}"
                    placeholder="e.g., Cabuyao Eagles"
                    class="${teamCls}"
                  />
                </div>
                <div class="field" style="margin-bottom:0;">
                  <label for="posClientContactInput">Philippine Mobile *</label>
                  <input
                    type="tel"
                    id="posClientContactInput"
                    value="${escapeHtml(draft.clientContact)}"
                    maxlength="13"
                    placeholder="${PH_MOBILE_EXAMPLE}"
                    class="${phoneCls}"
                    required
                  />
                  <span id="posClientContactError" class="field-error-text">${escapeHtml(contactErrorMsg)}</span>
                </div>
              </div>
            </div>`;
            })()}

            <div class="form-grid-2">
              <div class="field">
                <label for="posSublimationSelect">Apparel Package</label>
                <select id="posSublimationSelect" class="input-valid">${packageOptionsHtml}</select>
              </div>
              <div class="field">
                <label for="posPrintingInput">Printing Method</label>
                <input type="text" id="posPrintingInput" value="${escapeHtml(
                  draft.printingOption
                )}" placeholder="e.g., Full Sublimation + Numbers" class="${
                  draft.printingOption.trim().length >= 2 ? "input-valid" : ""
                }" />
              </div>
            </div>

            ${renderMultiSelectPickerHtml({
              pickerKey: "pos-colorway",
              label: "Colorway / Colors",
              predefinedOptions: PREDEFINED_JERSEY_COLORS,
              selectedValues: parseMultiValues(draft.colorway, /[/,|•]+/),
              customPlaceholder: "Add custom color (e.g., Neon Lime, Sky Blue)...",
              customInputId: "posCustomColorInput",
              showColorSwatches: true,
              emptyHint: "Select multiple jersey colors below or add custom colors.",
            })}

            ${renderMultiSelectPickerHtml({
              pickerKey: "pos-design-specs",
              label: "Design Specs",
              predefinedOptions: PREDEFINED_DESIGN_SPECS,
              selectedValues: parseMultiValues(draft.designDetails, /[,|•]+/),
              customPlaceholder: "Add custom design spec (e.g., Sublimated Piping)...",
              customInputId: "posCustomDesignSpecInput",
              showColorSwatches: false,
              emptyHint: "Select V-Neck, Round Neck, Polo Collar, Chest Crest, Back Print, or add custom specs.",
            })}

            ${renderPosSizeMatrixHtml()}

            <div class="form-grid-3">
              <div class="field">
                <label for="posDiscountPctSelect">Discount Percentage</label>
                <select id="posDiscountPctSelect" class="input-valid">${renderDiscountPctOptionsHtml(
                  draft.discountPercentage
                )}</select>
                <span id="posDiscountAmtPreview" style="font-size:0.72rem;color:var(--green-text);font-weight:600;">${
                  computed.discountAmount > 0
                    ? `Discount: -${formatPeso(computed.discountAmount, true)}`
                    : "No discount applied"
                }</span>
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

            <!-- PHOTO 8: Order Notes moved DOWN to bottom of Create Custom Order -->
            <div class="field" style="margin-top:4px;">
              <label for="posOrderNotesInput">Order Notes</label>
              <input type="text" id="posOrderNotesInput" value="${escapeHtml(
                draft.orderNotes
              )}" placeholder="Optional pickup date or jersey notes" />
            </div>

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
      ${paymentHistoryLandscapeHtml}`
      }

      ${receiptModalHtml}
      ${
        discountConfigModalOpen
          ? `<div id="posDiscountConfigModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="posDiscCfgTitle">
              <div class="jm-modal-card">
                <div class="jm-modal-head">
                  <h3 id="posDiscCfgTitle">Owner Discount Percentage Configuration</h3>
                  <button type="button" class="modal-close-btn" id="posCloseDiscCfgBtn" aria-label="Close">&times;</button>
                </div>
                <p style="font-size:0.82rem;color:var(--text-secondary);margin-bottom:0.85rem;">
                  Configure the authorized discount percentages (%) available in Staff and Owner POS &amp; Order dropdowns. 0% is always included.
                </p>
                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:0.9rem;">
                  ${authorizedDiscounts
                    .map(
                      (pct) =>
                        `<span class="status-pill status-available" style="display:inline-flex;align-items:center;gap:5px;">
                          <strong>${pct}%</strong>
                          ${
                            pct > 0
                              ? `<button type="button" data-remove-disc-pct="${pct}" style="border:none;background:transparent;color:var(--brand-red);cursor:pointer;font-weight:800;line-height:1;">&times;</button>`
                              : ""
                          }
                        </span>`
                    )
                    .join("")}
                </div>
                <div class="ms-custom-row" style="margin-bottom:1rem;">
                  <input type="number" id="posAddDiscPctInput" min="1" max="100" step="1" placeholder="Add % (e.g., 25)" />
                  <button type="button" id="posAddDiscPctBtn" class="btn btn-light btn-sm">+ Add %</button>
                </div>
                <div class="jm-modal-actions">
                  <button type="button" id="posCancelDiscCfgBtn" class="btn btn-light btn-sm">Cancel</button>
                  <button type="button" id="posSaveDiscCfgBtn" class="btn btn-red btn-sm">Save Authorized Discounts</button>
                </div>
              </div>
            </div>`
          : ""
      }
    `;
  }

  // ---------------- Event Listeners ----------------
  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "posClientInput") {
      draft.clientName = target.value;
      const trimmed = target.value.trim();
      const isValid = trimmed.length >= 2;
      const showError = touchedFields.has("clientName") && !isValid;
      customerNameErrorMsg = showError
        ? trimmed.length === 0
          ? "Customer full name is required."
          : "Customer name must be at least 2 characters."
        : "";
      target.classList.toggle("input-valid", isValid);
      target.classList.toggle("input-error", showError);
      const nameErrEl = document.getElementById("posClientNameError");
      if (nameErrEl) nameErrEl.textContent = customerNameErrorMsg;

      // Auto-link & prefill contact/team when selecting an existing customer record
      const matchedCust = (ctx.state.customers || []).find(
        (c) => c.fullName.trim().toLowerCase() === trimmed.toLowerCase()
      );
      if (matchedCust) {
        draft.customerId = matchedCust.id;
        if (!draft.clientContact && matchedCust.contactNumber) {
          draft.clientContact = matchedCust.contactNumber;
          const contactEl = document.getElementById(
            "posClientContactInput"
          ) as HTMLInputElement | null;
          if (contactEl) {
            contactEl.value = matchedCust.contactNumber;
            contactEl.classList.add("input-valid");
            contactEl.classList.remove("input-error");
          }
        }
        if (!draft.teamName && matchedCust.organization) {
          draft.teamName = matchedCust.organization;
          const teamEl = document.getElementById(
            "posTeamNameInput"
          ) as HTMLInputElement | null;
          if (teamEl) {
            teamEl.value = matchedCust.organization;
            teamEl.classList.toggle(
              "input-valid",
              matchedCust.organization.trim().length >= 2
            );
          }
        }
      }
    } else if (target.id === "posTeamNameInput") {
      draft.teamName = target.value;
      target.classList.toggle("input-valid", target.value.trim().length >= 2);
    } else if (target.id === "posClientContactInput") {
      const sanitized = sanitizePhMobileInput(target.value);
      if (sanitized !== target.value) target.value = sanitized;
      draft.clientContact = sanitized;
      const check = validatePhMobileNumber(sanitized, true);
      const isValid = Boolean(sanitized) && check.valid;
      const showError = touchedFields.has("clientContact") && !isValid;
      contactErrorMsg = showError
        ? check.error || PH_MOBILE_ERROR_MESSAGE
        : "";
      target.classList.toggle("input-valid", isValid);
      target.classList.toggle("input-error", showError);
      const errEl = document.getElementById("posClientContactError");
      if (errEl) errEl.textContent = contactErrorMsg;
    } else if (target.id === "posPrintingInput") {
      draft.printingOption = target.value;
      target.classList.toggle("input-valid", target.value.trim().length >= 2);
    } else if (target.id === "posOrderNotesInput") {
      draft.orderNotes = target.value;
      target.classList.toggle("input-valid", target.value.trim().length >= 2);
    } else if (target.id === "posInitialPayInput") {
      draft.initialPayment = Math.max(0, Number(target.value) || 0);
      target.classList.toggle("input-valid", draft.initialPayment > 0);
    } else if (target.id === "posInitialPayRefInput") {
      draft.initialPaymentRef = target.value;
      target.classList.toggle(
        "input-valid",
        normalizePaymentRef(target.value).length >= 4
      );
    } else if (target.id === "posPayAmountInput") {
      const val = Number(target.value) || 0;
      const active = getSelectedOrder(ctx.state);
      const maxBal = active
        ? getOrderFinancialSummary(active).remainingBalance
        : 0;
      const valid = val > 0 && roundCurrency(val) <= maxBal;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle(
        "input-error",
        touchedFields.has("manualPayAmount") && !valid
      );
    } else if (target.id === "posPayRefInput") {
      const valid = normalizePaymentRef(target.value).length >= 4;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle(
        "input-error",
        touchedFields.has("manualPayRef") &&
          manualPayMethod === "GCash" &&
          !valid
      );
    } else if (target.id === "posDiscountInput") {
      draft.discountAmount = Math.max(0, Number(target.value) || 0);
      updateLiveCalculations();
    } else if (target.id === "posFgBuyerInput") {
      fgClientName = target.value;
      target.classList.toggle("input-valid", target.value.trim().length >= 2);
    } else if (target.id === "posFgRefInput") {
      fgPayRef = target.value;
      target.classList.toggle(
        "input-valid",
        normalizePaymentRef(target.value).length >= 4
      );
    } else if (target.id === "posFgRemarksInput") {
      fgRemarks = target.value;
    } else if (target.id === "posFgQtyInput") {
      const selectedItem = (ctx.state.inventory || []).find(
        (i) => i.id === fgItemId && i.category === "Stock Apparel"
      );
      const sizeMax =
        fgSizeCode && selectedItem?.sizeBreakdown?.[fgSizeCode]
          ? selectedItem.sizeBreakdown[fgSizeCode]
          : selectedItem?.qty ?? 1;
      const maxQty = Math.max(1, sizeMax);
      const parsed = Math.max(1, Math.min(maxQty, Math.floor(Number(target.value) || 1)));
      fgQty = parsed;
      target.classList.toggle("input-valid", parsed >= 1 && parsed <= maxQty);
      const totalLbl = document.getElementById("posFgTotalLabel");
      if (totalLbl && selectedItem) {
        const gross = roundCurrency(fgQty * (selectedItem.unitPrice || 0));
        const disc = roundCurrency((gross * fgDiscountPct) / 100);
        const net = Math.max(0, roundCurrency(gross - disc));
        totalLbl.textContent = `${fgQty} pcs \u00D7 ${formatPeso(
          selectedItem.unitPrice || 0,
          true
        )}${fgDiscountPct > 0 ? ` (-${fgDiscountPct}%)` : ""} = ${formatPeso(
          net,
          true
        )}`;
      }
    } else if (target.hasAttribute("data-pos-size-qty")) {
      const key = target.getAttribute("data-pos-size-qty") || "";
      if (key) {
        const raw = target.value.trim();
        const qty = raw === "" ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
        draft.sizes[key] = qty;
        if (raw !== "" && raw !== String(qty)) {
          target.value = String(qty);
        }
        target.classList.toggle("input-valid", qty > 0);
        updateLiveCalculations();
      }
    }
  });

  container?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "posAddCustomSizeInput" && e.key === "Enter") {
      e.preventDefault();
      addCustomSizeToPosDraft(target.value);
      return;
    }
    const customPickerKey = target.getAttribute?.("data-ms-custom-input");
    if (customPickerKey && e.key === "Enter") {
      e.preventDefault();
      addCustomEntryForPosPicker(customPickerKey, target.value);
    }
  });

  function addCustomEntryForPosPicker(pickerKey: string, raw: string): void {
    if (pickerKey === "pos-colorway") {
      const cur = parseMultiValues(draft.colorway, /[/,|•]+/);
      const { next, addedCount } = addCustomMultiValues(cur, raw, /[/,|]+/);
      if (addedCount === 0) {
        ctx.showToast("Enter a custom color name (not already selected).");
        return;
      }
      draft.colorway = formatMultiValues(next, " / ");
      render();
      document.getElementById("posCustomColorInput")?.focus();
      return;
    }
    if (pickerKey === "pos-design-specs") {
      const cur = parseMultiValues(draft.designDetails, /[,|•]+/);
      const { next, addedCount } = addCustomMultiValues(cur, raw, /[,|]+/);
      if (addedCount === 0) {
        ctx.showToast("Enter a custom design specification (not already selected).");
        return;
      }
      draft.designDetails = formatMultiValues(next, ", ");
      render();
      document.getElementById("posCustomDesignSpecInput")?.focus();
    }
  }

  container?.addEventListener("focusin", (e) => {
    const target = e.target as HTMLInputElement;
    if (
      target.tagName === "INPUT" &&
      (target.hasAttribute("data-pos-size-qty") ||
        target.id === "posDiscountInput" ||
        target.id === "posInitialPayInput") &&
      target.value === "0"
    ) {
      target.select();
    }
  });

  container?.addEventListener("focusout", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "posClientInput") {
      touchedFields.add("clientName");
      const trimmed = target.value.trim();
      const isValid = trimmed.length >= 2;
      customerNameErrorMsg = isValid
        ? ""
        : trimmed.length === 0
        ? "Please enter the customer's full name."
        : "Customer name must be at least 2 characters.";
      target.classList.toggle("input-valid", isValid);
      target.classList.toggle("input-error", !isValid);
      const errEl = document.getElementById("posClientNameError");
      if (errEl) errEl.textContent = customerNameErrorMsg;
    } else if (target.id === "posClientContactInput") {
      touchedFields.add("clientContact");
      const check = validatePhMobileNumber(target.value, true);
      if (check.valid && check.normalized) {
        target.value = check.normalized;
        draft.clientContact = check.normalized;
        contactErrorMsg = "";
        target.classList.remove("input-error");
        target.classList.add("input-valid");
      } else {
        contactErrorMsg = check.error || PH_MOBILE_ERROR_MESSAGE;
        target.classList.remove("input-valid");
        target.classList.add("input-error");
      }
      const errEl = document.getElementById("posClientContactError");
      if (errEl) errEl.textContent = contactErrorMsg;
    } else if (target.id === "posPayAmountInput") {
      touchedFields.add("manualPayAmount");
      const val = Number(target.value) || 0;
      const active = getSelectedOrder(ctx.state);
      const maxBal = active
        ? getOrderFinancialSummary(active).remainingBalance
        : 0;
      const valid = val > 0 && roundCurrency(val) <= maxBal;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
    } else if (target.id === "posPayRefInput") {
      touchedFields.add("manualPayRef");
      const valid = normalizePaymentRef(target.value).length >= 4;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", manualPayMethod === "GCash" && !valid);
    } else if (target.hasAttribute("data-pos-size-qty") && target.value.trim() === "") {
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

    if (target.id === "posDiscountPctSelect") {
      draft.discountPercentage = Math.max(0, Number(target.value) || 0);
      updateLiveCalculations();
      return;
    }

    if (target.id === "posFgDiscountSelect") {
      fgDiscountPct = Math.max(0, Number(target.value) || 0);
      render();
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

    if (target.id === "posFgItemSelect") {
      fgItemId = target.value;
      fgSizeCode = "";
      fgQty = 1;
      render();
      return;
    }

    if (target.id === "posFgSizeSelect") {
      fgSizeCode = target.value;
      fgQty = 1;
      render();
      return;
    }

    if (target.id === "posFgMethodSelect") {
      fgPayMethod = target.value as PaymentMethod;
      if (fgPayMethod === "Cash") fgPayRef = "";
      render();
      return;
    }

    if (target.id === "posTemplateInput") {
      const inputEl = target as HTMLInputElement;
      const file = inputEl.files?.[0];
      inputEl.value = "";
      if (!file) return;
      const triggerBtn = document.getElementById(
        "posTriggerTemplateBtn"
      ) as HTMLButtonElement | null;
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = "Uploading...";
      }
      try {
        const upRes = await uploadImageToSupabaseStorage({
          file,
          folder: "templates",
          maxDimension: 840,
          quality: 0.84,
        });
        if (!upRes.success || !upRes.url) {
          ctx.showToast(
            upRes.error || "Could not upload template image. Use JPG, PNG, or WEBP (max 5 MB).",
            "error"
          );
          if (triggerBtn) {
            triggerBtn.disabled = false;
            triggerBtn.textContent = draft.jerseyTemplateImage ? "Replace" : "Upload";
          }
          return;
        }
        draft.jerseyTemplateImage = upRes.url;
        draft.jerseyTemplateName = upRes.fileName || file.name;
        render();
        ctx.showToast(`Jersey template "${draft.jerseyTemplateName}" uploaded.`, "success");
      } catch (err) {
        logError("POS", "Failed to upload jersey template.", err);
        ctx.showToast("Could not load template image.", "error");
        render();
      }
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (handleImagePreviewClick(target, ctx.openImagePreview, "Design Template")) {
      return;
    }

    const catBtn = target.closest("[data-pos-sales-cat]") as HTMLElement | null;
    if (catBtn) {
      const nextCat = catBtn.getAttribute("data-pos-sales-cat") as SalesCategory | null;
      if (nextCat === "custom_orders" || nextCat === "finished_goods") {
        posSalesCategory = nextCat;
        render();
      }
      return;
    }

    if (
      target.closest("#posGoInventoryBtn") ||
      target.closest("#posGoInventoryBtn2") ||
      target.closest("#posGoInventoryRestockBtn")
    ) {
      ctx.navigateTo("inventory");
      return;
    }

    if (target.closest("#posAddCustomSizeBtn")) {
      const inp = document.getElementById(
        "posAddCustomSizeInput"
      ) as HTMLInputElement | null;
      if (inp) {
        addCustomSizeToPosDraft(inp.value);
      }
      return;
    }

    const removePosSizeBtn = target.closest<HTMLElement>("[data-pos-remove-size]");
    if (removePosSizeBtn) {
      const sz = removePosSizeBtn.getAttribute("data-pos-remove-size") || "";
      const stdSet = new Set<string>(STANDARD_SIZES);
      if (sz && !stdSet.has(sz)) {
        delete draft.sizes[sz];
        patchPosSizeMatrixInPlace();
      }
      return;
    }

    const msToggle = target.closest<HTMLElement>("[data-ms-toggle]");
    if (msToggle) {
      const key = msToggle.getAttribute("data-ms-toggle") || "";
      const val = msToggle.getAttribute("data-ms-value") || "";
      if (key === "pos-colorway") {
        const next = toggleMultiValue(
          parseMultiValues(draft.colorway, /[/,|•]+/),
          val
        );
        draft.colorway = formatMultiValues(next, " / ");
        render();
        return;
      }
      if (key === "pos-design-specs") {
        const next = toggleMultiValue(
          parseMultiValues(draft.designDetails, /[,|•]+/),
          val
        );
        draft.designDetails = formatMultiValues(next, ", ");
        render();
        return;
      }
    }

    const msRemove = target.closest<HTMLElement>("[data-ms-remove]");
    if (msRemove) {
      const key = msRemove.getAttribute("data-ms-remove") || "";
      const val = msRemove.getAttribute("data-ms-value") || "";
      if (key === "pos-colorway") {
        const next = removeMultiValue(
          parseMultiValues(draft.colorway, /[/,|•]+/),
          val
        );
        draft.colorway = formatMultiValues(next, " / ");
        render();
        return;
      }
      if (key === "pos-design-specs") {
        const next = removeMultiValue(
          parseMultiValues(draft.designDetails, /[,|•]+/),
          val
        );
        draft.designDetails = formatMultiValues(next, ", ");
        render();
        return;
      }
    }

    const msAdd = target.closest<HTMLElement>("[data-ms-add]");
    if (msAdd) {
      const key = msAdd.getAttribute("data-ms-add") || "";
      const inputEl = container.querySelector<HTMLInputElement>(
        `[data-ms-custom-input="${key}"]`
      );
      if (inputEl) {
        addCustomEntryForPosPicker(key, inputEl.value);
      }
      return;
    }

    if (target.closest("#posNewOrderBtn")) {
      formMode = "create";
      draft = createBlankDraft();
      customerNameErrorMsg = "";
      contactErrorMsg = "";
      touchedFields.clear();
      render();
      return;
    }

    if (target.closest("#posConfigDiscountsBtn")) {
      discountConfigModalOpen = true;
      render();
      return;
    }

    if (
      target.closest("#posCloseDiscCfgBtn") ||
      target.closest("#posCancelDiscCfgBtn") ||
      target.id === "posDiscountConfigModal"
    ) {
      discountConfigModalOpen = false;
      render();
      return;
    }

    if (target.closest("#posAddDiscPctBtn")) {
      const inp = document.getElementById(
        "posAddDiscPctInput"
      ) as HTMLInputElement | null;
      const val = Math.round(Number(inp?.value || 0));
      if (!Number.isFinite(val) || val < 1 || val > 100) {
        ctx.showToast("Enter a whole discount percentage between 1 and 100.");
        return;
      }
      if (!authorizedDiscounts.includes(val)) {
        authorizedDiscounts = [...authorizedDiscounts, val].sort(
          (a, b) => a - b
        );
      }
      render();
      return;
    }

    const rmDiscBtn = target.closest<HTMLElement>("[data-remove-disc-pct]");
    if (rmDiscBtn) {
      const pct = Number(rmDiscBtn.getAttribute("data-remove-disc-pct") || 0);
      if (pct > 0) {
        authorizedDiscounts = authorizedDiscounts.filter((d) => d !== pct);
        if (!authorizedDiscounts.includes(0)) authorizedDiscounts.unshift(0);
        render();
      }
      return;
    }

    if (target.closest("#posSaveDiscCfgBtn")) {
      if (isSupabaseConfigured()) {
        const res = await updateAuthorizedDiscountPercentagesInSupabase(
          authorizedDiscounts
        );
        if (!res.success) {
          ctx.showToast(
            res.error || "Unable to save authorized discount options.",
            "error"
          );
          return;
        }
        if (res.percentages) authorizedDiscounts = res.percentages;
      }
      discountConfigModalOpen = false;
      render();
      ctx.showToast(
        `Saved Owner-authorized discounts: ${authorizedDiscounts
          .map((d) => `${d}%`)
          .join(", ")}.`,
        "success"
      );
      return;
    }

    if (target.closest("#posApplyActiveDiscountBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (!active) return;
      const pctSel = document.getElementById(
        "posActiveDiscountSelect"
      ) as HTMLSelectElement | null;
      const pct = Math.max(0, Number(pctSel?.value || 0));
      const grossSub =
        active.orderSubtotal && active.orderSubtotal > 0
          ? active.orderSubtotal
          : roundCurrency(active.totalAmount + (active.discountAmount || 0));
      const nextDiscAmt = roundCurrency((grossSub * pct) / 100);
      const nextTotal = Math.max(0, roundCurrency(grossSub - nextDiscAmt));
      if (nextTotal < active.amountPaid) {
        ctx.showToast(
          `Discounted total (${formatPeso(
            nextTotal,
            true
          )}) cannot be lower than already paid amount (${formatPeso(
            active.amountPaid,
            true
          )}).`,
          "error"
        );
        return;
      }
      if (isSupabaseConfigured() && isUuid(active.dbId)) {
        const res = await applyAuthorizedOrderDiscountInSupabase(
          active.dbId!,
          pct
        );
        if (!res.success) {
          ctx.showToast(
            res.error || "Unable to apply authorized discount.",
            "error"
          );
          return;
        }
      }
      active.orderSubtotal = grossSub;
      active.discountPercentage = pct;
      active.discountAmount = nextDiscAmt;
      active.discountAuthorizedByName =
        getOwnerSession()?.ownerName || "Store Owner";
      active.totalAmount = nextTotal;
      syncOrderFinancialState(active);
      ctx.refreshAll();
      ctx.showToast(
        `Applied ${pct}% authorized discount to Order #${active.id}.`,
        "success"
      );
      return;
    }

    if (target.closest("#posEditCurrentBtn")) {
      const active = getSelectedOrder(ctx.state);
      if (active) {
        formMode = "edit";
        draft = createDraftFromOrder(active);
        customerNameErrorMsg = "";
        contactErrorMsg = "";
        touchedFields.clear();
        render();
      }
      return;
    }

    if (
      target.closest("#posTriggerTemplateBtn") ||
      target.closest("[data-pos-trigger-template]")
    ) {
      document.getElementById("posTemplateInput")?.click();
      return;
    }

    if (target.closest("#posRemoveTemplateBtn")) {
      draft.jerseyTemplateImage = undefined;
      draft.jerseyTemplateName = undefined;
      render();
      ctx.showToast("Jersey design template removed.", "info");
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
        (p) => p.orderId === `#${ord.id}` && p.isVerified !== false
      );
      ctx.printHtml(buildOfficialReceiptHtml(ord, pays, false));
      return;
    }

    if (target.closest("#posDownloadReceiptBtn")) {
      const ord = ctx.state.orders.find((o) => o.id === receiptModalOrderId);
      if (!ord) return;
      const pays = (ctx.state.salesLogbook || []).filter(
        (p) => p.orderId === `#${ord.id}` && p.isVerified !== false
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
      const fin = getOrderFinancialSummary(ord);
      const status = fin.isFullyPaid
        ? "PAID"
        : fin.isPartiallyPaid
        ? `PARTIALLY PAID (Bal: ${formatPeso(fin.remainingBalance, true)})`
        : `TO PAY (${formatPeso(fin.remainingBalance, true)})`;
      const summary = [
        `JM MAKER SPORTSWEAR — OFFICIAL RECEIPT`,
        `Order #${ord.id} | Customer: ${ord.clientName}${ord.teamName ? ` (${ord.teamName})` : ""}`,
        `Item: ${ord.sublimationType} (${ord.totalQty} pcs: ${formatSizeSummary(ord.sizes)})`,
        `Total: ${formatPeso(fin.totalAmount, true)} | Verified Paid: ${formatPeso(fin.verifiedPaid, true)}`,
        `Remaining Balance: ${formatPeso(fin.remainingBalance, true)} | Status: ${status}`,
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
        ctx.refreshAll();
        const ownerId = getOwnerSession()?.userId;
        if (isSupabaseConfigured() && ownerId) {
          await flushSupabaseStateSync(ownerId, ctx.state);
        }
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
        const ownerId = getOwnerSession()?.userId;
        if (isSupabaseConfigured() && ownerId) {
          await flushSupabaseStateSync(ownerId, ctx.state);
        }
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

    // 0. Record Finished Goods Sale (deducts inventory & tags sales_category = 'finished_goods')
    if (form.id === "posFinishedGoodsSaleForm") {
      e.preventDefault();
      if (isSubmittingFgSale) return;
      const stocked = (ctx.state.inventory || []).filter(
        (i) => i.category === "Stock Apparel" && i.qty > 0
      );
      const item = stocked.find((i) => i.id === fgItemId) || stocked[0];
      if (!item) {
        ctx.showToast("Please select a Finished Goods item in stock.");
        return;
      }

      const selectedSize =
        (
          document.getElementById("posFgSizeSelect") as HTMLSelectElement | null
        )?.value || fgSizeCode || "";
      const maxStockForSale =
        selectedSize && item.sizeBreakdown?.[selectedSize] !== undefined
          ? item.sizeBreakdown[selectedSize]
          : item.qty;

      const qtySold = Math.floor(
        Number(
          (document.getElementById("posFgQtyInput") as HTMLInputElement | null)
            ?.value || String(fgQty)
        ) || 0
      );
      if (qtySold < 1 || qtySold > maxStockForSale) {
        ctx.showToast(
          `Enter a valid quantity between 1 and ${maxStockForSale} pcs${
            selectedSize ? ` (Size ${selectedSize})` : ""
          }.`
        );
        return;
      }

      const buyer =
        (
          document.getElementById("posFgBuyerInput") as HTMLInputElement | null
        )?.value.trim() || "Walk-In Customer";
      const method = (
        (
          document.getElementById(
            "posFgMethodSelect"
          ) as HTMLSelectElement | null
        )?.value || fgPayMethod
      ) as PaymentMethod;
      const refNum =
        method === "Cash"
          ? ""
          : (
              document.getElementById(
                "posFgRefInput"
              ) as HTMLInputElement | null
            )?.value.trim() || fgPayRef.trim();
      const remarksVal =
        (
          document.getElementById(
            "posFgRemarksInput"
          ) as HTMLInputElement | null
        )?.value.trim() || fgRemarks.trim();

      if (method === "GCash" && normalizePaymentRef(refNum).length < 4) {
        ctx.showToast("Enter the GCash reference number (at least 4 characters).");
        return;
      }
      if (refNum && hasDuplicatePaymentReference(ctx.state, refNum)) {
        ctx.showToast(`Duplicate reference number "${normalizePaymentRef(refNum)}" already exists.`);
        return;
      }

      const grossFgSale = roundCurrency(qtySold * (item.unitPrice || 0));
      const fgSaleDiscAmt = roundCurrency((grossFgSale * fgDiscountPct) / 100);
      const totalSale = Math.max(0, roundCurrency(grossFgSale - fgSaleDiscAmt));
      isSubmittingFgSale = true;
      render();
      try {
        const confirmed = await ctx.confirmAction({
          title: "Record Finished Goods Sale",
          message: `Record ${qtySold} pc(s) of "${item.itemName}"${
            selectedSize ? ` (Size ${selectedSize})` : ""
          } to ${buyer} for ${formatPeso(totalSale, true)}${
            fgDiscountPct > 0 ? ` (${fgDiscountPct}% discount)` : ""
          } via ${method}?`,
          confirmLabel: "Confirm Sale",
        });
        if (!confirmed) return;

        let rpcLogNo: string | undefined;
        let rpcOrNumber: string | undefined;
        if (isSupabaseConfigured() && isUuid(item.dbId)) {
          const rpcRes = await recordWalkInStockSaleInSupabase({
            inventoryItemId: item.dbId!,
            clientName: buyer,
            qty: qtySold,
            paymentMethod: method,
            referenceNumber: refNum || null,
            sizeCode: selectedSize || null,
            discountPercentage: fgDiscountPct,
          });
          if (!rpcRes.success) {
            ctx.showToast(rpcRes.error || "Unable to save Finished Goods sale.");
            return;
          }
          rpcLogNo = rpcRes.data?.logNo;
          rpcOrNumber = rpcRes.data?.orNumber;
        }

        const localRes = recordFinishedGoodsSale(ctx.state, {
          inventoryItemId: item.id,
          clientName: buyer,
          qty: qtySold,
          paymentMethod: method,
          referenceNumber: refNum,
          remarks: remarksVal,
          sizeCode: selectedSize || undefined,
          discountPercentage: fgDiscountPct,
          logNo: rpcLogNo,
          orNumber: rpcOrNumber,
        });
        if (!localRes.success) {
          ctx.showToast(localRes.error || "Unable to record Finished Goods sale.");
          return;
        }

        fgQty = 1;
        fgClientName = "";
        fgPayRef = "";
        fgRemarks = "";
        fgDiscountPct = 0;
        ctx.refreshAll();
        ctx.showToast(
          `Finished Goods sale recorded (${qtySold} pcs • ${formatPeso(
            totalSale,
            true
          )}). Remaining stock: ${localRes.remainingQty ?? 0} pcs.`
        );
      } finally {
        isSubmittingFgSale = false;
        render();
      }
      return;
    }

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

      const activeFin = getOrderFinancialSummary(active);
      if (activeFin.remainingBalance <= 0) {
        ctx.showToast(`Order #${active.id} is already Fully Paid (₱0.00 remaining).`);
        return;
      }
      if (amount <= 0 || roundCurrency(amount) > activeFin.remainingBalance) {
        ctx.showToast(
          `Enter a valid payment between ₱1.00 and ${formatPeso(
            activeFin.remainingBalance,
            true
          )}.`
        );
        return;
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(paymentDate) && paymentDate > getTodayIsoDate()) {
        const payDateEl = document.getElementById("posPayDateInput");
        payDateEl?.classList.remove("input-valid");
        payDateEl?.classList.add("input-error");
        ctx.showToast("Payment date cannot be in the future.");
        return;
      }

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

        let rpcLogNo: string | undefined;
        let rpcOrNumber: string | undefined;
        if (isSupabaseConfigured() && isUuid(active.dbId)) {
          const rpcRes = await recordOrderPaymentInSupabase({
            orderId: active.dbId!,
            amount,
            paymentMethod: method,
            referenceNumber: refNum.trim() || null,
            paymentDate,
            remarks: remarks.trim(),
          });
          if (!rpcRes.success) {
            ctx.showToast(
              rpcRes.error || "Unable to record payment in database."
            );
            return;
          }
          rpcLogNo = rpcRes.data?.logNo;
          rpcOrNumber = rpcRes.data?.orNumber;
        }

        const result = recordManualOrderPayment(ctx.state, {
          orderId: active.id,
          amount,
          paymentMethod: method,
          referenceNumber: refNum,
          paymentDate,
          remarks,
          logNo: rpcLogNo,
          orNumber: rpcOrNumber,
        });

        if (!result.success) {
          ctx.showToast(result.error || "Unable to record payment.");
          return;
        }

        syncOrderFinancialState(active);

        // Synchronize active payment links to reflect updated balance without auto-revoking
        const updatedBal = computeRemainingBalance(
          active.totalAmount,
          active.amountPaid
        );
        (ctx.state.paymentVerificationLinks || []).forEach((lnk) => {
          if (lnk.orderId === active.id && lnk.status === "Active") {
            if (updatedBal <= 0) {
              lnk.status = "Verified";
            } else {
              lnk.expectedAmount = updatedBal;
            }
          }
        });

        ctx.refreshAll();
        const statusText =
          result.paymentStatus === "Fully Paid"
            ? "PAID"
            : result.paymentStatus === "Partially Paid"
            ? "PARTIALLY PAID"
            : "TO PAY";
        ctx.showToast(
          `Payment recorded (${formatPeso(amount, true)}). Status: ${statusText} (Bal: ${formatPeso(
            updatedBal,
            true
          )}).`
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

    touchedFields.add("clientName");
    touchedFields.add("clientContact");

    // Capture any un-clicked custom text left in the custom color / spec inputs before saving
    const pendingCustomColor = (
      document.getElementById("posCustomColorInput") as HTMLInputElement | null
    )?.value.trim();
    if (pendingCustomColor) {
      const { next } = addCustomMultiValues(
        parseMultiValues(draft.colorway, /[/,|•]+/),
        pendingCustomColor,
        /[/,|]+/
      );
      draft.colorway = formatMultiValues(next, " / ");
    }
    const pendingCustomSpec = (
      document.getElementById("posCustomDesignSpecInput") as HTMLInputElement | null
    )?.value.trim();
    if (pendingCustomSpec) {
      const { next } = addCustomMultiValues(
        parseMultiValues(draft.designDetails, /[,|•]+/),
        pendingCustomSpec,
        /[,|]+/
      );
      draft.designDetails = formatMultiValues(next, ", ");
    }

    const pendingCustomSize = (
      document.getElementById("posAddCustomSizeInput") as HTMLInputElement | null
    )?.value.trim();
    if (pendingCustomSize) {
      const cleanPendingSz = normalizeCustomSizeCode(pendingCustomSize);
      if (cleanPendingSz && !(cleanPendingSz in draft.sizes)) {
        draft.sizes[cleanPendingSz] = 1;
      }
    }

    const clientName = draft.clientName.trim();
    if (clientName.length < 2) {
      customerNameErrorMsg =
        "Please enter the customer's full name (at least 2 characters).";
      render();
      ctx.showToast(customerNameErrorMsg);
      return;
    }
    customerNameErrorMsg = "";
    const teamName = draft.teamName.trim();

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
    if (draft.discountPercentage > 0) {
      draft.discountAmount = computeDraftDiscountAmount(unitPrice);
    }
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

        const linkedCustomer = findOrCreateCustomer(ctx.state, {
          customerId: existing.customerId || draft.customerId,
          fullName: clientName,
          contactNumber: validPhone,
          organization: teamName,
        });

        existing.customerId = linkedCustomer?.id || existing.customerId;
        existing.clientName = clientName;
        existing.teamName = teamName;
        existing.clientContact = validPhone;
        existing.sublimationType = draft.sublimationType;
        existing.designDetails = draft.designDetails.trim();
        existing.colorway = draft.colorway.trim() || "Standard Colorway";
        existing.printingOption = draft.printingOption.trim() || "Full Sublimation";
        existing.orderNotes = draft.orderNotes.trim();
        existing.unitPrice = unitPrice;
        existing.sizes = { ...draft.sizes };
        existing.totalQty = computed.totalQty;
        existing.orderSubtotal = roundCurrency(computed.totalQty * unitPrice);
        existing.discountPercentage = draft.discountPercentage;
        existing.discountAmount = computed.discountAmount;
        if (draft.discountPercentage > 0) {
          existing.discountAuthorizedByName =
            getOwnerSession()?.ownerName || "Store Owner";
        }
        existing.totalAmount = computed.totalAmount;
        const prevTemplateUrl = existing.jerseyTemplateImage;
        existing.jerseyTemplateImage = draft.jerseyTemplateImage;
        existing.jerseyTemplateName = draft.jerseyTemplateName;
        if (prevTemplateUrl && prevTemplateUrl !== draft.jerseyTemplateImage) {
          void removeImageFromSupabaseStorage(prevTemplateUrl);
        }
        syncOrderFinancialState(existing);

        // Keep active payment links synced with revised balance without auto-revoking
        const revisedBalance = computeRemainingBalance(
          existing.totalAmount,
          existing.amountPaid
        );
        (ctx.state.paymentVerificationLinks || []).forEach((lnk) => {
          if (lnk.orderId === existing.id && lnk.status === "Active") {
            if (revisedBalance <= 0) {
              lnk.status = "Verified";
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
        touchedFields.clear();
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

      const linkedCustomer = findOrCreateCustomer(ctx.state, {
        customerId: draft.customerId,
        fullName: clientName,
        contactNumber: validPhone,
        organization: teamName,
      });

      const newId = generateNextFourDigitOrderId(ctx.state);
      const newOrder: CustomOrder = {
        id: newId,
        customerId: linkedCustomer?.id,
        clientName,
        teamName,
        clientContact: validPhone,
        sublimationType: draft.sublimationType,
        designDetails: draft.designDetails.trim(),
        colorway: draft.colorway.trim() || "Standard Colorway",
        printingOption: draft.printingOption.trim() || "Full Sublimation",
        orderNotes: draft.orderNotes.trim(),
        unitPrice,
        sizes: { ...draft.sizes },
        totalQty: computed.totalQty,
        orderSource: "walk_in",
        orderSubtotal: roundCurrency(computed.totalQty * unitPrice),
        discountPercentage: draft.discountPercentage,
        discountAmount: computed.discountAmount,
        discountAuthorizedByName:
          draft.discountPercentage > 0
            ? getOwnerSession()?.ownerName || "Store Owner"
            : undefined,
        initialPayment: initPay,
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
      syncOrderFinancialState(newOrder);

      ctx.state.orders.unshift(newOrder);
      ctx.state.selectedOrderId = newOrder.id;

      if (initPay > 0) {
        const remBal = Math.max(0, computed.totalAmount - initPay);
        const payType: LogbookPaymentType =
          remBal === 0 ? "Full Payment" : "Downpayment";
        appendLogbookEntry(ctx.state, {
          orderId: `#${newOrder.id}`,
          customerId: newOrder.customerId,
          clientName: newOrder.clientName,
          particulars: `${newOrder.sublimationType} (${formatSizeSummary(
            newOrder.sizes
          )})`,
          qty: newOrder.totalQty,
          unitPrice: newOrder.unitPrice,
          paymentType: payType,
          paymentMethod: payMethod,
          salesCategory: "custom_orders",
          isVerified: true,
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
      touchedFields.clear();
      ctx.refreshAll();
      const ownerId = getOwnerSession()?.userId;
      if (isSupabaseConfigured() && ownerId) {
        await flushSupabaseStateSync(ownerId, ctx.state);
      }
      ctx.showToast(
        `Order #${newOrder.id} placed and payment link auto-generated!`
      );
    } finally {
      isSubmittingOrder = false;
    }
  });

  return { render };
}
