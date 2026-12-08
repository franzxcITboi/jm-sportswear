// ============================================================================
// JM MAKER SPORTSWEAR — SALES HISTORY LEDGER MODULE
// Streamlined, verified transaction logbook with search, period & type
// filtering, payment proof preview, and printable ledger.
// Removed redundant "Record Finished Goods Sale" form per adviser feedback.
// ============================================================================

import {
  computeSalesRevenueBreakdown,
  getOrderFinancialSummary,
  inferSalesCategory,
} from "../utils/calculations";
import {
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../utils/dom";
import { formatPeso, getTodayIsoDate } from "../utils/formatters";
import { renderJerseyPesoIcon, renderSearchBoxHtml } from "../utils/icons";
import { renderInfoTip } from "../utils/infoTip";
import type { ModuleContext } from "./moduleTypes";

type DateFilterMode =
  | "ALL"
  | "TODAY"
  | "THIS_WEEK"
  | "THIS_MONTH"
  | "THIS_YEAR"
  | "CUSTOM";

type CategoryFilterMode = "ALL" | "custom_orders" | "finished_goods";

export function initSalesLogbookModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("salesLogbookPageContent");
  let filterType = "ALL";
  let categoryFilter: CategoryFilterMode = "ALL";
  let dateFilter: DateFilterMode = "ALL";
  let customDateFrom = "";
  let customDateTo = "";
  let searchQuery = "";

  function matchesDateFilter(isoDate: string): boolean {
    if (dateFilter === "ALL" || !isoDate) return true;
    const todayStr = getTodayIsoDate();
    if (dateFilter === "TODAY") return isoDate === todayStr;
    if (dateFilter === "THIS_MONTH")
      return isoDate.slice(0, 7) === todayStr.slice(0, 7);
    if (dateFilter === "THIS_YEAR")
      return isoDate.slice(0, 4) === todayStr.slice(0, 4);
    if (dateFilter === "THIS_WEEK") {
      const entryDate = new Date(`${isoDate}T00:00:00`);
      const now = new Date(`${todayStr}T00:00:00`);
      const diffDays =
        (now.getTime() - entryDate.getTime()) / (1000 * 60 * 60 * 24);
      return diffDays >= 0 && diffDays <= 7;
    }
    if (dateFilter === "CUSTOM") {
      if (customDateFrom && isoDate < customDateFrom) return false;
      if (customDateTo && isoDate > customDateTo) return false;
      return true;
    }
    return true;
  }

  function getFilteredEntries() {
    return (ctx.state.salesLogbook || []).filter((entry) => {
      if (entry.isVerified === false) return false;
      const cat = inferSalesCategory(entry);
      const matchesCat = categoryFilter === "ALL" || cat === categoryFilter;
      const matchesType =
        filterType === "ALL" || entry.paymentType === filterType;
      const matchesDate = matchesDateFilter(entry.isoDate);
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        entry.particulars.toLowerCase().includes(q) ||
        entry.clientName.toLowerCase().includes(q) ||
        entry.logNo.toLowerCase().includes(q) ||
        entry.orNumber.toLowerCase().includes(q) ||
        entry.orderId.toLowerCase().includes(q) ||
        (entry.referenceNumber || "").toLowerCase().includes(q);
      return matchesCat && matchesType && matchesDate && matchesSearch;
    });
  }

  function render(): void {
    if (!container) return;

    const filteredEntries = getFilteredEntries();

    const orderByCode = new Map(
      (ctx.state.orders || []).map((o) => [`#${o.id}`, o])
    );

    const logRows =
      filteredEntries.length > 0
        ? filteredEntries
            .map((entry) => {
              const cat = inferSalesCategory(entry);
              const isFinishedGoods = cat === "finished_goods";
              const linkedOrder = !isFinishedGoods
                ? orderByCode.get(entry.orderId)
                : undefined;
              const liveSummary = linkedOrder
                ? getOrderFinancialSummary(linkedOrder)
                : null;
              const isOrderSettled = isFinishedGoods
                ? true
                : liveSummary
                ? liveSummary.isFullyPaid
                : entry.balanceRemaining === 0;
              const liveBalance = isFinishedGoods
                ? 0
                : liveSummary
                ? liveSummary.remainingBalance
                : entry.balanceRemaining;
              const badgeCls = isOrderSettled
                ? "status-available"
                : "status-pending";
              const method = entry.paymentMethod || "Cash";
              const refText = entry.referenceNumber
                ? `<div class="ledger-sub-meta">Ref: <code>${escapeHtml(entry.referenceNumber)}</code></div>`
                : "";
              const proofCell = entry.paymentProofImage
                ? `<button type="button" class="proof-inline-chip" data-preview-src="${escapeHtml(entry.paymentProofImage)}" data-preview-title="Payment Proof — ${escapeHtml(entry.logNo)}">
                    <img src="${escapeHtml(entry.paymentProofImage)}" alt="Proof" />
                    <span>View</span>
                  </button>`
                : `<span class="ledger-empty-dash">—</span>`;

              const unitP =
                entry.unitPrice ||
                Math.round(entry.amountPaid / Math.max(1, entry.qty));

              return `<tr>
                <td class="col-txn-id">
                  <strong>${escapeHtml(entry.logNo)}</strong>
                  <div class="ledger-sub-meta">${escapeHtml(entry.orNumber)}</div>
                </td>
                <td class="col-date">
                  <strong>${escapeHtml(entry.isoDate)}</strong>
                  <div class="ledger-sub-meta">${escapeHtml(entry.dateTime)}</div>
                </td>
                <td class="col-category">
                  <span class="module-tag ${isFinishedGoods ? "tag-green" : "tag-blue"}">${
                isFinishedGoods ? "Finished Goods" : "Custom Orders"
              }</span>
                </td>
                <td class="col-item">
                  <strong>${escapeHtml(entry.particulars)}</strong>
                  <div class="ledger-sub-meta">${
                isFinishedGoods ? "Stock Sale" : `Order: ${escapeHtml(entry.orderId)}`
              }</div>
                </td>
                <td class="col-customer"><strong>${escapeHtml(entry.clientName)}</strong></td>
                <td class="col-qty"><strong>${entry.qty} pcs</strong></td>
                <td class="col-num">${formatPeso(unitP, true)}</td>
                <td class="col-num"><strong class="ledger-paid-val">${formatPeso(
                  entry.amountPaid,
                  true
                )}</strong></td>
                <td class="col-type"><span class="status-pill ${badgeCls}">${escapeHtml(entry.paymentType)}</span></td>
                <td class="col-method"><strong>${escapeHtml(method)}</strong>${refText}</td>
                <td class="col-proof">${proofCell}</td>
                <td class="col-status">${
                  isOrderSettled
                    ? `<span class="status-pill status-available">PAID</span>`
                    : `<span class="status-pill status-out">TO PAY ${formatPeso(
                        liveBalance,
                        true
                      )}</span>`
                }</td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="12" style="text-align:center;color:var(--text-muted);padding:24px;">No verified sales transactions match the selected filters.</td></tr>`;

    container.innerHTML = `
      <section class="module-card sales-ledger-landscape-card">
        <div class="module-top sales-ledger-top">
          <div class="title-with-tip">
            ${renderJerseyPesoIcon("green", "sm")}
            <h2>Sales History Ledger (${filteredEntries.length})</h2>
            ${renderInfoTip("All verified custom order downpayments, partial payments, balance settlements, and finished goods sales.")}
          </div>
          <div class="toolbar-group sales-ledger-controls">
            ${renderSearchBoxHtml({
              id: "logSearchInput",
              value: searchQuery,
              placeholder: "Search transaction ID, customer, or reference...",
              extraClass: "search-box-wide",
            })}
            <select id="logCategoryFilter" class="toolbar-input" style="width:auto;">
              <option value="ALL" ${categoryFilter === "ALL" ? "selected" : ""}>All Categories</option>
              <option value="custom_orders" ${categoryFilter === "custom_orders" ? "selected" : ""}>Custom Orders</option>
              <option value="finished_goods" ${categoryFilter === "finished_goods" ? "selected" : ""}>Finished Goods</option>
            </select>
            <select id="logTypeFilter" class="toolbar-input" style="width:auto;">
              <option value="ALL" ${filterType === "ALL" ? "selected" : ""}>All Types</option>
              <option value="Downpayment" ${filterType === "Downpayment" ? "selected" : ""}>Downpayment</option>
              <option value="Partial Payment" ${filterType === "Partial Payment" ? "selected" : ""}>Partial Payment</option>
              <option value="Balance Settlement" ${filterType === "Balance Settlement" ? "selected" : ""}>Balance Settlement</option>
              <option value="Full Payment" ${filterType === "Full Payment" ? "selected" : ""}>Full Payment</option>
              <option value="Walk-In Stock Sale" ${filterType === "Walk-In Stock Sale" ? "selected" : ""}>Finished Goods Sale</option>
            </select>
            <button type="button" id="logPrintBtn" class="btn btn-red btn-sm">Print Ledger</button>
          </div>
        </div>

        <div class="toolbar-group sales-date-strip">
          <button type="button" class="btn ${dateFilter === "ALL" ? "btn-red" : "btn-light"} btn-sm" data-log-date="ALL">All</button>
          <button type="button" class="btn ${dateFilter === "TODAY" ? "btn-red" : "btn-light"} btn-sm" data-log-date="TODAY">Today</button>
          <button type="button" class="btn ${dateFilter === "THIS_WEEK" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_WEEK">This Week</button>
          <button type="button" class="btn ${dateFilter === "THIS_MONTH" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_MONTH">This Month</button>
          <button type="button" class="btn ${dateFilter === "THIS_YEAR" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_YEAR">This Year</button>
          <button type="button" class="btn ${dateFilter === "CUSTOM" ? "btn-red" : "btn-light"} btn-sm" data-log-date="CUSTOM">Custom</button>
          ${
            dateFilter === "CUSTOM"
              ? `<input type="date" id="logDateFrom" class="toolbar-input" value="${customDateFrom}" style="width:auto;" aria-label="Start date" />
                 <input type="date" id="logDateTo" class="toolbar-input" value="${customDateTo}" style="width:auto;" aria-label="End date" />`
              : ""
          }
        </div>

        <div class="table-scroll sales-ledger-scroll">
          <table class="clean-table sales-ledger-table">
            <thead>
              <tr>
                <th class="col-txn-id">Transaction ID</th>
                <th class="col-date">Date</th>
                <th class="col-category">Category</th>
                <th class="col-item">Order / Item</th>
                <th class="col-customer">Customer</th>
                <th class="col-qty">Quantity</th>
                <th class="col-num">Unit Price</th>
                <th class="col-num">Amount Paid</th>
                <th class="col-type">Type</th>
                <th class="col-method">Payment Method</th>
                <th class="col-proof">Proof</th>
                <th class="col-status">Status</th>
              </tr>
            </thead>
            <tbody>${logRows}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "logSearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("logSearchInput");
    }
  });

  container?.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    if (target.id === "logCategoryFilter") {
      categoryFilter = target.value as CategoryFilterMode;
      render();
    } else if (target.id === "logTypeFilter") {
      filterType = target.value;
      render();
    } else if (target.id === "logDateFrom") {
      customDateFrom = target.value;
      render();
    } else if (target.id === "logDateTo") {
      customDateTo = target.value;
      render();
    }
  });

  container?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (handleImagePreviewClick(target, ctx.openImagePreview, "Payment Proof")) {
      return;
    }

    const dateBtn = target.closest("[data-log-date]") as HTMLElement | null;
    if (dateBtn) {
      dateFilter = (dateBtn.getAttribute("data-log-date") ||
        "ALL") as DateFilterMode;
      render();
      return;
    }

    if (target.closest("#logPrintBtn")) {
      const printableEntries = getFilteredEntries();
      const printableRev = computeSalesRevenueBreakdown(printableEntries);
      const orderByCode = new Map(
        (ctx.state.orders || []).map((o) => [`#${o.id}`, o])
      );
      const rows = printableEntries
        .map((entry) => {
          const cat = inferSalesCategory(entry);
          const isFinishedGoods = cat === "finished_goods";
          const linkedOrder = !isFinishedGoods
            ? orderByCode.get(entry.orderId)
            : undefined;
          const liveSummary = linkedOrder
            ? getOrderFinancialSummary(linkedOrder)
            : null;
          const isOrderSettled = isFinishedGoods
            ? true
            : liveSummary
            ? liveSummary.isFullyPaid
            : entry.balanceRemaining === 0;
          const liveBalance = isFinishedGoods
            ? 0
            : liveSummary
            ? liveSummary.remainingBalance
            : entry.balanceRemaining;
          const unitP =
            entry.unitPrice ||
            Math.round(entry.amountPaid / Math.max(1, entry.qty));
          const methodLine = entry.referenceNumber
            ? `${entry.paymentMethod || "Cash"} (Ref: ${entry.referenceNumber})`
            : entry.paymentMethod || "Cash";
          return `<tr>
            <td>${escapeHtml(entry.logNo)}</td>
            <td>${escapeHtml(entry.isoDate)}</td>
            <td>${isFinishedGoods ? "Finished Goods" : "Custom Orders"}</td>
            <td>${escapeHtml(entry.particulars)} (${isFinishedGoods ? "Stock" : escapeHtml(entry.orderId)})</td>
            <td>${escapeHtml(entry.clientName)}</td>
            <td>${entry.qty} pcs</td>
            <td>${formatPeso(unitP, true)}</td>
            <td>${formatPeso(entry.amountPaid, true)}</td>
            <td>${escapeHtml(entry.paymentType)}</td>
            <td>${escapeHtml(methodLine)}</td>
            <td>${
              isOrderSettled
                ? "PAID"
                : `TO PAY ${formatPeso(liveBalance, true)}`
            }</td>
          </tr>`;
        })
        .join("");
      ctx.printHtml(`
        <div class="print-box">
          <div class="print-header">
            <h2>JM MAKER SPORTSWEAR &mdash; SALES HISTORY LEDGER</h2>
            <p>Generated: ${new Date().toLocaleString()} &bull; Transactions: ${printableEntries.length} &bull; Units Sold: ${printableRev.totalUnitsSold} pcs &bull; Verified Total: ${formatPeso(printableRev.totalRevenue, true)}</p>
          </div>
          <table class="print-table">
            <thead>
              <tr>
                <th>Transaction ID</th>
                <th>Date</th>
                <th>Category</th>
                <th>Order / Item</th>
                <th>Customer</th>
                <th>Quantity</th>
                <th>Unit Price</th>
                <th>Amount Paid</th>
                <th>Type</th>
                <th>Payment Method</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="11">No verified records match the current filters.</td></tr>'}</tbody>
          </table>
        </div>
      `);
    }
  });

  return { render };
}
