// ============================================================================
// JM MAKER SPORTSWEAR — BUSINESS CALCULATIONS
// Pure, cent-safe domain calculation functions for inventory status, custom
// order totals (no XXL surcharge), order balances, staff salary balances,
// and verified sales revenue breakdowns.
// ============================================================================

import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  DEFAULT_STAFF_DAILY_RATE,
} from "../config/constants";
import type {
  CustomOrder,
  OrderPaymentStatus,
  SalesCategory,
  SalesLogbookEntry,
  SalesRevenueBreakdown,
  SizeBreakdown,
  StaffAttendanceRecord,
  StaffMember,
  StaffOvertimeRecord,
  StaffPayBasis,
  StaffSalaryRecord,
  StaffSalaryStatus,
  SystemState,
} from "../types/system.types";

/** Fixed owner-approved overtime compensation rate: ₱100 per approved hour. */
export const OVERTIME_HOURLY_RATE = 100;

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

export interface OrderFinancialSummary {
  totalAmount: number;
  verifiedPaid: number;
  remainingBalance: number;
  paymentStatus: OrderPaymentStatus;
  displayLabel: "PAID" | "PARTIALLY PAID" | "TO PAY";
  isFullyPaid: boolean;
  isPartiallyPaid: boolean;
}

/**
 * Single Source of Truth for an order's live financial status across
 * Custom Order POS, Order Fulfillment, Payment Proofs, Receipts & Reports.
 * Remaining Balance = MAX(0, Total Order Amount − Total Verified Payments).
 */
export function getOrderFinancialSummary(
  order: Pick<CustomOrder, "totalAmount" | "amountPaid">
): OrderFinancialSummary {
  const totalAmount = Math.max(0, roundCurrency(order.totalAmount));
  const verifiedPaid = Math.min(
    totalAmount,
    Math.max(0, roundCurrency(order.amountPaid))
  );
  const remainingBalance = computeRemainingBalance(totalAmount, verifiedPaid);
  const paymentStatus = computeOrderPaymentStatus(totalAmount, verifiedPaid);
  const isFullyPaid = paymentStatus === "Fully Paid";
  const isPartiallyPaid = paymentStatus === "Partially Paid";
  const displayLabel: "PAID" | "PARTIALLY PAID" | "TO PAY" = isFullyPaid
    ? "PAID"
    : isPartiallyPaid
    ? "PARTIALLY PAID"
    : "TO PAY";
  return {
    totalAmount,
    verifiedPaid,
    remainingBalance,
    paymentStatus,
    displayLabel,
    isFullyPaid,
    isPartiallyPaid,
  };
}

/**
 * Resolves the canonical sales category (`finished_goods` vs `custom_orders`)
 * for any verified sales ledger entry.
 */
export function inferSalesCategory(entry: SalesLogbookEntry): SalesCategory {
  if (
    entry.salesCategory === "finished_goods" ||
    entry.paymentType === "Walk-In Stock Sale" ||
    String(entry.orderId || "").toUpperCase() === "STOCK" ||
    Boolean(entry.productId)
  ) {
    return "finished_goods";
  }
  return "custom_orders";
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
 * Formats a staff salary status for human-friendly display:
 * Unpaid | Partially Paid | Fully Paid
 */
export function formatSalaryStatusDisplay(status: StaffSalaryStatus): string {
  return status === "Paid" ? "Fully Paid" : status;
}

/**
 * Computes exact overtime compensation:
 * Overtime Pay = Approved Overtime Hours × ₱100
 */
export function computeOvertimePay(approvedHours: number): number {
  const safeHours = Math.max(0, Number(approvedHours) || 0);
  return roundCurrency(safeHours * OVERTIME_HOURLY_RATE);
}

/**
 * Computes weekly payroll total:
 * Weekly Salary = Regular Salary Earned + Approved Overtime Pay + Other Approved Adjustments
 */
export function computeWeeklyPayrollTotal(
  regularSalary: number,
  approvedOvertimePay: number,
  adjustments = 0
): number {
  const reg = Math.max(0, roundCurrency(regularSalary));
  const ot = Math.max(0, roundCurrency(approvedOvertimePay));
  const adj = roundCurrency(adjustments);
  return roundCurrency(Math.max(0, reg + ot + adj));
}

function parseIsoDateLocal(iso: string): Date {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function formatDateLocalIso(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Resolves the Monday–Sunday payroll week containing `referenceDateIso`.
 * Cross-Month Accounting Rule: When a payroll week spans two months (e.g.,
 * Nov 30 – Dec 6), the entire payroll week is attributed to the month of
 * `periodEnd` (`YYYY-MM`) so weekly payrolls are NEVER double-counted.
 */
export function getPayrollWeekRange(referenceDateIso: string): {
  periodStart: string;
  periodEnd: string;
  periodLabel: string;
  attributionMonth: string;
  spansTwoMonths: boolean;
} {
  const ref = parseIsoDateLocal(referenceDateIso);
  const dow = ref.getDay(); // 0=Sun, 1=Mon, ...
  const diffToMon = dow === 0 ? -6 : 1 - dow;
  const mon = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + diffToMon);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
  const periodStart = formatDateLocalIso(mon);
  const periodEnd = formatDateLocalIso(sun);
  const attributionMonth = periodEnd.slice(0, 7);
  return {
    periodStart,
    periodEnd,
    periodLabel: `${periodStart} to ${periodEnd}`,
    attributionMonth,
    spansTwoMonths: periodStart.slice(0, 7) !== attributionMonth,
  };
}

/** Infers canonical attribution month (`YYYY-MM`) for any salary record. */
export function getSalaryRecordAttributionMonth(rec: StaffSalaryRecord): string {
  if (rec.attributionMonth && /^\d{4}-\d{2}$/.test(rec.attributionMonth)) {
    return rec.attributionMonth;
  }
  if (rec.periodEnd && /^\d{4}-\d{2}/.test(rec.periodEnd)) {
    return rec.periodEnd.slice(0, 7);
  }
  const labelMatch = String(rec.periodLabel || "").match(/(\d{4}-\d{2})/g);
  if (labelMatch && labelMatch.length > 0) {
    return labelMatch[labelMatch.length - 1];
  }
  if (rec.lastPaymentDate && /^\d{4}-\d{2}/.test(rec.lastPaymentDate)) {
    return rec.lastPaymentDate.slice(0, 7);
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function computeAttendanceLoggedHours(att: StaffAttendanceRecord): number {
  if (att.status === "Absent" || att.status === "On Leave") return 0;
  const mIn = String(att.timeIn || "").match(/^(\d{2}):(\d{2})/);
  const mOut = String(att.timeOut || "").match(/^(\d{2}):(\d{2})/);
  if (mIn && mOut) {
    const startMins = Number(mIn[1]) * 60 + Number(mIn[2]);
    const endMins = Number(mOut[1]) * 60 + Number(mOut[2]);
    if (endMins > startMins) {
      const rawHrs = (endMins - startMins) / 60;
      return roundCurrency(Math.max(0, rawHrs >= 6 ? rawHrs - 1 : rawHrs));
    }
  }
  if (att.status === "Half Day") return 4;
  return 8;
}

export interface WeeklyPayrollPreview {
  staffMemberId: string;
  periodStart: string;
  periodEnd: string;
  periodLabel: string;
  attributionMonth: string;
  spansTwoMonths: boolean;
  payBasis: StaffPayBasis;
  salaryRate: number;
  presentDays: number;
  lateDays: number;
  halfDays: number;
  absentDays: number;
  leaveDays: number;
  paidDayUnits: number;
  loggedHours: number;
  regularSalary: number;
  approvedOvertimeHours: number;
  approvedOvertimePay: number;
  pendingOvertimeHours: number;
  adjustments: number;
  totalWeeklySalary: number;
  includedOvertimeIds: string[];
}

/**
 * Resolves the authoritative rate for a staff member. Daily Rate staff default
 * to ₱650.00/day (`DEFAULT_STAFF_DAILY_RATE`) whenever no custom non-zero rate
 * was saved, ensuring Present attendance immediately reflects ₱650.00.
 */
export function resolveEffectiveStaffRate(
  staff: Pick<StaffMember, "salaryRate" | "payBasis" | "salaryPeriod">
): number {
  const basis: StaffPayBasis =
    staff.payBasis ||
    (staff.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");
  const raw = Math.max(0, roundCurrency(staff.salaryRate ?? 0));
  if (raw > 0) return raw;
  return basis === "Daily Rate" ? DEFAULT_STAFF_DAILY_RATE : 0;
}

/**
 * Computes the single-day attendance earnings for a staff member on a given date
 * (`Present` / `Late` = 100% daily rate ₱650, `Half Day` = 50% ₱325, `Absent` / `On Leave` = ₱0).
 */
export function computeDailyAttendanceEarnings(
  staff: Pick<StaffMember, "salaryRate" | "payBasis" | "salaryPeriod">,
  att?: Pick<StaffAttendanceRecord, "status" | "timeIn" | "timeOut"> | null
): number {
  if (!att || att.status === "Absent" || att.status === "On Leave") return 0;
  const basis: StaffPayBasis =
    staff.payBasis ||
    (staff.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");
  const rate = resolveEffectiveStaffRate(staff);
  if (basis === "Hourly Rate") {
    const hrs = computeAttendanceLoggedHours(att as StaffAttendanceRecord);
    return roundCurrency(hrs * rate);
  }
  if (basis === "Fixed Weekly") {
    const unit = att.status === "Half Day" ? 0.5 : 1;
    return roundCurrency((rate / 6) * unit);
  }
  const unit = att.status === "Half Day" ? 0.5 : 1;
  return roundCurrency(unit * rate);
}

/**
 * Pure weekly payroll calculation mirroring the authoritative PostgreSQL
 * `calculate_and_save_weekly_payroll()` RPC for live owner pre-payment review.
 */
export function computeWeeklyPayrollPreview(params: {
  staff: StaffMember;
  attendance: StaffAttendanceRecord[];
  overtimeRecords: StaffOvertimeRecord[];
  periodStart: string;
  periodEnd: string;
  adjustments?: number;
  allowPaidAbsence?: boolean;
  existingRecordId?: string;
}): WeeklyPayrollPreview {
  const payBasis: StaffPayBasis =
    params.staff.payBasis ||
    (params.staff.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");
  const salaryRate = resolveEffectiveStaffRate(params.staff);
  const allowPaidAbsence = Boolean(params.allowPaidAbsence);
  const adjustments = roundCurrency(params.adjustments ?? 0);

  const weekAttendance = (params.attendance || []).filter(
    (a) =>
      a.staffMemberId === params.staff.id &&
      a.attendanceDate >= params.periodStart &&
      a.attendanceDate <= params.periodEnd
  );

  let presentDays = 0;
  let lateDays = 0;
  let halfDays = 0;
  let absentDays = 0;
  let leaveDays = 0;
  let paidDayUnits = 0;
  let loggedHours = 0;

  for (const att of weekAttendance) {
    if (att.status === "Present") {
      presentDays += 1;
      paidDayUnits += 1;
      loggedHours += computeAttendanceLoggedHours(att);
    } else if (att.status === "Late") {
      lateDays += 1;
      paidDayUnits += 1;
      loggedHours += computeAttendanceLoggedHours(att);
    } else if (att.status === "Half Day") {
      halfDays += 1;
      paidDayUnits += 0.5;
      loggedHours += computeAttendanceLoggedHours(att);
    } else if (att.status === "Absent") {
      absentDays += 1;
      if (allowPaidAbsence) paidDayUnits += 1;
    } else if (att.status === "On Leave") {
      leaveDays += 1;
      if (allowPaidAbsence) paidDayUnits += 1;
    }
  }

  loggedHours = roundCurrency(loggedHours);
  paidDayUnits = roundCurrency(paidDayUnits);

  let regularSalary = 0;
  if (payBasis === "Fixed Weekly") {
    if (paidDayUnits <= 0 && absentDays > 0 && !allowPaidAbsence) {
      regularSalary = 0;
    } else if (absentDays > 0 && !allowPaidAbsence) {
      regularSalary = roundCurrency(
        Math.max(0, salaryRate * Math.max(0, (6 - absentDays) / 6))
      );
    } else {
      regularSalary = salaryRate;
    }
  } else if (payBasis === "Hourly Rate") {
    regularSalary = roundCurrency(Math.max(0, loggedHours * salaryRate));
  } else {
    regularSalary = roundCurrency(Math.max(0, paidDayUnits * salaryRate));
  }

  // Only owner-APPROVED overtime records in this week (never double-counted across weeks)
  const weekOtAll = (params.overtimeRecords || []).filter(
    (ot) =>
      ot.staffMemberId === params.staff.id &&
      ot.overtimeDate >= params.periodStart &&
      ot.overtimeDate <= params.periodEnd
  );

  const approvedOt = weekOtAll.filter(
    (ot) =>
      ot.approvalStatus === "Approved" &&
      (!ot.salaryRecordId ||
        (params.existingRecordId && ot.salaryRecordId === params.existingRecordId))
  );
  const pendingOt = weekOtAll.filter((ot) => ot.approvalStatus === "Pending");

  const approvedOvertimeHours = roundCurrency(
    approvedOt.reduce((sum, ot) => sum + Math.max(0, Number(ot.overtimeHours) || 0), 0)
  );
  const pendingOvertimeHours = roundCurrency(
    pendingOt.reduce((sum, ot) => sum + Math.max(0, Number(ot.overtimeHours) || 0), 0)
  );
  const approvedOvertimePay = computeOvertimePay(approvedOvertimeHours);
  const totalWeeklySalary = computeWeeklyPayrollTotal(
    regularSalary,
    approvedOvertimePay,
    adjustments
  );

  const attributionMonth = params.periodEnd.slice(0, 7);
  return {
    staffMemberId: params.staff.id,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    periodLabel: `${params.periodStart} to ${params.periodEnd}`,
    attributionMonth,
    spansTwoMonths: params.periodStart.slice(0, 7) !== attributionMonth,
    payBasis,
    salaryRate,
    presentDays,
    lateDays,
    halfDays,
    absentDays,
    leaveDays,
    paidDayUnits,
    loggedHours,
    regularSalary,
    approvedOvertimeHours,
    approvedOvertimePay,
    pendingOvertimeHours,
    adjustments,
    totalWeeklySalary,
    includedOvertimeIds: approvedOt.map((o) => o.id),
  };
}

export interface StaffMonthlySummaryRow {
  staffMemberId: string;
  staffName: string;
  positionTitle: string;
  monthKey: string; // YYYY-MM
  recordsCount: number;
  regularSalary: number;
  overtimeHours: number;
  overtimePay: number;
  adjustments: number;
  totalEarned: number;
  totalPaid: number;
  remainingUnpaid: number;
  status: StaffSalaryStatus;
}

export interface OverallMonthlyPayrollSummary {
  monthKey: string;
  staffCount: number;
  recordsCount: number;
  totalRegularSalary: number;
  totalOvertimeHours: number;
  totalOvertimePay: number;
  totalAdjustments: number;
  totalSalaryEarned: number;
  totalSalaryPaid: number;
  totalRemainingUnpaid: number;
  perStaff: StaffMonthlySummaryRow[];
}

function doesSalaryRecordCoverWeek(
  rec: StaffSalaryRecord,
  periodStart: string,
  periodEnd: string
): boolean {
  if (isOvertimeOnlySalaryRecord(rec)) return false;
  if (rec.periodStart && rec.periodEnd) {
    return rec.periodStart <= periodEnd && rec.periodEnd >= periodStart;
  }
  const dates = String(rec.periodLabel || "").match(/\d{4}-\d{2}-\d{2}/g);
  if (dates && dates.length > 0) {
    if (dates.length >= 2) {
      return dates[0] <= periodEnd && dates[dates.length - 1] >= periodStart;
    }
    return dates[0] >= periodStart && dates[0] <= periodEnd;
  }
  return false;
}

function isOvertimeOnlySalaryRecord(rec: StaffSalaryRecord): boolean {
  return (
    (rec.overtimePay || 0) > 0 &&
    (rec.regularSalary || 0) === 0 &&
    (rec.adjustments || 0) === 0
  );
}

/**
 * Consolidates monthly payroll for `monthKey` (`YYYY-MM`) using attendance records
 * as the live source of truth for unfinalized/uncovered weeks while preserving
 * finalized/paid historical payroll records and preventing any double-counting.
 */
export function computeMonthlyPayrollSummary(
  staffMembers: StaffMember[],
  salaryRecords: StaffSalaryRecord[],
  monthKey: string,
  overtimeRecords: StaffOvertimeRecord[] = [],
  attendanceRecords: StaffAttendanceRecord[] = []
): OverallMonthlyPayrollSummary {
  const staffMap = new Map(staffMembers.map((s) => [s.id, s]));
  const seenRecordIds = new Set<string>();
  const allKnownSalaryIds = new Set<string>();
  const accountedOvertimeIds = new Set<string>();
  const allSalaryByStaff = new Map<string, StaffSalaryRecord[]>();
  const monthRecords: StaffSalaryRecord[] = [];

  // Deduplicate attendance by (staffMemberId, attendanceDate) so duplicate rows never inflate pay
  const dedupedAttendance: StaffAttendanceRecord[] = [];
  const seenAttKeys = new Set<string>();
  for (const att of attendanceRecords || []) {
    if (!att?.staffMemberId || !att?.attendanceDate) continue;
    const key = `${att.staffMemberId}::${att.attendanceDate}`;
    if (seenAttKeys.has(key)) continue;
    seenAttKeys.add(key);
    dedupedAttendance.push(att);
  }

  for (const rec of salaryRecords || []) {
    if (rec.id) allKnownSalaryIds.add(rec.id);
    if (rec.dbId) allKnownSalaryIds.add(rec.dbId);
    if (seenRecordIds.has(rec.id)) continue;
    seenRecordIds.add(rec.id);

    const list = allSalaryByStaff.get(rec.staffMemberId) || [];
    list.push(rec);
    allSalaryByStaff.set(rec.staffMemberId, list);

    if (getSalaryRecordAttributionMonth(rec) !== monthKey) continue;
    monthRecords.push(rec);
  }

  const byStaff = new Map<string, StaffMonthlySummaryRow>();

  for (const rec of monthRecords) {
    const stf = staffMap.get(rec.staffMemberId);
    const existing = byStaff.get(rec.staffMemberId) || {
      staffMemberId: rec.staffMemberId,
      staffName: stf?.fullName || rec.staffMemberId,
      positionTitle: stf?.positionTitle || "",
      monthKey,
      recordsCount: 0,
      regularSalary: 0,
      overtimeHours: 0,
      overtimePay: 0,
      adjustments: 0,
      totalEarned: 0,
      totalPaid: 0,
      remainingUnpaid: 0,
      status: "Unpaid" as StaffSalaryStatus,
    };

    let otHours = Math.max(0, roundCurrency(rec.overtimeHours ?? 0));
    let otPay =
      rec.overtimePay !== undefined
        ? Math.max(0, roundCurrency(rec.overtimePay))
        : computeOvertimePay(otHours);
    const adj = roundCurrency(rec.adjustments ?? 0);
    let reg =
      rec.regularSalary !== undefined
        ? Math.max(0, roundCurrency(rec.regularSalary))
        : Math.max(0, roundCurrency(rec.totalEarned - otPay - adj));
    let earned = Math.max(0, roundCurrency(rec.totalEarned));
    const paid = Math.max(0, roundCurrency(rec.amountPaid));

    // Live attendance source-of-truth recalculation for unfinalized weekly records
    if (
      stf &&
      !rec.isFinalized &&
      rec.status !== "Paid" &&
      !isOvertimeOnlySalaryRecord(rec) &&
      rec.periodStart &&
      rec.periodEnd &&
      dedupedAttendance.length > 0
    ) {
      const livePreview = computeWeeklyPayrollPreview({
        staff: stf,
        attendance: dedupedAttendance,
        overtimeRecords,
        periodStart: rec.periodStart,
        periodEnd: rec.periodEnd,
        adjustments: adj,
        allowPaidAbsence: rec.allowPaidAbsence,
        existingRecordId: rec.id,
      });
      if (livePreview.totalWeeklySalary >= paid) {
        reg = livePreview.regularSalary;
        otHours = livePreview.approvedOvertimeHours;
        otPay = livePreview.approvedOvertimePay;
        earned = livePreview.totalWeeklySalary;
        livePreview.includedOvertimeIds.forEach((id) => accountedOvertimeIds.add(id));
      }
    }

    existing.recordsCount += 1;
    existing.regularSalary = roundCurrency(existing.regularSalary + reg);
    existing.overtimeHours = roundCurrency(existing.overtimeHours + otHours);
    existing.overtimePay = roundCurrency(existing.overtimePay + otPay);
    existing.adjustments = roundCurrency(existing.adjustments + adj);
    existing.totalEarned = roundCurrency(existing.totalEarned + earned);
    existing.totalPaid = roundCurrency(existing.totalPaid + paid);
    existing.remainingUnpaid = computeRemainingSalary(
      existing.totalEarned,
      existing.totalPaid
    );
    existing.status = computeSalaryStatus(existing.totalEarned, existing.totalPaid);

    byStaff.set(rec.staffMemberId, existing);
  }

  // Step 2: Reflect attendance earnings immediately for weeks not yet saved in staff_salary_records
  let derivedWeekRecordsCount = 0;
  const candidateWeeksByStaff = new Map<
    string,
    Map<string, { periodStart: string; periodEnd: string }>
  >();
  for (const att of dedupedAttendance) {
    if (att.status === "Absent" || att.status === "On Leave") continue;
    const wk = getPayrollWeekRange(att.attendanceDate);
    if (wk.attributionMonth !== monthKey) continue;
    let staffWeeks = candidateWeeksByStaff.get(att.staffMemberId);
    if (!staffWeeks) {
      staffWeeks = new Map();
      candidateWeeksByStaff.set(att.staffMemberId, staffWeeks);
    }
    staffWeeks.set(`${wk.periodStart}..${wk.periodEnd}`, {
      periodStart: wk.periodStart,
      periodEnd: wk.periodEnd,
    });
  }

  for (const [staffId, weeksMap] of candidateWeeksByStaff.entries()) {
    const stf = staffMap.get(staffId);
    if (!stf) continue;
    const staffRecs = allSalaryByStaff.get(staffId) || [];

    for (const wk of weeksMap.values()) {
      const alreadyCovered = staffRecs.some((r) =>
        doesSalaryRecordCoverWeek(r, wk.periodStart, wk.periodEnd)
      );
      if (alreadyCovered) continue;

      const preview = computeWeeklyPayrollPreview({
        staff: stf,
        attendance: dedupedAttendance,
        overtimeRecords,
        periodStart: wk.periodStart,
        periodEnd: wk.periodEnd,
      });
      if (preview.totalWeeklySalary <= 0) continue;

      preview.includedOvertimeIds.forEach((id) => accountedOvertimeIds.add(id));
      derivedWeekRecordsCount += 1;

      const existing = byStaff.get(staffId) || {
        staffMemberId: staffId,
        staffName: stf.fullName || staffId,
        positionTitle: stf.positionTitle || "",
        monthKey,
        recordsCount: 0,
        regularSalary: 0,
        overtimeHours: 0,
        overtimePay: 0,
        adjustments: 0,
        totalEarned: 0,
        totalPaid: 0,
        remainingUnpaid: 0,
        status: "Unpaid" as StaffSalaryStatus,
      };

      existing.recordsCount += 1;
      existing.regularSalary = roundCurrency(
        existing.regularSalary + preview.regularSalary
      );
      existing.overtimeHours = roundCurrency(
        existing.overtimeHours + preview.approvedOvertimeHours
      );
      existing.overtimePay = roundCurrency(
        existing.overtimePay + preview.approvedOvertimePay
      );
      existing.totalEarned = roundCurrency(
        existing.totalEarned + preview.totalWeeklySalary
      );
      existing.remainingUnpaid = computeRemainingSalary(
        existing.totalEarned,
        existing.totalPaid
      );
      existing.status = computeSalaryStatus(
        existing.totalEarned,
        existing.totalPaid
      );

      byStaff.set(staffId, existing);
    }
  }

  // Step 3: Reflect approved overtime records not already counted in a payroll or attendance week
  const seenOtIds = new Set<string>();
  for (const ot of overtimeRecords || []) {
    if (!ot || seenOtIds.has(ot.id) || accountedOvertimeIds.has(ot.id)) continue;
    seenOtIds.add(ot.id);
    if (ot.approvalStatus !== "Approved") continue;
    if (ot.salaryRecordId && allKnownSalaryIds.has(ot.salaryRecordId)) continue;
    if (!String(ot.overtimeDate || "").startsWith(monthKey)) continue;

    const stf = staffMap.get(ot.staffMemberId);
    const existing = byStaff.get(ot.staffMemberId) || {
      staffMemberId: ot.staffMemberId,
      staffName: stf?.fullName || ot.staffMemberId,
      positionTitle: stf?.positionTitle || "",
      monthKey,
      recordsCount: 0,
      regularSalary: 0,
      overtimeHours: 0,
      overtimePay: 0,
      adjustments: 0,
      totalEarned: 0,
      totalPaid: 0,
      remainingUnpaid: 0,
      status: "Unpaid" as StaffSalaryStatus,
    };

    const otHours = Math.max(0, roundCurrency(ot.overtimeHours ?? 0));
    const otPay =
      ot.overtimePay !== undefined
        ? Math.max(0, roundCurrency(ot.overtimePay))
        : computeOvertimePay(otHours);

    existing.overtimeHours = roundCurrency(existing.overtimeHours + otHours);
    existing.overtimePay = roundCurrency(existing.overtimePay + otPay);
    existing.totalEarned = roundCurrency(existing.totalEarned + otPay);
    existing.remainingUnpaid = computeRemainingSalary(
      existing.totalEarned,
      existing.totalPaid
    );
    existing.status = computeSalaryStatus(existing.totalEarned, existing.totalPaid);

    byStaff.set(ot.staffMemberId, existing);
  }

  const perStaff = Array.from(byStaff.values()).sort((a, b) =>
    a.staffName.localeCompare(b.staffName)
  );

  const totalRegularSalary = roundCurrency(
    perStaff.reduce((s, r) => s + r.regularSalary, 0)
  );
  const totalOvertimeHours = roundCurrency(
    perStaff.reduce((s, r) => s + r.overtimeHours, 0)
  );
  const totalOvertimePay = roundCurrency(
    perStaff.reduce((s, r) => s + r.overtimePay, 0)
  );
  const totalAdjustments = roundCurrency(
    perStaff.reduce((s, r) => s + r.adjustments, 0)
  );
  const totalSalaryEarned = roundCurrency(
    perStaff.reduce((s, r) => s + r.totalEarned, 0)
  );
  const totalSalaryPaid = roundCurrency(
    perStaff.reduce((s, r) => s + r.totalPaid, 0)
  );
  const totalRemainingUnpaid = computeRemainingSalary(
    totalSalaryEarned,
    totalSalaryPaid
  );

  return {
    monthKey,
    staffCount: perStaff.length,
    recordsCount: monthRecords.length + derivedWeekRecordsCount,
    totalRegularSalary,
    totalOvertimeHours,
    totalOvertimePay,
    totalAdjustments,
    totalSalaryEarned,
    totalSalaryPaid,
    totalRemainingUnpaid,
    perStaff,
  };
}

/**
 * Builds a complete 12-month chronological staff salary expense series (Jan–Dec)
 * for `yearFilter` directly from `computeMonthlyPayrollSummary` so the chart
 * matches live attendance-driven payroll totals with zero double-counting.
 */
export function buildMonthlyPayrollExpenseSeries(
  salaryRecords: StaffSalaryRecord[],
  yearFilter?: number,
  overtimeRecords: StaffOvertimeRecord[] = [],
  staffMembers: StaffMember[] = [],
  attendanceRecords: StaffAttendanceRecord[] = []
): Array<{ label: string; value: number; sublabel: string }> {
  const targetYear = yearFilter || new Date().getFullYear();
  const monthNames = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];

  return monthNames.map((mName, idx) => {
    const mm = String(idx + 1).padStart(2, "0");
    const mk = `${targetYear}-${mm}`;
    const summary = computeMonthlyPayrollSummary(
      staffMembers,
      salaryRecords,
      mk,
      overtimeRecords,
      attendanceRecords
    );
    return {
      label: mName,
      value: summary.totalSalaryEarned,
      sublabel: `${mName} ${targetYear} • Paid: \u20B1${summary.totalSalaryPaid.toLocaleString(
        "en-PH",
        {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }
      )} • Unpaid: \u20B1${summary.totalRemainingUnpaid.toLocaleString("en-PH", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`,
    };
  });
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
  const totalQty = Object.values(sizes || {}).reduce(
    (sum, val) => sum + Math.max(0, Math.floor(Number(val) || 0)),
    0
  );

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
 * - Excludes any entry explicitly marked unverified (`isVerified === false`).
 * - Separates Finished Goods vs Custom Orders cleanly.
 * - Deduplicates custom order piece counts per order so multi-installment
 *   payments (Downpayment + Balance Settlement) never double-count units sold.
 */
export function computeSalesRevenueBreakdown(
  entries: SalesLogbookEntry[]
): SalesRevenueBreakdown {
  let totalRevenue = 0;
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

  // Deduplicate by logNo to prevent double counting transactions
  const seenLogNos = new Set<string>();
  // Track custom order IDs so installment payments for the same order count pieces ONCE
  const seenCustomOrderIds = new Set<string>();
  let verifiedCount = 0;

  entries.forEach((entry) => {
    if (entry.isVerified === false) return;
    if (entry.logNo && seenLogNos.has(entry.logNo)) return;
    if (entry.logNo) seenLogNos.add(entry.logNo);
    verifiedCount += 1;

    const amount = Math.max(0, roundCurrency(entry.amountPaid));
    const qty = Math.max(0, Number(entry.qty) || 0);
    totalRevenue = roundCurrency(totalRevenue + amount);

    const category = inferSalesCategory(entry);
    if (category === "finished_goods") {
      stockSalesRevenue = roundCurrency(stockSalesRevenue + amount);
      stockSalesTxns += 1;
      stockSalesUnits += qty;
    } else {
      customOrdersRevenue = roundCurrency(customOrdersRevenue + amount);
      customOrdersTxns += 1;
      const orderKey = String(entry.orderId || "").trim().toUpperCase();
      if (!orderKey || !seenCustomOrderIds.has(orderKey)) {
        if (orderKey) seenCustomOrderIds.add(orderKey);
        customOrdersUnits += qty;
      }
    }

    const method = entry.paymentMethod || "Cash";
    if (method === "GCash") gcashTotal = roundCurrency(gcashTotal + amount);
    else if (method === "Maya") mayaTotal = roundCurrency(mayaTotal + amount);
    else if (method === "Bank Transfer")
      bankTotal = roundCurrency(bankTotal + amount);
    else cashTotal = roundCurrency(cashTotal + amount);
  });

  const totalUnitsSold = customOrdersUnits + stockSalesUnits;

  return {
    totalRevenue,
    totalUnitsSold,
    totalTransactions: verifiedCount,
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

/**
 * Filters verified, non-duplicate, non-cancelled sales logbook entries for
 * consistent chart and KPI aggregation across Dashboard, Sales History, and Sales Reports.
 */
export function filterVerifiedActiveSalesEntries(
  entries: SalesLogbookEntry[],
  orders: CustomOrder[] = []
): SalesLogbookEntry[] {
  const cancelledOrderIds = new Set(
    (orders || [])
      .filter((o) => o.stage === "Cancelled")
      .map((o) => String(o.id || "").replace(/^#/, "").trim().toUpperCase())
  );
  const seenLogNos = new Set<string>();
  return (entries || []).filter((e) => {
    if (e.isVerified === false) return false;
    if (roundCurrency(e.amountPaid) <= 0) return false;
    const orderRef = String(e.orderId || "")
      .replace(/^#/, "")
      .trim()
      .toUpperCase();
    if (orderRef && orderRef !== "STOCK" && cancelledOrderIds.has(orderRef)) {
      return false;
    }
    if (e.logNo && seenLogNos.has(e.logNo)) return false;
    if (e.logNo) seenLogNos.add(e.logNo);
    return true;
  });
}

/** Returns exact cent-safe sum of all verified sales transactions in system state. */
export function computeMonthlyRevenue(state: SystemState): number {
  return computeSalesRevenueBreakdown(
    filterVerifiedActiveSalesEntries(state.salesLogbook || [], state.orders || [])
  ).totalRevenue;
}
