// ============================================================================
// JM MAKER SPORTSWEAR — SALES HISTORY LEDGER MODULE
// Streamlined, verified transaction logbook with search, period & type
// filtering, payment proof preview, and printable ledger.
// Removed redundant "Record Finished Goods Sale" form per adviser feedback.
// ============================================================================

import {
  computeSalesRevenueBreakdown,
  filterVerifiedActiveSalesEntries,
  getOrderFinancialSummary,
  inferSalesCategory,
} from "../utils/calculations";
import {
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../utils/dom";
import {
  buildSalesLedgerXlsxBytes,
  downloadXlsxBlob,
  type SalesLedgerExcelRow,
} from "../utils/excelExport";
import {
  isPrivateProofStorageReference,
  resolveStoredImageUrl,
} from "../services/storageService";
import { formatPeso, getTodayIsoDate } from "../utils/formatters";
import { renderJerseyPesoIcon, renderSearchBoxHtml } from "../utils/icons";
import { renderInfoTip } from "../utils/infoTip";
import { logWarn } from "../utils/logger";
import {
  buildSalesLedgerPdfBytes,
  isLikelyMobileOrWebView,
  openOrDownloadPdfBlob,
  type LedgerPdfRow,
} from "../utils/pdfExport";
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
  function hydratePrivateProofImages(root: ParentNode): void {
    root
      .querySelectorAll<HTMLImageElement>("[data-private-proof-image-ref]")
      .forEach((image) => {
        const reference =
          image.getAttribute("data-private-proof-image-ref") || "";
        if (!reference) return;
        void resolveStoredImageUrl(reference)
          .then((url) => {
            if (image.isConnected) image.src = url;
          })
          .catch((err) => {
            logWarn("SalesLogbook", "Could not load private payment proof.", err);
          });
      });
    root
      .querySelectorAll<HTMLElement>("[data-private-proof-preview-ref]")
      .forEach((preview) => {
        const reference =
          preview.getAttribute("data-private-proof-preview-ref") || "";
        if (!reference) return;
        void resolveStoredImageUrl(reference)
          .then((url) => {
            if (preview.isConnected) preview.setAttribute("data-preview-src", url);
          })
          .catch((err) => {
            logWarn("SalesLogbook", "Could not load private proof preview.", err);
          });
      });
  }
  let filterType = "ALL";
  let categoryFilter: CategoryFilterMode = "ALL";
  let dateFilter: DateFilterMode = "ALL";
  let customDateFrom = "";
  let customDateTo = "";
  let searchQuery = "";
  let isExporting = false;
  let lastExportBanner: {
    kind: "pdf" | "xlsx";
    filename: string;
    blobUrl: string;
    rowCount: number;
  } | null = null;

  function buildFilterSummaryLabel(): string {
    const parts: string[] = [];
    const dateLabels: Record<DateFilterMode, string> = {
      ALL: "All Dates",
      TODAY: `Today (${getTodayIsoDate()})`,
      THIS_WEEK: "Last 7 Days",
      THIS_MONTH: "This Month",
      THIS_YEAR: "This Year",
      CUSTOM:
        customDateFrom || customDateTo
          ? `${customDateFrom || "Start"} to ${customDateTo || "Today"}`
          : "Custom Range",
    };
    parts.push(dateLabels[dateFilter]);
    if (categoryFilter === "custom_orders") parts.push("Custom Orders");
    else if (categoryFilter === "finished_goods") parts.push("Finished Goods");
    else parts.push("All Categories");

    if (filterType !== "ALL") parts.push(filterType);
    if (searchQuery.trim()) parts.push(`Search: "${searchQuery.trim()}"`);
    return parts.join(" • ");
  }

  function buildExportFilename(ext: "pdf" | "xlsx"): string {
    const dateSlug = getTodayIsoDate();
    const catSlug =
      categoryFilter === "custom_orders"
        ? "_CustomOrders"
        : categoryFilter === "finished_goods"
        ? "_FinishedGoods"
        : "";
    const periodSlug = dateFilter !== "ALL" ? `_${dateFilter}` : "";
    return `JM_Maker_Sales_Ledger_${dateSlug}${catSlug}${periodSlug}.${ext}`;
  }

  /**
   * Single unified dataset resolver shared across screen rendering, PDF export,
   * Excel (.xlsx) export, and Desktop Print Ledger so totals and statuses match 100%.
   */
  function buildResolvedLedgerExportRows() {
    const entries = getFilteredEntries();
    const rev = computeSalesRevenueBreakdown(entries);
    const orderByCode = new Map(
      (ctx.state.orders || []).map((o) => [`#${o.id}`, o])
    );

    const resolvedRows: Array<SalesLedgerExcelRow & LedgerPdfRow> = entries.map(
      (entry) => {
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
        const unitPrice =
          entry.unitPrice ||
          Math.round(entry.amountPaid / Math.max(1, entry.qty));
        const statusLabel = isOrderSettled
          ? "PAID"
          : `TO PAY ${formatPeso(liveBalance, true)}`;

        return {
          logNo: entry.logNo,
          orNumber: entry.orNumber,
          isoDate: entry.isoDate,
          dateTime: entry.dateTime,
          categoryLabel: isFinishedGoods ? "Finished Goods" : "Custom Orders",
          orderRef: isFinishedGoods ? "STOCK" : entry.orderId,
          particulars: entry.particulars,
          clientName: entry.clientName,
          qty: entry.qty,
          unitPrice,
          paymentType: entry.paymentType,
          paymentMethod: entry.paymentMethod || "Cash",
          referenceNumber: entry.referenceNumber || "",
          amountPaid: entry.amountPaid,
          liveBalance,
          statusLabel,
          remarks: entry.remarks || "",
        };
      }
    );

    return { entries, rev, resolvedRows };
  }

  function clearExportBanner(): void {
    if (lastExportBanner?.blobUrl) {
      try {
        URL.revokeObjectURL(lastExportBanner.blobUrl);
      } catch {
        // ignore
      }
    }
    lastExportBanner = null;
  }

  function handlePdfExport(): void {
    if (isExporting) return;
    isExporting = true;
    try {
      const { entries, rev, resolvedRows } = buildResolvedLedgerExportRows();
      const generatedAt = new Date().toLocaleString("en-US", {
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      const filename = buildExportFilename("pdf");
      const pdfBytes = buildSalesLedgerPdfBytes({
        generatedAt,
        filterSummary: buildFilterSummaryLabel(),
        rows: resolvedRows,
        totalTransactions: entries.length,
        totalUnitsSold: rev.totalUnitsSold,
        totalRevenue: rev.totalRevenue,
        customOrdersRevenue: rev.customOrdersRevenue,
        finishedGoodsRevenue: rev.stockSalesRevenue,
      });

      clearExportBanner();
      const outcome = openOrDownloadPdfBlob(pdfBytes, filename);
      lastExportBanner = {
        kind: "pdf",
        filename,
        blobUrl: outcome.blobUrl,
        rowCount: entries.length,
      };
      render();
      ctx.showToast(
        outcome.openedInTab && !outcome.triggeredDownload
          ? `PDF Ledger ready (${entries.length} record${
              entries.length === 1 ? "" : "s"
            }) — opened in viewer.`
          : `PDF Ledger downloaded (${filename} • ${entries.length} record${
              entries.length === 1 ? "" : "s"
            }).`
      );
    } catch (err) {
      ctx.showToast(
        err instanceof Error
          ? `PDF export failed: ${err.message}`
          : "Unable to generate PDF ledger."
      );
    } finally {
      isExporting = false;
    }
  }

  function handleExcelExport(): void {
    if (isExporting) return;
    isExporting = true;
    try {
      const { entries, resolvedRows } = buildResolvedLedgerExportRows();
      const generatedAt = new Date().toLocaleString("en-US", {
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      const filename = buildExportFilename("xlsx");
      const xlsxBytes = buildSalesLedgerXlsxBytes({
        filterSummary: buildFilterSummaryLabel(),
        generatedAt,
        rows: resolvedRows,
        rawFilteredEntries: entries,
      });

      clearExportBanner();
      const blobUrl = downloadXlsxBlob(xlsxBytes, filename);
      lastExportBanner = {
        kind: "xlsx",
        filename,
        blobUrl,
        rowCount: entries.length,
      };
      render();
      ctx.showToast(
        `Excel Ledger exported (${filename} • ${entries.length} record${
          entries.length === 1 ? "" : "s"
        }).`
      );
    } catch (err) {
      ctx.showToast(
        err instanceof Error
          ? `Excel export failed: ${err.message}`
          : "Unable to generate Excel (.xlsx) ledger."
      );
    } finally {
      isExporting = false;
    }
  }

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
    const verifiedEntries = filterVerifiedActiveSalesEntries(
      ctx.state.salesLogbook || [],
      ctx.state.orders || []
    );
    return verifiedEntries.filter((entry) => {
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
                ? `<button type="button" class="proof-inline-chip" data-preview-src="${
                    isPrivateProofStorageReference(entry.paymentProofImage)
                      ? ""
                      : escapeHtml(entry.paymentProofImage)
                  }" ${
                    isPrivateProofStorageReference(entry.paymentProofImage)
                      ? `data-private-proof-preview-ref="${escapeHtml(
                          entry.paymentProofImage
                        )}"`
                      : ""
                  } data-preview-title="Payment Proof — ${escapeHtml(entry.logNo)}">
                    <img src="${
                      isPrivateProofStorageReference(entry.paymentProofImage)
                        ? ""
                        : escapeHtml(entry.paymentProofImage)
                    }" ${
                      isPrivateProofStorageReference(entry.paymentProofImage)
                        ? `data-private-proof-image-ref="${escapeHtml(
                            entry.paymentProofImage
                          )}"`
                        : ""
                    } alt="Proof" />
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
            <button type="button" id="logExportPdfBtn" class="btn btn-red btn-sm" ${
              isExporting ? "disabled" : ""
            } title="Generate multi-page PDF ledger (mobile &amp; desktop friendly)">Export PDF</button>
            <button type="button" id="logExportExcelBtn" class="btn btn-light btn-sm" ${
              isExporting ? "disabled" : ""
            } title="Download formatted Excel (.xlsx) spreadsheet">Export Excel (.xlsx)</button>
            <button type="button" id="logPrintBtn" class="btn btn-light btn-sm" title="Print Ledger (opens PDF automatically on mobile)">Print Ledger</button>
          </div>
        </div>

        ${
          lastExportBanner
            ? `<div class="auto-link-strip" style="margin:6px 0 8px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;" role="status">
                <div style="font-size:0.8rem;min-width:0;flex:1;">
                  <strong>${
                    lastExportBanner.kind === "pdf"
                      ? "PDF Ledger Generated"
                      : "Excel Workbook Ready"
                  }:</strong>
                  <span>${escapeHtml(lastExportBanner.filename)} (${lastExportBanner.rowCount} record${
                lastExportBanner.rowCount === 1 ? "" : "s"
              })</span>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                  ${
                    lastExportBanner.kind === "pdf"
                      ? `<a href="${lastExportBanner.blobUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-light btn-sm" style="text-decoration:none;">Open PDF</a>`
                      : ""
                  }
                  <a href="${lastExportBanner.blobUrl}" download="${escapeHtml(
                lastExportBanner.filename
              )}" class="btn btn-red btn-sm" style="text-decoration:none;">Download ${
                lastExportBanner.kind === "pdf" ? "PDF" : ".xlsx"
              }</a>
                  <button type="button" id="logDismissExportBannerBtn" class="link-mini-btn">Dismiss</button>
                </div>
              </div>`
            : ""
        }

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
    hydratePrivateProofImages(container);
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

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const privateProofPreview = target.closest<HTMLElement>(
      "[data-private-proof-preview-ref]"
    );
    if (privateProofPreview) {
      try {
        const src = await resolveStoredImageUrl(
          privateProofPreview.getAttribute("data-private-proof-preview-ref") || ""
        );
        ctx.openImagePreview(
          src,
          privateProofPreview.getAttribute("data-preview-title") || "Payment Proof"
        );
      } catch (err) {
        logWarn("SalesLogbook", "Could not open private payment proof.", err);
        ctx.showToast("Payment proof could not be loaded. Please try again.", "error");
      }
      return;
    }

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

    if (target.closest("#logDismissExportBannerBtn")) {
      clearExportBanner();
      render();
      return;
    }

    if (target.closest("#logExportPdfBtn")) {
      handlePdfExport();
      return;
    }

    if (target.closest("#logExportExcelBtn")) {
      handleExcelExport();
      return;
    }

    if (target.closest("#logPrintBtn")) {
      // Mobile browsers & Messenger WebView ignore window.print(); generate real PDF automatically
      if (isLikelyMobileOrWebView()) {
        handlePdfExport();
        return;
      }
      const { entries: printableEntries, rev: printableRev, resolvedRows } =
        buildResolvedLedgerExportRows();
      const rows = resolvedRows
        .map((r) => {
          const methodLine = r.referenceNumber
            ? `${r.paymentMethod} (Ref: ${r.referenceNumber})`
            : r.paymentMethod;
          return `<tr>
            <td>${escapeHtml(r.logNo)}</td>
            <td>${escapeHtml(r.isoDate)}</td>
            <td>${escapeHtml(r.categoryLabel)}</td>
            <td>${escapeHtml(r.particulars)} (${escapeHtml(r.orderRef)})</td>
            <td>${escapeHtml(r.clientName)}</td>
            <td>${r.qty} pcs</td>
            <td>${formatPeso(r.unitPrice, true)}</td>
            <td>${formatPeso(r.amountPaid, true)}</td>
            <td>${escapeHtml(r.paymentType)}</td>
            <td>${escapeHtml(methodLine)}</td>
            <td>${escapeHtml(r.statusLabel)}</td>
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
