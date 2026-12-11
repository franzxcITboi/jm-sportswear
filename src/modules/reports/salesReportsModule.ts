// ============================================================================
// JM MAKER SPORTSWEAR — SIMPLIFIED SALES REPORTS & GRAPH ANALYTICS MODULE
// Overhauled per adviser feedback:
//   - Clean, uncluttered layout with crisp SVG graphs:
//       * Daily Sales graph
//       * Weekly Sales graph (7-day breakdown)
//       * Monthly Sales graph (daily/weekly distribution)
//       * Overall Sales Trends graph (12-month trajectory + bar comparison)
//       * Custom Date Range filter
//   - Accurate metrics based solely on verified recorded transactions
//   - CSV & Print/PDF export + OTP-protected Backup / Restore / Reset utilities
// ============================================================================

import { STORAGE_KEY } from "../../config/constants";
import { getOwnerSession } from "../../services/authService";
import {
  resetOwnerDataInSupabase,
  updateOwnerProfileInSupabase,
} from "../../services/supabaseRepository";
import {
  loadSystemState,
  resetSystemState,
} from "../../store/systemStore";
import {
  computeSalesRevenueBreakdown,
  filterVerifiedActiveSalesEntries,
  inferSalesCategory,
  roundCurrency,
} from "../../utils/calculations";
import {
  renderBarChartSvg,
  renderTrendLineChartSvg,
  type ChartDatum,
} from "../../utils/charts";
import { escapeHtml } from "../../utils/dom";
import { buildSalesReportXlsxBytes } from "../../utils/excelExport";
import {
  formatPeso,
  formatTimeNow,
  getTodayIsoDate,
} from "../../utils/formatters";
import {
  renderJerseyOrderIcon,
  renderJerseyPesoIcon,
  renderPesoPaymentIcon,
  renderSalesGraphIcon,
  renderStackedJerseysIcon,
} from "../../utils/icons";
import { renderInfoTip } from "../../utils/infoTip";
import type { ModuleContext } from "../moduleTypes";
import {
  buildPrintableSalesReportHtml,
  buildSalesCsvContent,
  buildYearMonths,
} from "./salesReportMetrics";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

type ReportViewMode = "DAILY" | "WEEKLY" | "MONTHLY" | "TRENDS" | "CUSTOM";
type SalesCategoryFilter = "ALL" | "custom_orders" | "finished_goods";

function shiftIsoDate(iso: string, deltaDays: number): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return getTodayIsoDate();
  d.setDate(d.getDate() + deltaDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function shortDateLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function initAnalyticsUtilitiesModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("analyticsPageContent");

  let viewMode: ReportViewMode = "WEEKLY";
  let categoryFilter: SalesCategoryFilter = "ALL";
  let selectedDay = getTodayIsoDate();
  let selectedWeekEnd = getTodayIsoDate();
  let selectedMonthKey = getTodayIsoDate().slice(0, 7);
  let customFrom = shiftIsoDate(getTodayIsoDate(), -13);
  let customTo = getTodayIsoDate();

  function getCategoryLabel(cat: SalesCategoryFilter): string {
    if (cat === "finished_goods") return "Finished Goods";
    if (cat === "custom_orders") return "Custom Orders";
    return "All Categories (Custom Orders + Finished Goods)";
  }

  function getFilteredData(): {
    periodLabel: string;
    allPeriodEntries: typeof ctx.state.salesLogbook;
    entries: typeof ctx.state.salesLogbook;
    barData: ChartDatum[];
    trendData: ChartDatum[];
  } {
    const allVerified = filterVerifiedActiveSalesEntries(
      ctx.state.salesLogbook || [],
      ctx.state.orders || []
    );
    const applyCat = (list: typeof allVerified) =>
      categoryFilter === "ALL"
        ? list
        : list.filter((e) => inferSalesCategory(e) === categoryFilter);

    const all = applyCat(allVerified);
    const currentYear = Number(getTodayIsoDate().slice(0, 4));
    const months = buildYearMonths(currentYear);

    const annualTrend: ChartDatum[] = months.map((m) => {
      const monthRows = all.filter((e) => (e.isoDate || "").startsWith(m.key));
      const mTotal = roundCurrency(
        monthRows.reduce((sum, e) => sum + roundCurrency(e.amountPaid), 0)
      );
      return {
        label: m.short,
        value: mTotal,
        sublabel: `${m.full} • ${monthRows.length} txn${
          monthRows.length === 1 ? "" : "s"
        }`,
      };
    });

    if (viewMode === "DAILY") {
      const allPeriodEntries = allVerified.filter(
        (e) => e.isoDate === selectedDay
      );
      const dayEntries = [...applyCat(allPeriodEntries)].sort((a, b) =>
        (a.logNo || "").localeCompare(b.logNo || "", undefined, { numeric: true })
      );
      const byTxn: ChartDatum[] = dayEntries.map((e) => ({
        label: e.logNo || e.orderId.replace(/^#/, "#"),
        value: roundCurrency(e.amountPaid),
        sublabel: `${selectedDay} • ${e.orderId} • ${e.clientName} • ${
          e.paymentMethod || "Cash"
        }`,
      }));
      return {
        periodLabel: `Daily Sales (${shortDateLabel(selectedDay)})`,
        allPeriodEntries,
        entries: dayEntries,
        barData: byTxn,
        trendData: annualTrend,
      };
    }

    if (viewMode === "WEEKLY") {
      const start = shiftIsoDate(selectedWeekEnd, -6);
      const allPeriodEntries = allVerified.filter(
        (e) => e.isoDate >= start && e.isoDate <= selectedWeekEnd
      );
      const weekEntries = applyCat(allPeriodEntries);
      const barData: ChartDatum[] = [];
      for (let i = 6; i >= 0; i -= 1) {
        const iso = shiftIsoDate(selectedWeekEnd, -i);
        const dayRows = weekEntries.filter((e) => e.isoDate === iso);
        const total = roundCurrency(
          dayRows.reduce((s, e) => s + roundCurrency(e.amountPaid), 0)
        );
        barData.push({
          label: shortDateLabel(iso),
          value: total,
          sublabel: `${iso} • ${dayRows.length} txn${
            dayRows.length === 1 ? "" : "s"
          }`,
        });
      }
      return {
        periodLabel: `Weekly Sales (${shortDateLabel(start)} – ${shortDateLabel(
          selectedWeekEnd
        )})`,
        allPeriodEntries,
        entries: weekEntries,
        barData,
        trendData: annualTrend,
      };
    }

    if (viewMode === "MONTHLY") {
      const allPeriodEntries = allVerified.filter((e) =>
        (e.isoDate || "").startsWith(selectedMonthKey)
      );
      const monthEntries = applyCat(allPeriodEntries);
      const mObj = months.find((m) => m.key === selectedMonthKey);
      const [mYearStr, mMonthStr] = selectedMonthKey.split("-");
      const mYear = Number(mYearStr) || currentYear;
      const mMonth = Number(mMonthStr) || 1;
      const daysInMonth = new Date(mYear, mMonth, 0).getDate();
      const shortMonth = SHORT_MONTHS[Math.max(0, Math.min(11, mMonth - 1))];

      const byDay = new Map<string, { value: number; txns: number }>();
      monthEntries.forEach((e) => {
        const cur = byDay.get(e.isoDate) || { value: 0, txns: 0 };
        cur.value = roundCurrency(cur.value + roundCurrency(e.amountPaid));
        cur.txns += 1;
        byDay.set(e.isoDate, cur);
      });

      const barData: ChartDatum[] = [];
      for (let d = 1; d <= daysInMonth; d += 1) {
        const dd = String(d).padStart(2, "0");
        const iso = `${mYear}-${String(mMonth).padStart(2, "0")}-${dd}`;
        const stat = byDay.get(iso);
        barData.push({
          label: `${shortMonth} ${d}`,
          value: stat?.value ?? 0,
          sublabel: `${iso} • ${stat?.txns ?? 0} txn${
            (stat?.txns ?? 0) === 1 ? "" : "s"
          }`,
        });
      }

      return {
        periodLabel: `Monthly Sales (${mObj ? mObj.full : selectedMonthKey})`,
        allPeriodEntries,
        entries: monthEntries,
        barData,
        trendData: annualTrend,
      };
    }

    if (viewMode === "CUSTOM") {
      const rawFrom = customFrom || shiftIsoDate(getTodayIsoDate(), -13);
      const rawTo = customTo || getTodayIsoDate();
      const effectiveFrom = rawFrom > rawTo ? rawTo : rawFrom;
      const effectiveTo = rawFrom > rawTo ? rawFrom : rawTo;
      const allPeriodEntries = allVerified.filter((e) => {
        if (effectiveFrom && e.isoDate < effectiveFrom) return false;
        if (effectiveTo && e.isoDate > effectiveTo) return false;
        return true;
      });
      const rangeEntries = applyCat(allPeriodEntries);

      const startDt = new Date(`${effectiveFrom}T00:00:00`);
      const endDt = new Date(`${effectiveTo}T00:00:00`);
      const spanDays =
        !Number.isNaN(startDt.getTime()) && !Number.isNaN(endDt.getTime())
          ? Math.round((endDt.getTime() - startDt.getTime()) / 86_400_000) + 1
          : 0;

      let barData: ChartDatum[] = [];
      if (spanDays >= 1 && spanDays <= 62) {
        const byDay = new Map<string, { value: number; txns: number }>();
        rangeEntries.forEach((e) => {
          const cur = byDay.get(e.isoDate) || { value: 0, txns: 0 };
          cur.value = roundCurrency(cur.value + roundCurrency(e.amountPaid));
          cur.txns += 1;
          byDay.set(e.isoDate, cur);
        });
        for (let i = 0; i < spanDays; i += 1) {
          const iso = shiftIsoDate(effectiveFrom, i);
          const stat = byDay.get(iso);
          barData.push({
            label: shortDateLabel(iso),
            value: stat?.value ?? 0,
            sublabel: `${iso} • ${stat?.txns ?? 0} txn${
              (stat?.txns ?? 0) === 1 ? "" : "s"
            }`,
          });
        }
      } else if (spanDays > 62) {
        const byMonth = new Map<string, { value: number; txns: number }>();
        rangeEntries.forEach((e) => {
          const mk = (e.isoDate || "").slice(0, 7);
          const cur = byMonth.get(mk) || { value: 0, txns: 0 };
          cur.value = roundCurrency(cur.value + roundCurrency(e.amountPaid));
          cur.txns += 1;
          byMonth.set(mk, cur);
        });
        let cursor = new Date(startDt.getFullYear(), startDt.getMonth(), 1);
        const endMonth = new Date(endDt.getFullYear(), endDt.getMonth(), 1);
        while (cursor <= endMonth) {
          const yr = cursor.getFullYear();
          const mo = cursor.getMonth();
          const mk = `${yr}-${String(mo + 1).padStart(2, "0")}`;
          const stat = byMonth.get(mk);
          barData.push({
            label: `${SHORT_MONTHS[mo]} '${String(yr).slice(-2)}`,
            value: stat?.value ?? 0,
            sublabel: `${SHORT_MONTHS[mo]} ${yr} • ${stat?.txns ?? 0} txn${
              (stat?.txns ?? 0) === 1 ? "" : "s"
            }`,
          });
          cursor = new Date(yr, mo + 1, 1);
        }
      }

      return {
        periodLabel: `Custom Range (${effectiveFrom} to ${effectiveTo})`,
        allPeriodEntries,
        entries: rangeEntries,
        barData,
        trendData: annualTrend,
      };
    }

    const allPeriodEntries = allVerified.filter((e) =>
      (e.isoDate || "").startsWith(String(currentYear))
    );
    const yearEntries = applyCat(allPeriodEntries);
    return {
      periodLabel: `Overall Sales Trends (${currentYear})`,
      allPeriodEntries,
      entries: yearEntries,
      barData: annualTrend,
      trendData: annualTrend,
    };
  }

  function render(): void {
    if (!container) return;

    const currentYear = Number(getTodayIsoDate().slice(0, 4));
    const months = buildYearMonths(currentYear);
    const { periodLabel, allPeriodEntries, entries, barData, trendData } =
      getFilteredData();
    const rev = computeSalesRevenueBreakdown(entries);
    const periodTotals = computeSalesRevenueBreakdown(allPeriodEntries);

    const txnRows =
      entries.length > 0
        ? entries
            .slice(0, 25)
            .map((e) => {
              const isFg = inferSalesCategory(e) === "finished_goods";
              return `<tr>
                <td class="col-rep-txn"><strong>${escapeHtml(e.logNo)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(e.isoDate)}</small></td>
                <td class="col-rep-category"><span class="module-tag ${isFg ? "tag-green" : "tag-blue"}">${
                isFg ? "Finished Goods" : "Custom Orders"
              }</span></td>
                <td class="col-rep-customer"><strong>${escapeHtml(e.clientName)}</strong> (${escapeHtml(e.orderId)})</td>
                <td class="col-rep-particulars">${escapeHtml(e.particulars)}</td>
                <td class="col-rep-method">${escapeHtml(e.paymentMethod || "Cash")}${
                e.referenceNumber ? ` <small>(${escapeHtml(e.referenceNumber)})</small>` : ""
              }</td>
                <td class="col-rep-amount"><strong style="color:var(--green-text);">${formatPeso(
                  e.amountPaid,
                  true
                )}</strong></td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:14px;">No verified transactions in this period and category.</td></tr>`;

    const periodFilterHtml =
      viewMode === "DAILY"
        ? `<input type="date" id="repDayInput" class="toolbar-input" value="${selectedDay}" />`
        : viewMode === "WEEKLY"
        ? `<input type="date" id="repWeekEndInput" class="toolbar-input" value="${selectedWeekEnd}" title="Week ending date" />`
        : viewMode === "MONTHLY"
        ? `<select id="repMonthSelect" class="toolbar-input" style="width:auto;">
            ${months
              .map(
                (m) =>
                  `<option value="${m.key}" ${
                    m.key === selectedMonthKey ? "selected" : ""
                  }>${m.full}</option>`
              )
              .join("")}
          </select>`
        : viewMode === "CUSTOM"
        ? `<input type="date" id="repDateFrom" class="toolbar-input" value="${customFrom}" />
           <input type="date" id="repDateTo" class="toolbar-input" value="${customTo}" />`
        : "";

    container.innerHTML = `
      <input type="file" id="anRestoreBackupInput" accept="application/json,.json" hidden />

      <!-- CLEAN FILTER BAR -->
      <div class="subnav-bar">
        <div class="subnav-tabs">
          <button type="button" class="subnav-btn ${viewMode === "DAILY" ? "active" : ""}" data-report-mode="DAILY">Daily</button>
          <button type="button" class="subnav-btn ${viewMode === "WEEKLY" ? "active" : ""}" data-report-mode="WEEKLY">Weekly</button>
          <button type="button" class="subnav-btn ${viewMode === "MONTHLY" ? "active" : ""}" data-report-mode="MONTHLY">Monthly</button>
          <button type="button" class="subnav-btn ${viewMode === "TRENDS" ? "active" : ""}" data-report-mode="TRENDS">Overall Trends</button>
          <button type="button" class="subnav-btn ${viewMode === "CUSTOM" ? "active" : ""}" data-report-mode="CUSTOM">Custom Range</button>
        </div>

        <div class="toolbar-group">
          ${periodFilterHtml}
          <button type="button" id="anExportXlsxBtn" class="btn btn-light btn-sm" title="Download editable Microsoft Excel (.xlsx) sales report">Export to Excel (.xlsx)</button>
          <button type="button" id="anExportCsvBtn" class="btn btn-light btn-sm">Export CSV</button>
          <button type="button" id="anExportPdfBtn" class="btn btn-red btn-sm">Print / PDF</button>
        </div>
      </div>

      <!-- COMPACT VERIFIED KPI ROW -->
      <div class="kpi-strip compact-kpi-strip">
        <div class="kpi-box kpi-box-with-icon">
          ${renderJerseyPesoIcon("green")}
          <div class="kpi-box-body">
            <span class="kpi-label">Verified Revenue</span>
            <strong class="kpi-val kpi-green">${formatPeso(rev.totalRevenue, true)}</strong>
            <span class="kpi-meta">Custom: ${formatPeso(periodTotals.customOrdersRevenue)} &bull; FG: ${formatPeso(periodTotals.stockSalesRevenue)}</span>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderJerseyOrderIcon("red")}
          <div class="kpi-box-body">
            <span class="kpi-label">Transactions</span>
            <strong class="kpi-val">${rev.totalTransactions}</strong>
            <span class="kpi-meta">${escapeHtml(
              categoryFilter === "ALL"
                ? "All Verified"
                : categoryFilter === "finished_goods"
                ? "Finished Goods"
                : "Custom Orders"
            )}</span>
          </div>
        </div>
        <div class="kpi-box kpi-box-interactive">
          <div class="kpi-head-with-select">
            <span class="kpi-label" style="display:inline-flex;align-items:center;gap:6px;">${renderStackedJerseysIcon("slate", "sm")} Units Sold</span>
            <select id="repUnitsCategorySelect" class="kpi-inline-select" aria-label="Select sales unit category">
              <option value="ALL" ${categoryFilter === "ALL" ? "selected" : ""}>All Units</option>
              <option value="custom_orders" ${categoryFilter === "custom_orders" ? "selected" : ""}>Custom Orders</option>
              <option value="finished_goods" ${categoryFilter === "finished_goods" ? "selected" : ""}>Finished Goods</option>
            </select>
          </div>
          <strong class="kpi-val">${rev.totalUnitsSold} pcs</strong>
          <span class="kpi-meta">Custom: ${periodTotals.customOrdersUnits} pcs &bull; Finished Goods: ${periodTotals.stockSalesUnits} pcs</span>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon("amber")}
          <div class="kpi-box-body">
            <span class="kpi-label">Payment Split</span>
            <strong class="kpi-val" style="font-family:var(--font-body);font-size:0.86rem;line-height:1.35;">
              Cash ${formatPeso(rev.cashTotal)} &bull; GCash ${formatPeso(rev.gcashTotal)}
            </strong>
            <span class="kpi-meta">Bank/Maya: ${formatPeso(rev.bankTotal + rev.mayaTotal)}</span>
          </div>
        </div>
      </div>

      <!-- GRAPHICAL SALES PERFORMANCE PANELS -->
      <div class="control-grid-2">
        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              ${renderSalesGraphIcon("red", "sm")}
              <h2>${periodLabel}</h2>
              ${renderInfoTip("Visual breakdown of verified sales revenue for the selected reporting period.")}
            </div>
            <span class="module-tag tag-green">${formatPeso(rev.totalRevenue, true)}</span>
          </div>
          ${renderBarChartSvg(barData, {
            height: 215,
            emptyMessage: "No verified sales recorded for this period.",
          })}
        </section>

        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              ${renderSalesGraphIcon("green", "sm")}
              <h2>Overall Sales Trend (${currentYear})</h2>
              ${renderInfoTip("Month-by-month revenue trajectory computed directly from verified transactions.")}
            </div>
            <span class="module-tag tag-blue">12-Month Trend</span>
          </div>
          ${renderTrendLineChartSvg(trendData, {
            height: 215,
            emptyMessage: "No sales recorded in this year yet.",
          })}
        </section>
      </div>

      <!-- VERIFIED TRANSACTIONS IN PERIOD -->
      <section class="module-card">
        <div class="module-top">
          <h2>Verified Transactions (${entries.length})</h2>
          <button type="button" id="anOpenHistoryBtn" class="btn btn-light btn-sm">Full Sales History &rarr;</button>
        </div>
        <div class="table-scroll">
          <table class="clean-table sales-reports-table">
            <thead>
              <tr>
                <th class="col-rep-txn">Txn &amp; Date</th>
                <th class="col-rep-category">Category</th>
                <th class="col-rep-customer">Customer / Order</th>
                <th class="col-rep-particulars">Particulars</th>
                <th class="col-rep-method">Payment Method</th>
                <th class="col-rep-amount">Amount</th>
              </tr>
            </thead>
            <tbody>${txnRows}</tbody>
          </table>
        </div>
      </section>

      <!-- COMPACT DATABASE BACKUP & RECOVERY BAR -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Backup &amp; Recovery</h2>
            ${renderInfoTip("Export or restore a full JSON snapshot of orders, inventory, staff attendance, and sales.")}
          </div>
          <div class="toolbar-group">
            <span class="module-tag tag-green">Last: ${ctx.state.lastBackupTime}</span>
            <button type="button" id="anBackupBtn" class="btn btn-light btn-sm">Download Backup</button>
            <button type="button" id="anRestoreBtn" class="btn btn-light btn-sm">Restore Backup</button>
            <button type="button" id="anClearDataBtn" class="btn btn-danger-outline btn-sm">Reset Store Data</button>
          </div>
        </div>
      </section>
    `;
  }

  container?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    if (target.id === "repUnitsCategorySelect") {
      categoryFilter = (target.value || "ALL") as SalesCategoryFilter;
      render();
    } else if (target.id === "repDayInput") {
      selectedDay = target.value || getTodayIsoDate();
      render();
    } else if (target.id === "repWeekEndInput") {
      selectedWeekEnd = target.value || getTodayIsoDate();
      render();
    } else if (target.id === "repMonthSelect") {
      selectedMonthKey = target.value;
      render();
    } else if (target.id === "repDateFrom") {
      customFrom = target.value;
      render();
    } else if (target.id === "repDateTo") {
      customTo = target.value;
      render();
    } else if (target.id === "anRestoreBackupInput") {
      const file = (target as HTMLInputElement).files?.[0];
      if (!file) return;
      (target as HTMLInputElement).value = "";

      const verified = await ctx.requireOwnerVerification(
        "Verify Restore Backup",
        "Click the Verification Link sent to your Gmail before restoring a database snapshot."
      );
      if (!verified) return;

      const confirmed = await ctx.confirmAction({
        title: "Restore Backup Snapshot",
        message: `Restore records from "${file.name}"? This replaces current local workspace records.`,
        confirmLabel: "Restore",
        tone: "warning",
      });
      if (!confirmed) return;

      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.orders)) {
          ctx.showToast("Invalid backup JSON format.");
          return;
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed));
        Object.assign(ctx.state, loadSystemState());
        ctx.refreshAll();
        ctx.showToast("Backup restored successfully.");
      } catch {
        ctx.showToast("Could not read backup file.");
      }
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    const tabBtn = target.closest("[data-report-mode]") as HTMLElement | null;
    if (tabBtn) {
      viewMode = (tabBtn.getAttribute("data-report-mode") ||
        "WEEKLY") as ReportViewMode;
      render();
      return;
    }

    if (target.closest("#anOpenHistoryBtn")) {
      ctx.navigateTo("sales-logbook");
      return;
    }

    if (target.closest("#anExportXlsxBtn")) {
      const { periodLabel, allPeriodEntries, entries } = getFilteredData();
      const exportEntries = categoryFilter === "ALL" ? allPeriodEntries : entries;
      const bytes = buildSalesReportXlsxBytes({
        periodLabel,
        categoryFilterLabel: getCategoryLabel(categoryFilter),
        entries: exportEntries,
      });
      const blob = new Blob([bytes.buffer as ArrayBuffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const catSlug =
        categoryFilter === "ALL"
          ? "all"
          : categoryFilter === "finished_goods"
          ? "finished-goods"
          : "custom-orders";
      a.download = `JM-Maker-Sales-Report-${viewMode.toLowerCase()}-${catSlug}-${getTodayIsoDate()}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ctx.showToast("Editable Excel sales report (.xlsx) exported!");
      return;
    }

    if (target.closest("#anExportCsvBtn")) {
      const { entries } = getFilteredData();
      const csv = buildSalesCsvContent(entries);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `JM-Maker-Sales-Report-${viewMode.toLowerCase()}-${getTodayIsoDate()}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ctx.showToast("Sales report CSV exported.");
      return;
    }

    if (target.closest("#anExportPdfBtn")) {
      const { periodLabel, entries } = getFilteredData();
      ctx.printHtml(buildPrintableSalesReportHtml(entries, periodLabel));
      return;
    }

    if (target.closest("#anBackupBtn")) {
      const confirmed = await ctx.confirmAction({
        title: "Download Backup",
        message: "Download a full JSON backup snapshot of your current system records?",
        confirmLabel: "Download",
      });
      if (!confirmed) return;

      ctx.state.lastBackupTime = formatTimeNow();
      const sess = getOwnerSession();
      if (sess?.userId) {
        void updateOwnerProfileInSupabase(sess.userId, {
          lastBackupAt: new Date().toISOString(),
        });
      }
      const blob = new Blob([JSON.stringify(ctx.state, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `JM-Maker-Backup-${getTodayIsoDate()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ctx.refreshAll();
      ctx.showToast("JSON backup downloaded.");
      return;
    }

    if (target.closest("#anRestoreBtn")) {
      document.getElementById("anRestoreBackupInput")?.click();
      return;
    }

    if (target.closest("#anClearDataBtn")) {
      const verified = await ctx.requireOwnerVerification(
        "Verify Reset Store Data",
        "Click the Verification Link sent to your Gmail before clearing store records."
      );
      if (!verified) return;

      const confirmed = await ctx.confirmAction({
        title: "Reset Store Data",
        message:
          "Are you sure you want to permanently clear all orders, inventory, attendance, and sales records?",
        confirmLabel: "Confirm Reset",
        tone: "danger",
      });
      if (!confirmed) return;

      await resetOwnerDataInSupabase();
      const fresh = resetSystemState();
      Object.assign(ctx.state, fresh);
      ctx.refreshAll();
      ctx.showToast("Store records cleared.");
    }
  });

  return { render };
}
