// ============================================================================
// JM MAKER SPORTSWEAR — BUSINESS CALCULATIONS
// Pure, cent-safe domain calculation functions for inventory status, custom
// order totals (no XXL surcharge), order balances, staff salary balances,
// and verified sales revenue breakdowns.
// ============================================================================

import { DEFAULT_LOW_STOCK_THRESHOLD } from "../config/constants";
import type {
  OrderPaymentStatus,
  SalesLogbookEntry,
  SalesRevenueBreakdown,
  SizeBreakdown,
  StaffSalaryStatus,
  SystemState,
} from "../types/system.types";

/**
 * Rounds Philippine Peso financial amounts to exact 2 decimal places using
 * integer centavo arithmetic to avoid IEEE-754 floating-point drift.
 */
export function roundCurrency(amount: number): number {
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Computes exact remaining balance:
 * Remaining Balance = Total Order Amount − Total Verified Payments
 */
export function computeRemainingBalance(
  totalAmount: number,
  amountPaid: number
): number {
  const total = Math.max(0, roundCurrency(totalAmount));
  const paid = Math.max(0, roundCurrency(amountPaid));
  return roundCurrency(Math.max(0, total - paid));
}

/**
 * Evaluates verified order payment status:
 * - Unpaid: amountPaid <= 0
 * - Partially Paid: 0 < amountPaid < totalAmount
 * - Fully Paid: totalAmount > 0 && amountPaid >= totalAmount
 */
export function computeOrderPaymentStatus(
  totalAmount: number,
  amountPaid: number
): OrderPaymentStatus {
  const safeTotal = Math.max(0, roundCurrency(totalAmount));
  const safePaid = Math.max(0, roundCurrency(amountPaid));
  if (safePaid <= 0) return "Unpaid";
  if (safeTotal > 0 && safePaid >= safeTotal) return "Fully Paid";
  return "Partially Paid";
}

/**
 * Computes exact remaining staff salary balance:
 * Remaining Salary = Total Salary Earned − Total Recorded Salary Payments
 */
export function computeRemainingSalary(
  totalEarned: number,
  totalPaid: number
): number {
  const earned = Math.max(0, roundCurrency(totalEarned));
  const paid = Math.max(0, roundCurrency(totalPaid));
  return roundCurrency(Math.max(0, earned - paid));
}

/**
 * Evaluates staff salary payment status:
 * - Paid: totalEarned > 0 && totalPaid >= totalEarned
 * - Partially Paid: totalPaid > 0 && totalPaid < totalEarned
 * - Unpaid: totalPaid <= 0
 */
export function computeSalaryStatus(
  totalEarned: number,
  totalPaid: number
): StaffSalaryStatus {
  const earned = Math.max(0, roundCurrency(totalEarned));
  const paid = Math.max(0, roundCurrency(totalPaid));
  if (paid <= 0) return "Unpaid";
  if (earned > 0 && paid >= earned) return "Paid";
  return "Partially Paid";
}

/**
 * Evaluates stock status for Finished Goods Inventory:
 * - Out of Stock: qty <= 0
 * - Low Stock: 0 < qty <= threshold (default 10)
 * - In Stock: qty > threshold
 */
export function computeStockStatus(
  qty: number,
  threshold = DEFAULT_LOW_STOCK_THRESHOLD
): "In Stock" | "Low Stock" | "Out of Stock" {
  const safeQty = Number(qty) || 0;
  if (safeQty <= 0) return "Out of Stock";
  if (safeQty <= threshold) return "Low Stock";
  return "In Stock";
}

/**
 * Computes total piece quantity, gross subtotal, clamped discount, and net
 * payable total for a custom order.
 * All sizes (XS through XXL) use the exact same package unit price (no +₱50 XXL surcharge).
 */
export function computeOrderTotals(
  sizes: SizeBreakdown,
  unitPrice: number,
  discountAmount = 0
): {
  totalQty: number;
  subtotal: number;
  discountAmount: number;
  totalAmount: number;
} {
  const totalQty =
    Math.max(0, Math.floor(Number(sizes.XS) || 0)) +
    Math.max(0, Math.floor(Number(sizes.S) || 0)) +
    Math.max(0, Math.floor(Number(sizes.M) || 0)) +
    Math.max(0, Math.floor(Number(sizes.L) || 0)) +
    Math.max(0, Math.floor(Number(sizes.XL) || 0)) +
    Math.max(0, Math.floor(Number(sizes.XXL) || 0));

  const safeUnitPrice = Math.max(0, roundCurrency(unitPrice));
  const subtotal = roundCurrency(totalQty * safeUnitPrice);
  const safeDiscount = roundCurrency(
    Math.min(subtotal, Math.max(0, Number(discountAmount) || 0))
  );
  const totalAmount = roundCurrency(Math.max(0, subtotal - safeDiscount));
  return { totalQty, subtotal, discountAmount: safeDiscount, totalAmount };
}

/**
 * Aggregates verified Sales Logbook entries into transparent source and
 * payment method totals using cent-safe currency arithmetic.
 */
export function computeSalesRevenueBreakdown(
  entries: SalesLogbookEntry[]
): SalesRevenueBreakdown {
  let totalRevenue = 0;
  let totalUnitsSold = 0;
  let customOrdersRevenue = 0;
  let customOrdersTxns = 0;
  let customOrdersUnits = 0;
  let stockSalesRevenue = 0;
  let stockSalesTxns = 0;
  let stockSalesUnits = 0;
  let cashTotal = 0;
  let gcashTotal = 0;
  let mayaTotal = 0;
  let bankTotal = 0;

  // Deduplicate by logNo to prevent double counting
  const seenLogNos = new Set<string>();

  entries.forEach((entry) => {
    if (entry.logNo && seenLogNos.has(entry.logNo)) return;
    if (entry.logNo) seenLogNos.add(entry.logNo);

    const amount = Math.max(0, roundCurrency(entry.amountPaid));
    const qty = Math.max(0, Number(entry.qty) || 0);
    totalRevenue = roundCurrency(totalRevenue + amount);
    totalUnitsSold += qty;

    if (
      entry.paymentType === "Walk-In Stock Sale" ||
      entry.orderId === "STOCK"
    ) {
      stockSalesRevenue = roundCurrency(stockSalesRevenue + amount);
      stockSalesTxns += 1;
      stockSalesUnits += qty;
    } else {
      customOrdersRevenue = roundCurrency(customOrdersRevenue + amount);
      customOrdersTxns += 1;
      customOrdersUnits += qty;
    }

    const method = entry.paymentMethod || "Cash";
    if (method === "GCash") gcashTotal = roundCurrency(gcashTotal + amount);
    else if (method === "Maya") mayaTotal = roundCurrency(mayaTotal + amount);
    else if (method === "Bank Transfer")
      bankTotal = roundCurrency(bankTotal + amount);
    else cashTotal = roundCurrency(cashTotal + amount);
  });

  return {
    totalRevenue,
    totalUnitsSold,
    totalTransactions: seenLogNos.size || entries.length,
    customOrdersRevenue,
    customOrdersTxns,
    customOrdersUnits,
    stockSalesRevenue,
    stockSalesTxns,
    stockSalesUnits,
    cashTotal,
    gcashTotal,
    mayaTotal,
    bankTotal,
  };
}

/** Returns exact cent-safe sum of all verified sales transactions in system state. */
export function computeMonthlyRevenue(state: SystemState): number {
  return computeSalesRevenueBreakdown(state.salesLogbook || []).totalRevenue;
}
