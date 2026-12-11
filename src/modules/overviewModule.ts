// ============================================================================
// JM MAKER SPORTSWEAR — DASHBOARD OVERVIEW MODULE
// Features:
//   - Relocated 4 Sales Summary KPI Panels (Transactions, Units Sold,
//     Verified Sales, Pending Balances) with jersey-themed rounded icons
//   - Top Row (2 balanced panels): [ REVENUE & SALES GRAPH ] | [ RECENT ORDERS ]
//     with small jersey thumbnails
//   - Bottom Row (full width): [ INVENTORY / FINISHED GOODS MONITORING ]
// ============================================================================

import type { SalesLogbookEntry } from "../types/system.types";
import {
  computeSalesRevenueBreakdown,
  computeStockStatus,
  filterVerifiedActiveSalesEntries,
  getOrderFinancialSummary,
  roundCurrency,
} from "../utils/calculations";
import { renderTrendLineChartSvg, type ChartDatum } from "../utils/charts";
import { escapeHtml } from "../utils/dom";
import {
  formatPeso,
  formatSizeSummary,
  formatStageEcommerce,
  getTodayIsoDate,
} from "../utils/formatters";
import {
  renderJerseyOrderIcon,
  renderJerseyPesoIcon,
  renderMiniJerseyThumbHtml,
  renderPesoPaymentIcon,
  renderSalesGraphIcon,
  renderStackedJerseysIcon,
} from "../utils/icons";
import { renderInfoTip } from "../utils/infoTip";
import type { ModuleContext } from "./moduleTypes";

const MONTH_SHORT = [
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

export function initOverviewModule(ctx: ModuleContext): { render: () => void } {
  const container = document.getElementById("overviewPageContent");
  let graphRange: "7D" | "6M" | "1Y" = "7D";

  function buildRangeSeriesAndEntries(): {
    rangeEntries: SalesLogbookEntry[];
    chartData: ChartDatum[];
  } {
    const entries = filterVerifiedActiveSalesEntries(
      ctx.state.salesLogbook || [],
      ctx.state.orders || []
    );
    const todayIso = getTodayIsoDate();
    const [yyyyNum, mmNum, ddNum] = todayIso.split("-").map(Number);
    const today = new Date(yyyyNum, (mmNum || 1) - 1, ddNum || 1);

    if (graphRange === "7D") {
      const days: Array<{ label: string; iso: string; value: number; txns: number }> = [];
      for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const iso = `${yyyy}-${mm}-${dd}`;
        days.push({
          label: `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`,
          iso,
          value: 0,
          txns: 0,
        });
      }
      const startIso = days[0].iso;
      const endIso = days[days.length - 1].iso;
      const rangeEntries = entries.filter(
        (e) => e.isoDate >= startIso && e.isoDate <= endIso
      );
      rangeEntries.forEach((e) => {
        const slot = days.find((d) => d.iso === e.isoDate);
        if (slot) {
          slot.value = roundCurrency(slot.value + roundCurrency(e.amountPaid));
          slot.txns += 1;
        }
      });
      return {
        rangeEntries,
        chartData: days.map((d) => ({
          label: d.label,
          value: d.value,
          sublabel: `${d.iso} • ${d.txns} txn${d.txns === 1 ? "" : "s"}`,
        })),
      };
    }

    if (graphRange === "1Y") {
      const targetYear = today.getFullYear();
      const months: Array<{ label: string; value: number; txns: number }> =
        MONTH_SHORT.map((label) => ({ label, value: 0, txns: 0 }));
      const rangeEntries = entries.filter((e) => {
        const match = String(e.isoDate || "").match(/^(\d{4})-(0[1-9]|1[0-2])/);
        return Boolean(match && Number(match[1]) === targetYear);
      });
      rangeEntries.forEach((e) => {
        const match = String(e.isoDate || "").match(/^(\d{4})-(0[1-9]|1[0-2])/);
        if (!match) return;
        const monthIdx = Number(match[2]) - 1;
        if (monthIdx >= 0 && monthIdx < 12) {
          months[monthIdx].value = roundCurrency(
            months[monthIdx].value + roundCurrency(e.amountPaid)
          );
          months[monthIdx].txns += 1;
        }
      });
      return {
        rangeEntries,
        chartData: months.map((m) => ({
          label: m.label,
          value: m.value,
          sublabel: `${m.label} ${targetYear} • ${m.txns} txn${
            m.txns === 1 ? "" : "s"
          }`,
        })),
      };
    }

    // Last 6 chronological months
    const months: Array<{
      label: string;
      fullLabel: string;
      key: string;
      value: number;
      txns: number;
    }> = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const yr = d.getFullYear();
      const key = `${yr}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const shortMonth = MONTH_SHORT[d.getMonth()];
      months.push({
        label: yr !== today.getFullYear() ? `${shortMonth} '${String(yr).slice(-2)}` : shortMonth,
        fullLabel: `${shortMonth} ${yr}`,
        key,
        value: 0,
        txns: 0,
      });
    }
    const validKeys = new Set(months.map((m) => m.key));
    const rangeEntries = entries.filter((e) =>
      validKeys.has((e.isoDate || "").slice(0, 7))
    );
    rangeEntries.forEach((e) => {
      const mKey = (e.isoDate || "").slice(0, 7);
      const slot = months.find((m) => m.key === mKey);
      if (slot) {
        slot.value = roundCurrency(slot.value + roundCurrency(e.amountPaid));
        slot.txns += 1;
      }
    });
    return {
      rangeEntries,
      chartData: months.map((m) => ({
        label: m.label,
        value: m.value,
        sublabel: `${m.fullLabel} • ${m.txns} txn${m.txns === 1 ? "" : "s"}`,
      })),
    };
  }

  function render(): void {
    if (!container) return;

    const allVerifiedSales = filterVerifiedActiveSalesEntries(
      ctx.state.salesLogbook || [],
      ctx.state.orders || []
    );
    const allTimeSales = computeSalesRevenueBreakdown(allVerifiedSales);
    const totalPendingBal = (ctx.state.orders || []).reduce((sum, o) => {
      if (o.stage === "Cancelled") return sum;
      return sum + getOrderFinancialSummary(o).remainingBalance;
    }, 0);

    const { rangeEntries, chartData } = buildRangeSeriesAndEntries();
    const rev = computeSalesRevenueBreakdown(rangeEntries);

    const activeOrders = ctx.state.orders.filter(
      (o) => o.stage !== "Released" && o.stage !== "Cancelled"
    );
    const recentOrders = (activeOrders.length > 0 ? activeOrders : ctx.state.orders).slice(0, 5);

    const stockItems = ctx.state.inventory.filter(
      (i) => i.category === "Stock Apparel"
    );
    const completedCustom = ctx.state.inventory.filter(
      (i) => i.category === "Completed Custom"
    );
    const inStockCnt = stockItems.filter(
      (i) => computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "In Stock"
    ).length;
    const lowStockCnt = stockItems.filter(
      (i) => computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "Low Stock"
    ).length;
    const outStockCnt = stockItems.filter(
      (i) => computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "Out of Stock"
    ).length;

    const customOrderListHtml =
      recentOrders.length > 0
        ? recentOrders
            .map((order) => {
              const fin = getOrderFinancialSummary(order);
              const bal = fin.remainingBalance;
              const isPaid = fin.isFullyPaid;
              const isPartial = fin.isPartiallyPaid;
              const pillCls = isPaid
                ? "status-available"
                : isPartial
                ? "status-processing"
                : "status-pending";
              const statusText = isPaid
                ? "PAID"
                : isPartial
                ? `PARTIALLY PAID (Bal: ${formatPeso(bal)})`
                : `TO PAY (${formatPeso(bal)})`;
              const jerseyThumb = renderMiniJerseyThumbHtml({
                imageUrl: order.jerseyTemplateImage,
                colorway: order.colorway,
                label: `${order.sublimationType} (${order.colorway || "Custom"})`,
              });
              return `
                <div class="dash-order-row" data-dash-order-id="${escapeHtml(order.id)}">
                  ${jerseyThumb}
                  <div class="dash-order-main">
                    <div class="dash-order-head">
                      <strong>#${escapeHtml(order.id)} &mdash; ${escapeHtml(order.clientName)}</strong>
                      <span class="status-pill ${pillCls}">${statusText}</span>
                    </div>
                    <div class="dash-order-sub">
                      <span>${escapeHtml(order.sublimationType)} &bull; ${order.totalQty} pcs (${formatSizeSummary(
                order.sizes
              )})</span>
                      <span class="stage-mini-tag">${formatStageEcommerce(
                        order.stage
                      )}</span>
                    </div>
                  </div>
                  <div class="dash-order-actions">
                    <button type="button" class="btn btn-light btn-sm" data-dash-open-pos="${escapeHtml(
                      order.id
                    )}">POS</button>
                    <button type="button" class="btn btn-red btn-sm" data-dash-open-wf="${escapeHtml(
                      order.id
                    )}">Track</button>
                  </div>
                </div>
              `;
            })
            .join("")
        : `<div class="dash-empty-box">
            <strong>No custom orders yet</strong>
            <button type="button" class="btn btn-red btn-sm" id="dashCreateOrderBtn">+ New Custom Order</button>
          </div>`;

    const invRowsHtml =
      stockItems.length > 0
        ? stockItems
            .slice(0, 7)
            .map((item) => {
              const cond = computeStockStatus(
                item.qty,
                item.lowStockThreshold ?? 10
              );
              const cls =
                cond === "Out of Stock"
                  ? "status-out"
                  : cond === "Low Stock"
                  ? "status-low-warn"
                  : "status-available";
              const prodThumb = renderMiniJerseyThumbHtml({
                imageUrl: item.imageUrl,
                colorway: item.colorInfo,
                label: item.itemName,
              });
              return `<tr>
                <td>
                  <div class="dash-inv-prod-cell">
                    ${prodThumb}
                    <div>
                      <strong>${escapeHtml(item.itemName)}</strong><br/>
                      <small style="color:var(--text-muted);">${escapeHtml(
                        item.productSubcategory || "Finished Apparel"
                      )}${item.sizeInfo ? ` &bull; ${escapeHtml(item.sizeInfo)}` : ""}${
                        item.colorInfo ? ` &bull; ${escapeHtml(item.colorInfo)}` : ""
                      }</small>
                    </div>
                  </div>
                </td>
                <td>${formatPeso(item.unitPrice || 0, true)}</td>
                <td><strong>${item.qty} pcs</strong></td>
                <td><span class="status-pill ${cls}">${cond}</span></td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:16px;">No finished goods stocked yet. Click <strong>Restock Products</strong> to add inventory.</td></tr>`;

    container.innerHTML = `
      <!-- RELOCATED SALES SUMMARY KPI PANELS (FROM SALES HISTORY) -->
      <div class="kpi-strip dash-kpi-strip" aria-label="Sales and Order Summary">
        <div class="kpi-box kpi-box-with-icon">
          ${renderJerseyOrderIcon("red")}
          <div class="kpi-box-body">
            <span class="kpi-label">Transactions</span>
            <strong class="kpi-val">${allTimeSales.totalTransactions}</strong>
            <span class="kpi-meta">${ctx.state.orders.length} total order${ctx.state.orders.length === 1 ? "" : "s"}</span>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderStackedJerseysIcon("slate")}
          <div class="kpi-box-body">
            <span class="kpi-label">Units Sold</span>
            <strong class="kpi-val">${allTimeSales.totalUnitsSold} pcs</strong>
            <span class="kpi-meta">Verified jersey &amp; apparel qty</span>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderJerseyPesoIcon("green")}
          <div class="kpi-box-body">
            <span class="kpi-label">Verified Sales</span>
            <strong class="kpi-val kpi-green">${formatPeso(allTimeSales.totalRevenue, true)}</strong>
            <span class="kpi-meta">Total collected revenue</span>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon(totalPendingBal > 0 ? "amber" : "green")}
          <div class="kpi-box-body">
            <span class="kpi-label">Pending Balances</span>
            <strong class="kpi-val ${totalPendingBal > 0 ? "kpi-red" : "kpi-green"}">${formatPeso(
      totalPendingBal,
      true
    )}</strong>
            <span class="kpi-meta">Unpaid active order balance</span>
          </div>
        </div>
      </div>

      <!-- DASHBOARD MAIN ROW: REVENUE/GRAPH + RECENT ORDERS -->
      <div class="dash-diagram-top">
        <!-- LEFT PANEL: REVENUE / GRAPH -->
        <section class="module-card dash-panel">
          <div class="module-top">
            <div class="title-with-tip">
              ${renderSalesGraphIcon("red", "sm")}
              <h2>Revenue &amp; Sales Graph</h2>
              ${renderInfoTip("Verified sales revenue from recorded custom order payments and transactions.")}
            </div>
            <div class="toolbar-group">
              <button type="button" class="btn ${
                graphRange === "7D" ? "btn-red" : "btn-light"
              } btn-sm" data-dash-range="7D">7 Days</button>
              <button type="button" class="btn ${
                graphRange === "6M" ? "btn-red" : "btn-light"
              } btn-sm" data-dash-range="6M">6 Months</button>
              <button type="button" class="btn ${
                graphRange === "1Y" ? "btn-red" : "btn-light"
              } btn-sm" data-dash-range="1Y">Yearly</button>
            </div>
          </div>

          <div class="dash-rev-summary">
            <div>
              <span class="dash-mini-label">Total Verified Revenue</span>
              <strong class="dash-rev-total">${formatPeso(
                rev.totalRevenue,
                true
              )}</strong>
            </div>
            <div class="dash-rev-pills">
              <span>Cash: <strong>${formatPeso(rev.cashTotal)}</strong></span>
              <span>GCash: <strong>${formatPeso(rev.gcashTotal)}</strong></span>
              <span>Bank/Maya: <strong>${formatPeso(
                roundCurrency(rev.bankTotal + rev.mayaTotal)
              )}</strong></span>
            </div>
          </div>

          ${renderTrendLineChartSvg(chartData, {
            height: 195,
            emptyMessage: "No verified sales recorded in this period.",
          })}

          <div class="dash-panel-foot">
            <span class="dash-foot-stat">${rev.totalTransactions} verified txn(s) &bull; ${
      rev.totalUnitsSold
    } pcs</span>
            <button type="button" id="dashOpenReportsBtn" class="btn btn-light btn-sm">Sales Reports &rarr;</button>
          </div>
        </section>

        <!-- RIGHT PANEL: RECENT ORDERS -->
        <section class="module-card dash-panel">
          <div class="module-top">
            <div class="title-with-tip">
              ${renderJerseyOrderIcon("red", "sm")}
              <h2>Recent Orders (${activeOrders.length} Active)</h2>
              ${renderInfoTip("Quick overview of ongoing jersey orders, payment status (PAID / TO PAY), and workflow stage.")}
            </div>
            <button type="button" id="dashNewOrderTopBtn" class="btn btn-red btn-sm">+ New Order</button>
          </div>

          <div class="dash-order-list">
            ${customOrderListHtml}
          </div>

          <div class="dash-panel-foot">
            <span class="dash-foot-stat">${ctx.state.orders.length} total order(s)</span>
            <div style="display:flex;gap:6px;">
              <button type="button" id="dashOpenPaymentsBtn" class="btn btn-light btn-sm">Payment Proofs</button>
              <button type="button" id="dashOpenPosBtn" class="btn btn-light btn-sm">Open POS &rarr;</button>
            </div>
          </div>
        </section>
      </div>

      <!-- DASHBOARD BOTTOM ROW: INVENTORY / FINISHED GOODS MONITORING -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderStackedJerseysIcon("slate", "sm")}
            <h2>Inventory &amp; Finished Goods Monitoring</h2>
            ${renderInfoTip("Real-time finished apparel stock counts and completed custom sets awaiting pickup.")}
          </div>
          <div class="toolbar-group">
            <span class="status-pill status-available">In Stock: ${inStockCnt}</span>
            <span class="status-pill status-low-warn">Low: ${lowStockCnt}</span>
            <span class="status-pill status-out">Out: ${outStockCnt}</span>
            ${
              completedCustom.length > 0
                ? `<span class="module-tag tag-blue">${completedCustom.length} Ready Pickup</span>`
                : ""
            }
            <button type="button" id="dashManageInvBtn" class="btn btn-red btn-sm">Restock / Manage &rarr;</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Finished Product</th>
                <th>Unit Price</th>
                <th>Stock Qty</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${invRowsHtml}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  container?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;

    const rangeBtn = target.closest("[data-dash-range]") as HTMLElement | null;
    if (rangeBtn) {
      const nextRange = rangeBtn.getAttribute("data-dash-range");
      if (nextRange === "7D" || nextRange === "6M" || nextRange === "1Y") {
        graphRange = nextRange;
        render();
      }
      return;
    }

    const posBtn = target.closest("[data-dash-open-pos]") as HTMLElement | null;
    if (posBtn) {
      const id = posBtn.getAttribute("data-dash-open-pos") || undefined;
      ctx.navigateTo("pos-specs", id);
      return;
    }

    const wfBtn = target.closest("[data-dash-open-wf]") as HTMLElement | null;
    if (wfBtn) {
      const id = wfBtn.getAttribute("data-dash-open-wf") || undefined;
      ctx.navigateTo("workflow", id);
      return;
    }

    if (
      target.closest("#dashNewOrderTopBtn") ||
      target.closest("#dashCreateOrderBtn") ||
      target.closest("#dashOpenPosBtn")
    ) {
      ctx.navigateTo("pos-specs");
      return;
    }

    if (target.closest("#dashOpenReportsBtn")) {
      ctx.navigateTo("analytics");
      return;
    }

    if (target.closest("#dashOpenPaymentsBtn")) {
      ctx.navigateTo("payment-proofs");
      return;
    }

    if (target.closest("#dashManageInvBtn")) {
      ctx.navigateTo("inventory");
    }
  });

  return { render };
}
