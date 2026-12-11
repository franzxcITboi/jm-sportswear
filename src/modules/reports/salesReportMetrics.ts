// ============================================================================
// JM MAKER SPORTSWEAR — SALES REPORT METRICS & PRINT BUILDER
// Pure aggregation helpers separated from the Sales Reports UI controller so
// calculations are easy to inspect, study, and unit-test independently.
// ============================================================================

import type {
  InventoryItem,
  InventoryMovementEntry,
  SalesLogbookEntry,
} from "../../types/system.types";
import {
  computeSalesRevenueBreakdown,
  computeStockStatus,
  inferSalesCategory,
} from "../../utils/calculations";
import { escapeHtml } from "../../utils/dom";
import { formatPeso } from "../../utils/formatters";

export interface ProductSalesAgg {
  productName: string;
  categoryLabel: string;
  qtySold: number;
  revenue: number;
  transactions: number;
}

export interface MonthlySeriesPoint {
  monthKey: string;
  monthShort: string;
  monthFull: string;
  revenue: number;
  unitsSold: number;
  transactions: number;
}

const MONTH_NAMES = [
  { num: "01", short: "Jan", full: "January" },
  { num: "02", short: "Feb", full: "February" },
  { num: "03", short: "Mar", full: "March" },
  { num: "04", short: "Apr", full: "April" },
  { num: "05", short: "May", full: "May" },
  { num: "06", short: "Jun", full: "June" },
  { num: "07", short: "Jul", full: "July" },
  { num: "08", short: "Aug", full: "August" },
  { num: "09", short: "Sep", full: "September" },
  { num: "10", short: "Oct", full: "October" },
  { num: "11", short: "Nov", full: "November" },
  { num: "12", short: "Dec", full: "December" },
];

export function buildYearMonths(year: number): Array<{
  key: string;
  short: string;
  full: string;
}> {
  return MONTH_NAMES.map((m) => ({
    key: `${year}-${m.num}`,
    short: m.short,
    full: `${m.full} ${year}`,
  }));
}

export function normalizeProductName(particulars: string): string {
  const idx = particulars.indexOf("(");
  if (idx > 0 && particulars.includes(":")) {
    return particulars.slice(0, idx).trim();
  }
  return particulars.trim();
}

export function aggregateProductSales(
  entries: SalesLogbookEntry[]
): ProductSalesAgg[] {
  const map = new Map<string, ProductSalesAgg>();
  const seenOrderPerProduct = new Set<string>();

  entries
    .filter((e) => e.isVerified !== false)
    .forEach((e) => {
      const name = normalizeProductName(e.particulars || "Custom Sportswear");
      const cat = inferSalesCategory(e);
      const isStock = cat === "finished_goods";
      const cur = map.get(`${cat}:${name}`) || {
        productName: name,
        categoryLabel: isStock ? "Finished Goods" : "Custom Orders",
        qtySold: 0,
        revenue: 0,
        transactions: 0,
      };
      if (isStock) {
        cur.qtySold += Number(e.qty) || 0;
      } else {
        const orderKey = `${name}::${String(e.orderId || "").toUpperCase()}`;
        if (!e.orderId || !seenOrderPerProduct.has(orderKey)) {
          if (e.orderId) seenOrderPerProduct.add(orderKey);
          cur.qtySold += Number(e.qty) || 0;
        }
      }
      cur.revenue += Number(e.amountPaid) || 0;
      cur.transactions += 1;
      map.set(`${cat}:${name}`, cur);
    });
  return Array.from(map.values()).sort((a, b) => b.revenue - a.revenue);
}

export function buildMonthlySeries(
  entries: SalesLogbookEntry[],
  year: number
): MonthlySeriesPoint[] {
  return buildYearMonths(year).map((m) => {
    const monthEntries = entries.filter(
      (e) => e.isVerified !== false && (e.isoDate || "").slice(0, 7) === m.key
    );
    const rev = computeSalesRevenueBreakdown(monthEntries);
    return {
      monthKey: m.key,
      monthShort: m.short,
      monthFull: m.full,
      revenue: rev.totalRevenue,
      unitsSold: rev.totalUnitsSold,
      transactions: rev.totalTransactions,
    };
  });
}

export function buildSalesCsvContent(entries: SalesLogbookEntry[]): string {
  const esc = (val: string | number | undefined): string => {
    let str = String(val ?? "");
    // Neutralize Excel/Sheets formula injection while preserving numbers and +63 phone strings
    if (/^[=@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const header = [
    "Log No",
    "OR Number",
    "Date",
    "Sales Category",
    "Order Ref",
    "Customer / Team",
    "Particulars",
    "Qty",
    "Unit Price (PHP)",
    "Payment Type",
    "Payment Method",
    "Reference Number",
    "Amount Paid (PHP)",
    "Balance Remaining (PHP)",
    "Remarks",
  ].join(",");

  const verified = entries.filter((e) => e.isVerified !== false);
  const rows = verified.map((e) => {
    const catLabel =
      inferSalesCategory(e) === "finished_goods"
        ? "Finished Goods"
        : "Custom Orders";
    return [
      e.logNo,
      e.orNumber,
      e.isoDate,
      catLabel,
      e.orderId,
      e.clientName,
      e.particulars,
      e.qty,
      e.unitPrice ?? 0,
      e.paymentType,
      e.paymentMethod || "Cash",
      e.referenceNumber || "",
      e.amountPaid,
      e.balanceRemaining,
      e.remarks,
    ]
      .map(esc)
      .join(",");
  });
  return [header, ...rows].join("\n");
}

export function buildInventoryCsvContent(
  items: InventoryItem[],
  movements: InventoryMovementEntry[]
): string {
  const esc = (val: string | number | undefined): string => {
    const str = String(val ?? "");
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const header = [
    "SKU / Code",
    "Product Name",
    "Category",
    "Sub-Category",
    "Size Info",
    "Color Info",
    "Quantity (pcs)",
    "Low Stock Threshold",
    "Unit Price (PHP)",
    "Stock Value (PHP)",
    "Status",
    "Details",
  ].join(",");

  const stockRows = items.map((item) => {
    const status =
      item.category === "Completed Custom"
        ? "Pending Release"
        : computeStockStatus(item.qty, item.lowStockThreshold ?? 10);
    return [
      item.id,
      item.itemName,
      item.category,
      item.productSubcategory || "Stock Jersey",
      item.sizeInfo || "Assorted",
      item.colorInfo || "Standard",
      item.qty,
      item.lowStockThreshold ?? 10,
      item.unitPrice,
      item.qty * (item.unitPrice || 0),
      status,
      item.description || "",
    ]
      .map(esc)
      .join(",");
  });

  const movHeader = [
    "",
    "STOCK MOVEMENT HISTORY",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ].join(",");
  const movCols = [
    "Movement Code",
    "Date",
    "Product",
    "Type",
    "Qty Change",
    "Previous Qty",
    "New Qty",
    "Reference",
    "Reason",
    "Recorded By",
  ].join(",");
  const movRows = movements.map((m) =>
    [
      m.movementCode,
      m.timestamp,
      m.itemName,
      m.movementType,
      m.qtyChange,
      m.previousQty,
      m.newQty,
      m.referenceCode || "",
      m.reason || "",
      m.actorName,
    ]
      .map(esc)
      .join(",")
  );

  return [header, ...stockRows, movHeader, movCols, ...movRows].join("\n");
}

export function buildPrintableSalesReportHtml(
  entries: SalesLogbookEntry[],
  periodLabel = "Verified Sales Report"
): string {
  const verified = entries.filter((e) => e.isVerified !== false);
  const revBreakdown = computeSalesRevenueBreakdown(verified);
  const productBreakdown = aggregateProductSales(verified);

  const prodRows = productBreakdown
    .map(
      (p) => `<tr>
        <td>${escapeHtml(p.productName)}</td>
        <td>${escapeHtml(p.categoryLabel)}</td>
        <td>${p.transactions}</td>
        <td>${p.qtySold} pcs</td>
        <td>${formatPeso(p.revenue, true)}</td>
      </tr>`
    )
    .join("");

  const logRows = verified
    .map(
      (e) => `<tr>
        <td>${escapeHtml(e.logNo)} (${escapeHtml(e.orNumber)})</td>
        <td>${escapeHtml(e.isoDate)}</td>
        <td>${
          inferSalesCategory(e) === "finished_goods"
            ? "Finished Goods"
            : "Custom Orders"
        }</td>
        <td>${escapeHtml(e.clientName)}</td>
        <td>${escapeHtml(e.particulars)}</td>
        <td>${e.qty} pcs</td>
        <td>${escapeHtml(e.paymentMethod || "Cash")}</td>
        <td>${formatPeso(e.amountPaid, true)}</td>
      </tr>`
    )
    .join("");

  return `
    <div class="print-box">
      <div class="print-header">
        <h2>JM MAKER SPORTSWEAR — SALES REVENUE &amp; LOGBOOK REPORT</h2>
        <p>${escapeHtml(periodLabel)} &bull; Generated: ${new Date().toLocaleString()}</p>
      </div>
      <p>
        <strong>Total Verified Sales Revenue:</strong> ${formatPeso(
          revBreakdown.totalRevenue,
          true
        )}
        (Custom Orders: ${formatPeso(
          revBreakdown.customOrdersRevenue,
          true
        )} / ${revBreakdown.customOrdersUnits} pcs | Finished Goods: ${formatPeso(
    revBreakdown.stockSalesRevenue,
    true
  )} / ${revBreakdown.stockSalesUnits} pcs)
      </p>
      <h3 style="margin-top:14px;">Itemized Verified Sales Logbook</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Log / OR No.</th>
            <th>Date</th>
            <th>Category</th>
            <th>Customer</th>
            <th>Particulars</th>
            <th>Qty</th>
            <th>Method</th>
            <th>Amount Paid</th>
          </tr>
        </thead>
        <tbody>${logRows}</tbody>
      </table>
      <h3 style="margin-top:14px;">Product Sales Breakdown</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Product</th>
            <th>Category</th>
            <th>Transactions</th>
            <th>Quantity Sold</th>
            <th>Total Revenue</th>
          </tr>
        </thead>
        <tbody>${prodRows}</tbody>
      </table>
    </div>
  `;
}
