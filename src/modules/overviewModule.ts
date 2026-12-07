// ============================================================================
// JM MAKER SPORTSWEAR — SIMPLIFIED DASHBOARD OVERVIEW MODULE
// Follows the adviser system diagram strictly:
//   Top Row (2 balanced panels): [ REVENUE / GRAPH ] | [ CUSTOM ORDER ]
//   Bottom Row (full width):     [ INVENTORY / FINISHED GOODS MONITORING ]
// Removed the 4 upper KPI cards, description clutter, and active-order box.
// ============================================================================

import type { SalesLogbookEntry } from "../types/system.types";
import {
  computeSalesRevenueBreakdown,
  computeStockStatus,
  getOrderFinancialSummary,
  roundCurrency,
} from "../utils/calculations";
import { renderTrendLineChartSvg } from "../utils/charts";
import { escapeHtml } from "../utils/dom";
import { formatPeso, formatSizeSummary, formatStageEcommerce } from "../utils/formatters";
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

  function getYearlyVerifiedEntries(year: number): SalesLogbookEntry[] {
    const cancelledOrderIds = new Set(
      (ctx.state.orders || [])
        .filter((o) => o.stage === "Cancelled")
        .map((o) => String(o.id || "").replace(/^#/, "").trim().toUpperCase())
    );
    const seenLogNos = new Set<string>();
    return (ctx.state.salesLogbook || []).filter((e) => {
      if (e.isVerified === false) return false;
      if (roundCurrency(e.amountPaid) <= 0) return false;
      const orderRef = String(e.orderId || "")
        .replace(/^#/, "")
        .trim()
        .toUpperCase();
      if (orderRef && orderRef !== "STOCK" && cancelledOrderIds.has(orderRef)) {
        return false;
      }
      const match = String(e.isoDate || "").match(/^(\d{4})-(0[1-9]|1[0-2])/);
      if (!match || Number(match[1]) !== year) return false;
      if (e.logNo && seenLogNos.has(e.logNo)) return false;
      if (e.logNo) seenLogNos.add(e.logNo);
      return true;
    });
  }

  function buildRevenueSeries(
    yearlyEntries?: SalesLogbookEntry[]
  ): Array<{ label: string; value: number }> {
    const entries = (ctx.state.salesLogbook || []).filter(
      (e) => e.isVerified !== false
    );
    const today = new Date();

    if (graphRange === "7D") {
      const days: Array<{ label: string; iso: string; value: number }> = [];
      for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(today);
        d.setDate(today.getDate() - i);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const iso = `${yyyy}-${mm}-${dd}`;
        days.push({
          label: `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`,
          iso,
          value: 0,
        });
      }
      entries.forEach((e) => {
        const slot = days.find((d) => d.iso === e.isoDate);
        if (slot) slot.value += Number(e.amountPaid) || 0;
      });
      return days.map((d) => ({ label: d.label, value: d.value }));
    }

    if (graphRange === "1Y") {
      const months: Array<{ label: string; value: number }> = MONTH_SHORT.map(
        (label) => ({ label, value: 0 })
      );
      (yearlyEntries || []).forEach((e) => {
        const match = String(e.isoDate || "").match(/^(\d{4})-(0[1-9]|1[0-2])/);
        if (!match) return;
        const monthIdx = Number(match[2]) - 1;
        if (monthIdx >= 0 && monthIdx < 12) {
          months[monthIdx].value = roundCurrency(
            months[monthIdx].value + Math.max(0, roundCurrency(e.amountPaid))
          );
        }
      });
      return months;
    }

    // Last 6 months
    const months: Array<{ label: string; key: string; value: number }> = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      months.push({ label: MONTH_SHORT[d.getMonth()], key, value: 0 });
    }
    entries.forEach((e) => {
      const mKey = (e.isoDate || "").slice(0, 7);
      const slot = months.find((m) => m.key === mKey);
      if (slot) slot.value += Number(e.amountPaid) || 0;
    });
    return months.map((m) => ({ label: m.label, value: m.value }));
  }

  function render(): void {
    if (!container) return;

    const today = new Date();
    const yearlyEntries =
      graphRange === "1Y"
        ? getYearlyVerifiedEntries(today.getFullYear())
        : undefined;
    const rev = computeSalesRevenueBreakdown(
      graphRange === "1Y" ? yearlyEntries || [] : ctx.state.salesLogbook || []
    );
    const chartData = buildRevenueSeries(yearlyEntries);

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
              return `
                <div class="dash-order-row" data-dash-order-id="${escapeHtml(order.id)}">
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
              return `<tr>
                <td><strong>${escapeHtml(item.itemName)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(
                item.productSubcategory || "Finished Apparel"
              )}${item.sizeInfo ? ` &bull; ${escapeHtml(item.sizeInfo)}` : ""}</small></td>
                <td>${formatPeso(item.unitPrice || 0, true)}</td>
                <td><strong>${item.qty} pcs</strong></td>
                <td><span class="status-pill ${cls}">${cond}</span></td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:16px;">No finished goods stocked yet. Click <strong>Restock Products</strong> to add inventory.</td></tr>`;

    container.innerHTML = `
      <!-- ADVISER DIAGRAM TOP ROW: REVENUE/GRAPH + CUSTOM ORDER -->
      <div class="dash-diagram-top">
        <!-- LEFT PANEL: REVENUE / GRAPH -->
        <section class="module-card dash-panel">
          <div class="module-top">
            <div class="title-with-tip">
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

        <!-- RIGHT PANEL: CUSTOM ORDER -->
        <section class="module-card dash-panel">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>Custom Orders (${activeOrders.length} Active)</h2>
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

      <!-- ADVISER DIAGRAM BOTTOM ROW: INVENTORY / FINISHED GOODS MONITORING -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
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
