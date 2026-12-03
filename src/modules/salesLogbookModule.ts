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
    const rev = computeSalesRevenueBreakdown(filteredEntries);
    const filteredCollected = rev.totalRevenue;
    const filteredUnits = rev.totalUnitsSold;
    const totalPendingBal = (ctx.state.orders || []).reduce((sum, o) => {
      if (o.stage === "Cancelled") return sum;
      return sum + getOrderFinancialSummary(o).remainingBalance;
    }, 0);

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
                ? `<br/><small style="color:var(--text-muted);">Ref: ${escapeHtml(entry.referenceNumber)}</small>`
                : "";
              const proofCell = entry.paymentProofImage
                ? `<button type="button" class="proof-inline-chip" data-preview-src="${escapeHtml(entry.paymentProofImage)}" data-preview-title="Payment Proof — ${escapeHtml(entry.logNo)}">
                    <img src="${escapeHtml(entry.paymentProofImage)}" alt="Proof" />
                    <span>View</span>
                  </button>`
                : `<span style="color:var(--text-muted);font-size:0.75rem;">—</span>`;

              const unitP =
                entry.unitPrice ||
                Math.round(entry.amountPaid / Math.max(1, entry.qty));

              return `<tr>
                <td style="white-space:nowrap;"><strong>${escapeHtml(entry.logNo)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(entry.orNumber)}</small></td>
                <td style="white-space:nowrap;">${escapeHtml(entry.dateTime)}<br/><small style="color:var(--text-muted);">${escapeHtml(entry.isoDate)}</small></td>
                <td>
                  <span class="module-tag ${isFinishedGoods ? "tag-green" : "tag-blue"}">${
                isFinishedGoods ? "Finished Goods" : "Custom Orders"
              }</span>
                </td>
                <td><strong>${escapeHtml(entry.particulars)}</strong><br/><small style="color:var(--text-muted);">${
                isFinishedGoods ? "Stock Sale" : `Order: ${escapeHtml(entry.orderId)}`
              }</small></td>
                <td><strong>${escapeHtml(entry.clientName)}</strong></td>
                <td>${entry.qty} pcs</td>
                <td>${formatPeso(unitP, true)}</td>
                <td><strong style="color:var(--green-text);">${formatPeso(
                  entry.amountPaid,
                  true
                )}</strong></td>
                <td><span class="status-pill ${badgeCls}">${escapeHtml(entry.paymentType)}</span></td>
                <td><strong>${escapeHtml(method)}</strong>${refText}</td>
                <td>${proofCell}</td>
                <td>${
                  isOrderSettled
                    ? `<span style="color:var(--green-text);font-weight:700;">PAID</span>`
                    : `<strong style="color:var(--brand-red);">TO PAY ${formatPeso(
                        liveBalance,
                        true
                      )}</strong>`
                }</td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="12" style="text-align:center;color:var(--text-muted);padding:20px;">No verified sales transactions recorded yet.</td></tr>`;

    container.innerHTML = `
      <div class="kpi-strip compact-kpi-strip">
        <div class="kpi-box">
          <span class="kpi-label">Transactions</span>
          <strong class="kpi-val">${filteredEntries.length}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Units Sold</span>
          <strong class="kpi-val">${filteredUnits} pcs</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Verified Sales</span>
          <strong class="kpi-val kpi-green">${formatPeso(filteredCollected, true)}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Pending Balances</span>
          <strong class="kpi-val ${totalPendingBal > 0 ? "kpi-red" : ""}">${formatPeso(
      totalPendingBal,
      true
    )}</strong>
        </div>
      </div>

      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Sales History Ledger</h2>
            ${renderInfoTip("All verified custom order downpayments, partial payments, and full settlements.")}
          </div>
          <div class="toolbar-group">
            <input
              type="search"
              id="logSearchInput"
              class="toolbar-input"
              placeholder="Search txn, customer, ref..."
              value="${escapeHtml(searchQuery)}"
            />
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
            <button type="button" id="logPrintBtn" class="btn btn-light btn-sm">Print</button>
          </div>
        </div>

        <div class="toolbar-group" style="padding-bottom:6px;">
          <button type="button" class="btn ${dateFilter === "ALL" ? "btn-red" : "btn-light"} btn-sm" data-log-date="ALL">All</button>
          <button type="button" class="btn ${dateFilter === "TODAY" ? "btn-red" : "btn-light"} btn-sm" data-log-date="TODAY">Today</button>
          <button type="button" class="btn ${dateFilter === "THIS_WEEK" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_WEEK">This Week</button>
          <button type="button" class="btn ${dateFilter === "THIS_MONTH" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_MONTH">This Month</button>
          <button type="button" class="btn ${dateFilter === "THIS_YEAR" ? "btn-red" : "btn-light"} btn-sm" data-log-date="THIS_YEAR">This Year</button>
          <button type="button" class="btn ${dateFilter === "CUSTOM" ? "btn-red" : "btn-light"} btn-sm" data-log-date="CUSTOM">Custom</button>
          ${
            dateFilter === "CUSTOM"
              ? `<input type="date" id="logDateFrom" class="toolbar-input" value="${customDateFrom}" style="width:auto;" />
                 <input type="date" id="logDateTo" class="toolbar-input" value="${customDateTo}" style="width:auto;" />`
              : ""
          }
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Txn ID</th>
                <th>Date</th>
                <th>Category</th>
                <th>Order / Item</th>
                <th>Customer</th>
                <th>Qty</th>
                <th>Unit Price</th>
                <th>Amount Paid</th>
                <th>Type</th>
                <th>Method</th>
                <th>Proof</th>
                <th>Status</th>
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
      const rows = printableEntries
        .map(
          (entry) => `<tr>
            <td>${escapeHtml(entry.logNo)}</td>
            <td>${escapeHtml(entry.isoDate)}</td>
            <td>${escapeHtml(entry.clientName)} (${escapeHtml(entry.orderId)})</td>
            <td>${escapeHtml(entry.particulars)}</td>
            <td>${escapeHtml(entry.paymentMethod || "Cash")}</td>
            <td>${formatPeso(entry.amountPaid, true)}</td>
            <td>${
              entry.balanceRemaining === 0
                ? "PAID"
                : `TO PAY ${formatPeso(entry.balanceRemaining, true)}`
            }</td>
          </tr>`
        )
        .join("");
      ctx.printHtml(`
        <div class="print-box">
          <div class="print-header">
            <h2>JM MAKER SPORTSWEAR &mdash; SALES HISTORY LEDGER</h2>
            <p>Generated: ${new Date().toLocaleString()}</p>
          </div>
          <table class="print-table">
            <thead>
              <tr>
                <th>Txn ID</th><th>Date</th><th>Customer</th><th>Particulars</th><th>Method</th><th>Paid</th><th>Status</th>
              </tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="7">No records.</td></tr>'}</tbody>
          </table>
        </div>
      `);
    }
  });

  return { render };
}
