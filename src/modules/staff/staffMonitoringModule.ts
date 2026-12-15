// ============================================================================
// JM MAKER SPORTSWEAR — TWO-PANEL STAFF MONITORING, OVERTIME & PAYROLL MODULE
// Clean two-panel architecture (Parts 2, 3, 5, 8):
//   Panel 1: Staff Management & Attendance
//     - Staff overview, inline profile (Age, Complete PH Address, +63 Contact,
//       Date Registered, Pay Basis & Rate, Active/Inactive), + Add Staff modal
//     - Daily attendance marking & collapsible attendance history
//     - Overtime recording & owner approval (₱100/hour, duplicate-date guard,
//       change history, excluded until approved)
//   Panel 2: Payroll & Salary Monitoring
//     - Month & Year selector + Overall Monthly Salary of All Staff + real chart
//     - Weekly Payroll calculator (Attendance + Approved OT + Adjustments)
//     - Monthly Salary Summary per staff (end-date cross-month attribution rule)
//     - Salary Payment History with partial/full payouts & duplicate protection
// ============================================================================

import { DEFAULT_STAFF_DAILY_RATE } from "../../config/constants";
import { isSupabaseConfigured } from "../../lib/supabaseClient";
import { getOwnerSession } from "../../services/authService";
import { provisionStaffAccountViaEdge } from "../../services/emailOtpService";
import { isUuid } from "../../services/supabaseMappers";
import {
  approveStaffOvertimeInSupabase,
  calculateAndSaveWeeklyPayrollInSupabase,
  flushSupabaseStateSync,
  hasCompletedSupabaseHydration,
  recordStaffSalaryPaymentCategoryInSupabase,
} from "../../services/supabaseRepository";
import { appendAuditLog } from "../../store/systemStore";
import type {
  PaymentMethod,
  PayrollChangeLogEntry,
  StaffAttendanceRecord,
  StaffAttendanceStatus,
  StaffMember,
  StaffOvertimeRecord,
  StaffOvertimeStatus,
  StaffPayBasis,
  StaffSalaryPayment,
  StaffSalaryRecord,
  StaffSalaryStatus,
} from "../../types/system.types";
import {
  computeDailyAttendanceEarnings,
  computeMonthlyPayrollSummary,
  computeOvertimePay,
  computeRemainingSalary,
  computeSalaryStatus,
  computeWeeklyPayrollPreview,
  formatSalaryStatusDisplay,
  getPayrollWeekRange,
  getSalaryRecordAttributionMonth,
  OVERTIME_HOURLY_RATE,
  resolveEffectiveStaffRate,
  roundCurrency,
} from "../../utils/calculations";
import { escapeHtml, restoreInputFocus } from "../../utils/dom";
import {
  formatLogbookDateNow,
  formatPeso,
  formatTimeNow,
  getTodayIsoDate,
} from "../../utils/formatters";
import { logError } from "../../utils/logger";
import {
  PH_MOBILE_ERROR_MESSAGE,
  sanitizePhMobileInput,
  validatePhMobileNumber,
} from "../../utils/phoneValidation";
import type { ModuleContext } from "../moduleTypes";
import { generateNextStaffCode } from "./staffMonitoringMetrics";
import {
  formatMonthKeyLabel,
  renderAddEditStaffModalHtml,
  renderChangeHistoryModalHtml,
  renderOvertimeModalHtml,
  renderSalaryPaymentModalHtml,
  renderStaffMonitoringPageHtml,
  renderWeeklyPayrollModalHtml,
  type StaffMainPanel,
} from "./staffMonitoringViews";

function generateNextOvertimeCode(records: StaffOvertimeRecord[]): string {
  const year = new Date().getFullYear();
  let maxSeq = 0;
  records.forEach((r) => {
    const m = r.id.match(/(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number.parseInt(m[1], 10) || 0);
  });
  return `OT-${year}-${String(maxSeq + 1).padStart(4, "0")}`;
}

function generateNextSalaryRecordId(records: StaffSalaryRecord[]): string {
  const year = new Date().getFullYear();
  let maxSeq = 0;
  records.forEach((r) => {
    const m = r.id.match(/(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number.parseInt(m[1], 10) || 0);
  });
  return `SAL-${year}-${String(maxSeq + 1).padStart(4, "0")}`;
}

function generateNextSalaryPaymentId(payments: StaffSalaryPayment[]): string {
  const year = new Date().getFullYear();
  let maxSeq = 0;
  payments.forEach((p) => {
    const m = p.id.match(/(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number.parseInt(m[1], 10) || 0);
  });
  return `SPAY-${year}-${String(maxSeq + 1).padStart(4, "0")}`;
}

function currentActorName(): string {
  return getOwnerSession()?.ownerName || "JM Maker Owner/Manager";
}

function isFutureIsoDate(isoDate: string): boolean {
  const cleaned = String(isoDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return false;
  return cleaned > getTodayIsoDate();
}

export function initStaffMonitoringModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("staffMonitoringPageContent");
  const todayIso = getTodayIsoDate();
  const initialWeek = getPayrollWeekRange(todayIso);

  // Two-panel navigation & selection state
  let activePanel: StaffMainPanel = "staff-attendance";
  let selectedDate = todayIso;
  let selectedMonthKey = todayIso.slice(0, 7);
  let selectedWeekRefDate = todayIso;
  let selectedStaffId = "";
  let showAttendanceHistory = false;

  // Filters
  let historyStatusFilter: "ALL" | StaffAttendanceStatus = "ALL";
  let historyStaffFilter = "ALL";
  let searchQuery = "";
  let otStatusFilter: "ALL" | StaffOvertimeStatus = "ALL";
  let otStaffFilter = "ALL";
  let salaryStatusFilter: "ALL" | StaffSalaryStatus = "ALL";
  let salaryStaffFilter = "ALL";
  let salaryHistoryStaffFilter = "ALL";

  // Modal 1: Add / Edit Staff Profile
  let staffModalOpen = false;
  let editingStaffId: string | null = null;
  let modalMobileError = "";
  let modalAgeError = "";

  // Modal 2: Record / Edit Overtime
  let otModalOpen = false;
  let editingOtId: string | null = null;
  let preselectedOtStaffId = "";

  // Modal 3: Weekly Payroll Calculator & Review
  let wpModalOpen = false;
  let editingPayrollRecordId: string | null = null;
  let wpStaffId = "";
  let wpWeekRefDate = todayIso;
  let wpAdjustments = 0;
  let wpAllowPaidAbsence = false;
  let wpNotes = "";

  // Modal 4: Record Salary Payment
  let paySalaryRecordId: string | null = null;
  let paySalaryCategory: "Daily Rate" | "Overtime" | null = null;
  let payAttendanceRecordId: string | null = null;
  let payOvertimeRecordId: string | null = null;

  // Modal 5: Change History Viewer
  let historyModalTitle = "";
  let historyModalEntries: PayrollChangeLogEntry[] | null = null;

  // Double-submit guards
  let isSubmittingStaff = false;
  let isSubmittingOt = false;
  let isSubmittingPayroll = false;
  let isSubmittingPayment = false;

  function ensureArrays(): void {
    if (!ctx.state.staffMembers) ctx.state.staffMembers = [];
    if (!ctx.state.staffAttendance) ctx.state.staffAttendance = [];
    if (!ctx.state.staffOvertimeRecords) ctx.state.staffOvertimeRecords = [];
    if (!ctx.state.staffSalaryRecords) ctx.state.staffSalaryRecords = [];
    if (!ctx.state.staffSalaryPayments) ctx.state.staffSalaryPayments = [];
  }

  function recalcSalaryRecordFromPayments(rec: StaffSalaryRecord): void {
    const payments = (ctx.state.staffSalaryPayments || []).filter(
      (p) => p.salaryRecordId === rec.id
    );
    const recordedPayments = roundCurrency(
      payments.reduce(
        (sum, p) => sum + Math.max(0, roundCurrency(p.amountPaid)),
        0
      )
    );
    const totalPaid = Math.max(
      recordedPayments,
      Math.max(0, roundCurrency(rec.amountPaid))
    );
    const dailyPaid = roundCurrency(
      payments
        .filter((payment) => payment.paymentCategory === "Daily Rate")
        .reduce((sum, payment) => sum + Math.max(0, payment.amountPaid), 0)
    );
    const overtimePaid = roundCurrency(
      payments
        .filter((payment) => payment.paymentCategory === "Overtime")
        .reduce((sum, payment) => sum + Math.max(0, payment.amountPaid), 0)
    );
    rec.dailyPaid = Math.max(
      dailyPaid,
      Math.max(0, roundCurrency(rec.dailyPaid || 0))
    );
    rec.overtimePaid = Math.max(
      overtimePaid,
      Math.max(0, roundCurrency(rec.overtimePaid || 0))
    );
    const earned = Math.max(0, roundCurrency(rec.totalEarned));
    rec.totalEarned = earned;
    rec.amountPaid = totalPaid;
    rec.remainingBalance = computeRemainingSalary(earned, totalPaid);
    rec.status = computeSalaryStatus(earned, totalPaid);
    if (rec.status === "Paid") rec.isFinalized = true;
    if (payments.length > 0) {
      const sorted = [...payments].sort((a, b) =>
        b.paymentDate.localeCompare(a.paymentDate)
      );
      rec.lastPaymentDate = sorted[0].paymentDate;
    }
  }

  function isOvertimeLockedByPaidPayroll(ot: StaffOvertimeRecord): boolean {
    const sourceId = ot.dbId || ot.id;
    if (
      ctx.state.staffSalaryPayments.some(
        (payment) =>
          payment.overtimeRecordId === sourceId ||
          payment.idempotencyKey === `spay_ot_${sourceId}`
      )
    ) {
      return true;
    }
    if (!ot.salaryRecordId) return false;
    const rec = (ctx.state.staffSalaryRecords || []).find(
      (r) => r.id === ot.salaryRecordId
    );
    return Boolean(
      rec &&
        (rec.overtimePay || 0) >= ot.overtimePay &&
        ((rec.overtimePaid || 0) >= (rec.overtimePay || 0) ||
          rec.isFinalized ||
          rec.status === "Paid")
    );
  }

  function getCoveringSalaryRecord(
    staffMemberId: string,
    dateIso: string
  ): StaffSalaryRecord | undefined {
    return ctx.state.staffSalaryRecords.find(
      (record) =>
        record.staffMemberId === staffMemberId &&
        (!record.periodStart || dateIso >= record.periodStart) &&
        (!record.periodEnd || dateIso <= record.periodEnd)
    );
  }

  function createOvertimePayoutRecord(
    overtime: StaffOvertimeRecord
  ): StaffSalaryRecord | undefined {
    const staff = ctx.state.staffMembers.find(
      (record) => record.id === overtime.staffMemberId
    );
    const amount = roundCurrency(overtime.overtimePay);
    if (!staff || amount <= 0) return undefined;

    const recordId = generateNextSalaryRecordId(ctx.state.staffSalaryRecords);
    const record: StaffSalaryRecord = {
      id: recordId,
      staffMemberId: staff.id,
      salaryRate: resolveEffectiveStaffRate(staff),
      salaryPeriod: "Daily",
      payBasis: staff.payBasis,
      periodStart: overtime.overtimeDate,
      periodEnd: overtime.overtimeDate,
      attributionMonth: overtime.overtimeDate.slice(0, 7),
      periodLabel: `Overtime payout • ${overtime.overtimeDate}`,
      unitsWorked: overtime.overtimeHours,
      presentDays: 0,
      absentDays: 0,
      regularSalary: 0,
      overtimeHours: overtime.overtimeHours,
      overtimePay: amount,
      adjustments: 0,
      allowPaidAbsence: false,
      isFinalized: false,
      editHistory: [
        {
          timestamp: formatLogbookDateNow(),
          field: "created",
          previousValue: "—",
          updatedValue: formatPeso(amount, true),
          note: `Standalone payout for approved overtime ${overtime.id}`,
          editedBy: currentActorName(),
        },
      ],
      totalEarned: amount,
      amountPaid: 0,
      dailyPaid: 0,
      overtimePaid: 0,
      remainingBalance: amount,
      status: "Unpaid",
      notes: `Standalone payout for approved overtime ${overtime.id}`,
      updatedAt: formatLogbookDateNow(),
    };
    overtime.salaryRecordId = recordId;
    ctx.state.staffSalaryRecords.unshift(record);
    return record;
  }

  function hasAttendancePayment(attendance: StaffAttendanceRecord): boolean {
    const sourceId = attendance.dbId || attendance.id;
    return ctx.state.staffSalaryPayments.some(
      (payment) =>
        payment.attendanceRecordId === sourceId ||
        payment.idempotencyKey === `spay_att_${sourceId}`
    );
  }

  function hasOvertimePayment(overtime: StaffOvertimeRecord): boolean {
    const sourceId = overtime.dbId || overtime.id;
    return ctx.state.staffSalaryPayments.some(
      (payment) =>
        payment.overtimeRecordId === sourceId ||
        payment.idempotencyKey === `spay_ot_${sourceId}`
    );
  }

  /**
   * Immediately synchronizes an approved/edited/discarded overtime record into any
   * covering unfinalized weekly payroll record so Monthly Salary Earned, Remaining
   * Unpaid, and Weekly Payroll totals update immediately with zero double-counting.
   */
  function syncOvertimeToCoveringPayroll(ot: StaffOvertimeRecord): void {
    ensureArrays();
    const coveringRec = ctx.state.staffSalaryRecords.find((r) => {
      if (r.staffMemberId !== ot.staffMemberId) return false;
      if (r.isFinalized || r.status === "Paid") return false;
      if (ot.salaryRecordId && r.id === ot.salaryRecordId) return true;
      return Boolean(
        r.periodStart &&
          r.periodEnd &&
          ot.overtimeDate >= r.periodStart &&
          ot.overtimeDate <= r.periodEnd
      );
    });

    if (ot.approvalStatus !== "Approved") {
      ot.salaryRecordId = undefined;
    } else if (coveringRec) {
      ot.salaryRecordId = coveringRec.id;
    }

    if (!coveringRec) return;

    const matchingApprovedOts = ctx.state.staffOvertimeRecords.filter((o) => {
      if (o.staffMemberId !== coveringRec.staffMemberId) return false;
      if (o.approvalStatus !== "Approved") return false;
      if (o.salaryRecordId === coveringRec.id) return true;
      return Boolean(
        !o.salaryRecordId &&
          coveringRec.periodStart &&
          coveringRec.periodEnd &&
          o.overtimeDate >= coveringRec.periodStart &&
          o.overtimeDate <= coveringRec.periodEnd
      );
    });

    matchingApprovedOts.forEach((o) => {
      o.salaryRecordId = coveringRec.id;
    });

    const newOtHours = roundCurrency(
      matchingApprovedOts.reduce(
        (sum, o) => sum + Math.max(0, Number(o.overtimeHours) || 0),
        0
      )
    );
    const newOtPay = computeOvertimePay(newOtHours);
    const prevOtPay = coveringRec.overtimePay ?? 0;
    const adj = coveringRec.adjustments ?? 0;
    const reg =
      coveringRec.regularSalary !== undefined
        ? Math.max(0, roundCurrency(coveringRec.regularSalary))
        : Math.max(0, roundCurrency(coveringRec.totalEarned - prevOtPay - adj));

    coveringRec.regularSalary = reg;
    coveringRec.overtimeHours = newOtHours;
    coveringRec.overtimePay = newOtPay;
    coveringRec.totalEarned = Math.max(0, roundCurrency(reg + newOtPay + adj));
    recalcSalaryRecordFromPayments(coveringRec);
  }

  function wouldDiscardViolatePaidAmount(ot: StaffOvertimeRecord): boolean {
    if (!ot.salaryRecordId) return false;
    const rec = ctx.state.staffSalaryRecords.find(
      (r) => r.id === ot.salaryRecordId
    );
    if (!rec) return false;
    const reducedTotal = Math.max(
      0,
      roundCurrency(rec.totalEarned - Math.max(0, ot.overtimePay || 0))
    );
    return reducedTotal < roundCurrency(rec.amountPaid);
  }

  function render(): void {
    if (!container) return;
    ensureArrays();

    const staffList = ctx.state.staffMembers;
    const attendanceAll = ctx.state.staffAttendance;
    const overtimeAll = ctx.state.staffOvertimeRecords;
    const salaryRecords = ctx.state.staffSalaryRecords;
    const salaryPayments = ctx.state.staffSalaryPayments;

    salaryRecords.forEach((rec) => recalcSalaryRecordFromPayments(rec));

    if (
      staffList.length > 0 &&
      (!selectedStaffId || !staffList.some((s) => s.id === selectedStaffId))
    ) {
      selectedStaffId = staffList[0].id;
    }

    const activeWeek = getPayrollWeekRange(selectedWeekRefDate);
    const monthlySummary = computeMonthlyPayrollSummary(
      staffList,
      salaryRecords,
      selectedMonthKey,
      overtimeAll,
      attendanceAll
    );

    // Build active modal HTML (only one modal open at a time)
    let modalsHtml = "";
    if (staffModalOpen) {
      const editStaff = editingStaffId
        ? staffList.find((s) => s.id === editingStaffId)
        : undefined;
      modalsHtml = renderAddEditStaffModalHtml({
        editStaff,
        mobileError: modalMobileError,
        ageError: modalAgeError,
      });
    } else if (otModalOpen) {
      const editOt = editingOtId
        ? overtimeAll.find((o) => o.id === editingOtId)
        : undefined;
      modalsHtml = renderOvertimeModalHtml({
        staffList,
        editOt,
        preselectedStaffId: preselectedOtStaffId || selectedStaffId,
      });
    } else if (wpModalOpen) {
      const existingRec = editingPayrollRecordId
        ? salaryRecords.find((r) => r.id === editingPayrollRecordId)
        : undefined;
      const targetStaffId =
        existingRec?.staffMemberId || wpStaffId || staffList[0]?.id || "";
      const targetStaff = staffList.find((s) => s.id === targetStaffId);
      const weekRange = existingRec?.periodStart && existingRec?.periodEnd
        ? {
            periodStart: existingRec.periodStart,
            periodEnd: existingRec.periodEnd,
          }
        : getPayrollWeekRange(wpWeekRefDate);

      const preview = targetStaff
        ? computeWeeklyPayrollPreview({
            staff: targetStaff,
            attendance: attendanceAll,
            overtimeRecords: overtimeAll,
            periodStart: weekRange.periodStart,
            periodEnd: weekRange.periodEnd,
            adjustments: wpAdjustments,
            allowPaidAbsence: wpAllowPaidAbsence,
            existingRecordId: existingRec?.id,
          })
        : null;

      modalsHtml = renderWeeklyPayrollModalHtml({
        staffList,
        selectedStaffId: targetStaffId,
        weekRefDate: existingRec?.periodStart || wpWeekRefDate,
        adjustments: wpAdjustments,
        allowPaidAbsence: wpAllowPaidAbsence,
        notes: wpNotes,
        preview,
        existingRecord: existingRec,
      });
    } else if (paySalaryRecordId) {
      const payTarget = salaryRecords.find((r) => r.id === paySalaryRecordId);
      if (payTarget && paySalaryCategory) {
        const payStaff = staffList.find((s) => s.id === payTarget.staffMemberId);
        const payAttendance = payAttendanceRecordId
          ? attendanceAll.find((a) => a.id === payAttendanceRecordId)
          : undefined;
        const payOvertime = payOvertimeRecordId
          ? overtimeAll.find((ot) => ot.id === payOvertimeRecordId)
          : undefined;
        const paymentAmount =
          paySalaryCategory === "Daily Rate" && payAttendance && payStaff
            ? computeDailyAttendanceEarnings(
                {
                  ...payStaff,
                  payBasis: payTarget.payBasis || payStaff.payBasis,
                  salaryPeriod: payTarget.salaryPeriod,
                  salaryRate: payTarget.salaryRate,
                },
                payAttendance
              )
            : paySalaryCategory === "Overtime"
              ? payOvertime?.overtimePay || 0
              : 0;
        const sourceLabel =
          paySalaryCategory === "Daily Rate" && payAttendance
            ? `${payAttendance.attendanceDate} • ${payAttendance.status}`
            : payOvertime
              ? `${payOvertime.id} • ${payOvertime.overtimeHours} hr × ₱${OVERTIME_HOURLY_RATE}/hr`
              : "";
        modalsHtml = renderSalaryPaymentModalHtml({
          payTarget,
          staffName: payStaff?.fullName || payTarget.staffMemberId,
          paymentCategory: paySalaryCategory,
          paymentAmount,
          sourceLabel,
        });
      }
    } else if (historyModalEntries) {
      modalsHtml = renderChangeHistoryModalHtml({
        title: historyModalTitle,
        entries: historyModalEntries,
      });
    }

    container.innerHTML = renderStaffMonitoringPageHtml({
      activePanel,
      selectedDate,
      selectedMonthKey,
      selectedWeekStart: activeWeek.periodStart || initialWeek.periodStart,
      selectedWeekEnd: activeWeek.periodEnd || initialWeek.periodEnd,
      selectedStaffId,
      showAttendanceHistory,
      historyStatusFilter,
      historyStaffFilter,
      searchQuery,
      otStatusFilter,
      otStaffFilter,
      salaryStatusFilter,
      salaryStaffFilter,
      salaryHistoryStaffFilter,
      staffList,
      attendanceAll,
      overtimeAll,
      salaryRecords,
      salaryPayments,
      monthlySummary,
      modalsHtml,
    });
  }

  // ---------------- HELPERS: ATTENDANCE UPSERT & LIVE PAYROLL SYNC ----------------
  function syncAttendanceToCoveringPayroll(
    staffId: string,
    dateIso: string,
    syncRemote = true
  ): void {
    ensureArrays();
    const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
    if (!stf) return;

    const effectiveRate = resolveEffectiveStaffRate(stf);
    if ((stf.salaryRate ?? 0) <= 0 && effectiveRate > 0) {
      stf.salaryRate = effectiveRate;
    }

    const week = getPayrollWeekRange(dateIso);
    const existingIdx = ctx.state.staffSalaryRecords.findIndex(
      (r) =>
        r.staffMemberId === staffId &&
        r.periodStart === week.periodStart &&
        r.periodEnd === week.periodEnd
    );
    const existing =
      existingIdx >= 0 ? ctx.state.staffSalaryRecords[existingIdx] : undefined;

    if (existing && (existing.isFinalized || existing.status === "Paid")) {
      return;
    }

    const preview = computeWeeklyPayrollPreview({
      staff: stf,
      attendance: ctx.state.staffAttendance,
      overtimeRecords: ctx.state.staffOvertimeRecords,
      periodStart: week.periodStart,
      periodEnd: week.periodEnd,
      adjustments: existing?.adjustments ?? 0,
      allowPaidAbsence: existing?.allowPaidAbsence ?? false,
      existingRecordId: existing?.id,
    });

    const hadExistingRecord = Boolean(existing);
    if (existing) {
      if (preview.totalWeeklySalary <= 0 && existing.amountPaid <= 0) {
        ctx.state.staffSalaryRecords.splice(existingIdx, 1);
      } else if (preview.totalWeeklySalary < existing.amountPaid) {
        return;
      } else {
        existing.salaryRate = preview.salaryRate;
        existing.payBasis = preview.payBasis;
        existing.presentDays =
          preview.presentDays + preview.lateDays + preview.halfDays * 0.5;
        existing.absentDays = preview.absentDays;
        existing.unitsWorked =
          preview.payBasis === "Hourly Rate"
            ? Math.max(0.5, preview.loggedHours)
            : preview.payBasis === "Fixed Weekly"
            ? 1
            : Math.max(0.5, preview.paidDayUnits);
        existing.regularSalary = preview.regularSalary;
        existing.overtimeHours = preview.approvedOvertimeHours;
        existing.overtimePay = preview.approvedOvertimePay;
        existing.totalEarned = preview.totalWeeklySalary;
        existing.attributionMonth = preview.attributionMonth;
        existing.updatedAt = formatLogbookDateNow();
        recalcSalaryRecordFromPayments(existing);
      }
    } else if (preview.totalWeeklySalary > 0) {
      const newRec: StaffSalaryRecord = {
        id: generateNextSalaryRecordId(ctx.state.staffSalaryRecords),
        staffMemberId: stf.id,
        salaryRate: preview.salaryRate,
        salaryPeriod: "Weekly",
        payBasis: preview.payBasis,
        periodStart: week.periodStart,
        periodEnd: week.periodEnd,
        attributionMonth: week.attributionMonth,
        periodLabel: week.periodLabel,
        unitsWorked:
          preview.payBasis === "Hourly Rate"
            ? Math.max(0.5, preview.loggedHours)
            : preview.payBasis === "Fixed Weekly"
            ? 1
            : Math.max(0.5, preview.paidDayUnits),
        presentDays: preview.presentDays + preview.lateDays + preview.halfDays * 0.5,
        absentDays: preview.absentDays,
        regularSalary: preview.regularSalary,
        overtimeHours: preview.approvedOvertimeHours,
        overtimePay: preview.approvedOvertimePay,
        adjustments: 0,
        allowPaidAbsence: false,
        isFinalized: false,
        totalEarned: preview.totalWeeklySalary,
        amountPaid: 0,
        remainingBalance: preview.totalWeeklySalary,
        status: "Unpaid",
        notes: "Auto-synced from daily attendance",
        updatedAt: formatLogbookDateNow(),
      };
      ctx.state.staffSalaryRecords.unshift(newRec);
    }

    const ownerId = getOwnerSession()?.userId;
    if (
      syncRemote &&
      isSupabaseConfigured() &&
      (!ownerId || !hasCompletedSupabaseHydration(ownerId))
    ) {
      ctx.showToast(
        "Attendance was updated locally, but Supabase is not fully loaded; payroll sync was skipped.",
        "error"
      );
    }
    if (
      syncRemote &&
      isSupabaseConfigured() &&
      ownerId &&
      hasCompletedSupabaseHydration(ownerId) &&
      isUuid(stf.dbId) &&
      (preview.totalWeeklySalary > 0 || hadExistingRecord)
    ) {
      void flushSupabaseStateSync(ownerId, ctx.state)
        .then(async () => {
          const result = await calculateAndSaveWeeklyPayrollInSupabase({
            staffMemberId: stf.dbId!,
            periodStart: week.periodStart,
            periodEnd: week.periodEnd,
            adjustments: existing?.adjustments ?? 0,
            allowPaidAbsence: existing?.allowPaidAbsence ?? false,
            notes: existing?.notes || "Auto-synced from daily attendance",
            finalize: false,
          });
          if (!result.success) {
            ctx.showToast(
              result.error || "Unable to synchronize attendance with payroll.",
              "error"
            );
          }
        })
        .catch((err) => {
          logError("StaffMonitoring", "Failed syncing attendance payroll.", err);
          ctx.showToast(
            "Unable to synchronize attendance with payroll. Please retry.",
            "error"
          );
        });
    }
  }

  function upsertAttendance(
    staffId: string,
    dateIso: string,
    status: StaffAttendanceStatus,
    timeIn: string,
    timeOut: string,
    remarks: string,
    syncRemotePayroll = true
  ): StaffAttendanceRecord | null {
    ensureArrays();
    const matches = ctx.state.staffAttendance.filter(
      (a) => a.staffMemberId === staffId && a.attendanceDate === dateIso
    );
    if (matches[0] && hasAttendancePayment(matches[0])) {
      ctx.showToast("Paid attendance records cannot be changed.", "error");
      return null;
    }
    let record: StaffAttendanceRecord;
    if (matches.length > 0) {
      record = matches[0];
      // Remove any accidental duplicate attendance records for the same staff + date
      if (matches.length > 1) {
        const dupSet = new Set(matches.slice(1));
        ctx.state.staffAttendance = ctx.state.staffAttendance.filter(
          (a) => !dupSet.has(a)
        );
      }
      record.status = status;
      record.timeIn = timeIn;
      record.timeOut = timeOut;
      record.remarks = remarks;
      record.updatedAt = formatTimeNow();
    } else {
      record = {
        id: `${staffId}_${dateIso}`,
        staffMemberId: staffId,
        attendanceDate: dateIso,
        status,
        timeIn,
        timeOut,
        remarks,
        updatedAt: formatTimeNow(),
      };
      ctx.state.staffAttendance.unshift(record);
    }

    syncAttendanceToCoveringPayroll(staffId, dateIso, syncRemotePayroll);
    return record;
  }

  // ---------------- OPEN WEEKLY PAYROLL MODAL ----------------
  function openWeeklyPayrollCalculator(
    staffId?: string,
    existingRecordId?: string
  ): void {
    ensureArrays();
    if (ctx.state.staffMembers.length === 0) {
      ctx.showToast("Please register at least one staff member first.");
      return;
    }
    const existing = existingRecordId
      ? ctx.state.staffSalaryRecords.find((r) => r.id === existingRecordId)
      : undefined;
    if (existing && (existing.isFinalized || existing.status === "Paid")) {
      ctx.showToast(
        "This payroll record is already finalized/paid and protected from modification."
      );
      return;
    }

    editingPayrollRecordId = existing ? existing.id : null;
    wpStaffId =
      existing?.staffMemberId ||
      staffId ||
      selectedStaffId ||
      ctx.state.staffMembers[0].id;
    wpWeekRefDate = existing?.periodStart || selectedWeekRefDate || getTodayIsoDate();
    wpAdjustments = existing?.adjustments ?? 0;
    wpAllowPaidAbsence = Boolean(existing?.allowPaidAbsence);
    wpNotes = existing?.notes || "";
    wpModalOpen = true;
    render();
  }

  // ---------------- PRINT REPORTS ----------------
  function printAttendanceReport(): void {
    const staffMap = new Map(ctx.state.staffMembers.map((s) => [s.id, s]));
    const rows = [...ctx.state.staffAttendance]
      .sort((a, b) => b.attendanceDate.localeCompare(a.attendanceDate))
      .slice(0, 60)
      .map((r) => {
        const s = staffMap.get(r.staffMemberId);
        return `<tr>
          <td>${escapeHtml(r.attendanceDate)}</td>
          <td>${escapeHtml(s?.fullName || r.staffMemberId)}</td>
          <td>${escapeHtml(s?.positionTitle || "—")}</td>
          <td>${escapeHtml(r.status)}</td>
          <td>${escapeHtml(r.timeIn || "—")} – ${escapeHtml(r.timeOut || "—")}</td>
          <td>${escapeHtml(r.remarks || "—")}</td>
        </tr>`;
      })
      .join("");

    ctx.printHtml(`
      <div class="print-box">
        <div class="print-header">
          <h2>JM MAKER SPORTSWEAR — STAFF ATTENDANCE REPORT</h2>
          <p>Generated: ${new Date().toLocaleString()}</p>
        </div>
        <table class="print-table">
          <thead><tr><th>Date</th><th>Staff</th><th>Position</th><th>Status</th><th>Time</th><th>Remarks</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6">No records yet.</td></tr>'}</tbody>
        </table>
      </div>
    `);
  }

  function printMonthlyPayrollReport(): void {
    const staffMap = new Map(ctx.state.staffMembers.map((s) => [s.id, s]));
    const summary = computeMonthlyPayrollSummary(
      ctx.state.staffMembers,
      ctx.state.staffSalaryRecords,
      selectedMonthKey,
      ctx.state.staffOvertimeRecords,
      ctx.state.staffAttendance
    );
    const monthLabel = formatMonthKeyLabel(selectedMonthKey);

    const perStaffRows = summary.perStaff
      .map(
        (m) => `<tr>
          <td><strong>${escapeHtml(m.staffName)}</strong></td>
          <td>${formatPeso(m.regularSalary, true)}</td>
          <td>${m.overtimeHours} hrs (${formatPeso(m.overtimePay, true)})</td>
          <td>${formatPeso(m.adjustments, true)}</td>
          <td><strong>${formatPeso(m.totalEarned, true)}</strong></td>
          <td>${formatPeso(m.totalPaid, true)}</td>
          <td>${formatPeso(m.remainingUnpaid, true)}</td>
          <td>${escapeHtml(formatSalaryStatusDisplay(m.status))}</td>
        </tr>`
      )
      .join("");

    const weeklyRows = ctx.state.staffSalaryRecords
      .filter((r) => getSalaryRecordAttributionMonth(r) === selectedMonthKey)
      .map((r) => {
        const s = staffMap.get(r.staffMemberId);
        return `<tr>
          <td>${escapeHtml(r.id)}</td>
          <td>${escapeHtml(s?.fullName || r.staffMemberId)}</td>
          <td>${escapeHtml(r.periodLabel)}</td>
          <td>${formatPeso(r.regularSalary ?? r.totalEarned, true)}</td>
          <td>${r.overtimeHours ?? 0}h (${formatPeso(r.overtimePay ?? 0, true)})</td>
          <td><strong>${formatPeso(r.totalEarned, true)}</strong></td>
          <td>${formatPeso(r.amountPaid, true)}</td>
          <td>${formatPeso(r.remainingBalance, true)}</td>
          <td>${escapeHtml(formatSalaryStatusDisplay(r.status))}</td>
        </tr>`;
      })
      .join("");

    ctx.printHtml(`
      <div class="print-box">
        <div class="print-header">
          <h2>JM MAKER SPORTSWEAR — MONTHLY STAFF PAYROLL REPORT (${escapeHtml(monthLabel)})</h2>
          <p>Generated: ${new Date().toLocaleString()} &bull; Overtime Rate: \u20B1${OVERTIME_HOURLY_RATE}/hr</p>
        </div>
        <p style="margin-bottom:10px;">
          <strong>Overall All-Staff Totals:</strong>
          Regular ${formatPeso(summary.totalRegularSalary, true)} +
          Approved OT ${summary.totalOvertimeHours}h (${formatPeso(summary.totalOvertimePay, true)}) +
          Adjustments ${formatPeso(summary.totalAdjustments, true)} =
          <strong>Total Earned ${formatPeso(summary.totalSalaryEarned, true)}</strong> |
          Paid: ${formatPeso(summary.totalSalaryPaid, true)} |
          Remaining: ${formatPeso(summary.totalRemainingUnpaid, true)}
        </p>
        <h3>Monthly Summary Per Staff</h3>
        <table class="print-table">
          <thead><tr><th>Staff</th><th>Regular</th><th>Approved OT</th><th>Adjustments</th><th>Total Earned</th><th>Paid</th><th>Remaining</th><th>Status</th></tr></thead>
          <tbody>${perStaffRows || '<tr><td colspan="8">No payroll records for this month.</td></tr>'}</tbody>
        </table>
        <h3 style="margin-top:14px;">Weekly &amp; Period Payroll Breakdown</h3>
        <table class="print-table">
          <thead><tr><th>Code</th><th>Staff</th><th>Period</th><th>Regular</th><th>OT</th><th>Total</th><th>Paid</th><th>Remaining</th><th>Status</th></tr></thead>
          <tbody>${weeklyRows || '<tr><td colspan="9">No weekly records for this month.</td></tr>'}</tbody>
        </table>
      </div>
    `);
  }

  // ============================================================================
  // EVENT DELEGATION (CLICK, CHANGE, INPUT, SUBMIT)
  // ============================================================================

  container?.addEventListener("change", (event) => {
    const target = event.target as HTMLElement;

    if (target.id === "attDatePicker") {
      const nextVal = (target as HTMLInputElement).value || getTodayIsoDate();
      if (isFutureIsoDate(nextVal)) {
        selectedDate = getTodayIsoDate();
        ctx.showToast(
          "Future dates are not allowed for daily attendance. Reset to today."
        );
      } else {
        selectedDate = nextVal;
      }
      render();
      return;
    }
    if (target.hasAttribute("data-att-status")) {
      const staffId = target.getAttribute("data-att-status") || "";
      if (isFutureIsoDate(selectedDate)) {
        selectedDate = getTodayIsoDate();
        ctx.showToast("Future dates are not allowed for daily attendance.", "error");
        render();
        return;
      }
      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      if (!stf) return;
      const status =
        ((target as HTMLSelectElement).value as StaffAttendanceStatus) || "Present";
      const inInput = container.querySelector<HTMLInputElement>(
        `[data-att-in="${staffId}"]`
      );
      const outInput = container.querySelector<HTMLInputElement>(
        `[data-att-out="${staffId}"]`
      );
      const remInput = container.querySelector<HTMLInputElement>(
        `[data-att-remarks="${staffId}"]`
      );
      const rec = upsertAttendance(
        staffId,
        selectedDate,
        status,
        inInput?.value || "08:00",
        outInput?.value || "17:00",
        remInput?.value.trim() || ""
      );
      if (!rec) return;
      const dayEarned = computeDailyAttendanceEarnings(stf, rec);
      appendAuditLog(
        ctx.state,
        "Staff Attendance",
        `Marked ${stf.fullName} as ${status} on ${selectedDate} (${formatPeso(
          dayEarned,
          true
        )}).`,
        { actionType: "staff_admin", staffMemberId: staffId, recordAffected: selectedDate }
      );
      ctx.refreshAll();
      ctx.showToast(
        dayEarned > 0
          ? `${stf.fullName} marked ${status} (${selectedDate}) — ${formatPeso(
              dayEarned,
              true
            )} immediately reflected in salary.`
          : `${stf.fullName} marked ${status} (${selectedDate}) — \u20B10.00 for this day.`,
        "success"
      );
      return;
    }

    if (target.id === "attHistoryStatusSel") {
      historyStatusFilter = (target as HTMLSelectElement).value as
        | "ALL"
        | StaffAttendanceStatus;
      render();
      return;
    }
    if (target.id === "attHistoryStaffSel") {
      historyStaffFilter = (target as HTMLSelectElement).value;
      render();
      return;
    }
    if (target.id === "otFilterStaffSel") {
      otStaffFilter = (target as HTMLSelectElement).value;
      render();
      return;
    }
    if (target.id === "otFilterStatusSel") {
      otStatusFilter = (target as HTMLSelectElement).value as
        | "ALL"
        | StaffOvertimeStatus;
      render();
      return;
    }
    if (target.id === "payrollMonthSelect" || target.id === "payrollYearSelect") {
      const mEl = document.getElementById("payrollMonthSelect") as HTMLSelectElement | null;
      const yEl = document.getElementById("payrollYearSelect") as HTMLSelectElement | null;
      if (mEl && yEl) {
        selectedMonthKey = `${yEl.value}-${mEl.value}`;
        render();
      }
      return;
    }
    if (target.id === "salFilterStaffSel") {
      salaryStaffFilter = (target as HTMLSelectElement).value;
      render();
      return;
    }
    if (target.id === "salFilterStatusSel") {
      salaryStatusFilter = (target as HTMLSelectElement).value as
        | "ALL"
        | StaffSalaryStatus;
      render();
      return;
    }
    if (target.id === "salHistoryStaffSel") {
      salaryHistoryStaffFilter = (target as HTMLSelectElement).value;
      render();
      return;
    }

    // Weekly Payroll Calculator Modal live recompute controls
    if (target.id === "wpStaffSelect") {
      wpStaffId = (target as HTMLSelectElement).value;
      render();
      return;
    }
    if (target.id === "wpWeekDateInput") {
      const nextVal = (target as HTMLInputElement).value || getTodayIsoDate();
      if (isFutureIsoDate(nextVal)) {
        wpWeekRefDate = getTodayIsoDate();
        selectedWeekRefDate = wpWeekRefDate;
        ctx.showToast(
          "Future dates are not allowed for weekly payroll calculation. Reset to today."
        );
      } else {
        wpWeekRefDate = nextVal;
        selectedWeekRefDate = wpWeekRefDate;
      }
      render();
      return;
    }
    if (
      target.id === "stfModalRegDate" ||
      target.id === "otDateInput" ||
      target.id === "salPayDateInput"
    ) {
      const input = target as HTMLInputElement;
      const val = input.value.trim();
      const invalid = !val || isFutureIsoDate(val);
      input.classList.toggle("input-error", invalid);
      input.classList.toggle("input-valid", !invalid);
      if (isFutureIsoDate(val)) {
        ctx.showToast("Future dates are not allowed. Please select today or an earlier date.");
      }
      return;
    }
    if (target.id === "wpAllowPaidAbsenceChk") {
      wpAllowPaidAbsence = (target as HTMLInputElement).checked;
      render();
      return;
    }
  });

  container?.addEventListener("input", (event) => {
    const target = event.target as HTMLElement;

    if (target.id === "attSearchInput") {
      const input = target as HTMLInputElement;
      searchQuery = input.value;
      render();
      restoreInputFocus("attSearchInput");
      return;
    }

    if (target.id === "stfModalName" || target.id === "stfModalPosition") {
      const input = target as HTMLInputElement;
      const valid = input.value.trim().length >= 2;
      input.classList.toggle("input-valid", valid);
      if (valid) input.classList.remove("input-error");
      return;
    }

    if (target.id === "stfModalAddress") {
      const input = target as HTMLInputElement;
      const valid = input.value.trim().length >= 5;
      input.classList.toggle("input-valid", valid);
      if (valid) input.classList.remove("input-error");
      return;
    }

    if (target.id === "stfModalSalaryRate") {
      const input = target as HTMLInputElement;
      const valid = Number(input.value) > 0;
      input.classList.toggle("input-valid", valid);
      if (valid) input.classList.remove("input-error");
      return;
    }

    if (target.id === "stfModalMobile") {
      const input = target as HTMLInputElement;
      const sanitized = sanitizePhMobileInput(input.value);
      if (input.value !== sanitized) input.value = sanitized;
      const res = validatePhMobileNumber(sanitized, true);
      if (sanitized && res.valid) {
        modalMobileError = "";
        input.classList.remove("input-error");
        input.classList.add("input-valid");
      } else {
        input.classList.remove("input-valid");
        if (!modalMobileError) input.classList.remove("input-error");
      }
      const errEl = document.getElementById("stfModalMobileError");
      if (errEl) errEl.textContent = modalMobileError;
      return;
    }

    if (target.id === "stfModalAge") {
      const input = target as HTMLInputElement;
      const num = Number(input.value);
      const valid =
        input.value.trim() !== "" && Number.isInteger(num) && num >= 15 && num <= 100;
      if (valid) {
        modalAgeError = "";
        input.classList.remove("input-error");
        input.classList.add("input-valid");
      } else {
        input.classList.remove("input-valid");
        if (!modalAgeError) input.classList.remove("input-error");
      }
      const errEl = document.getElementById("stfModalAgeError");
      if (errEl) errEl.textContent = modalAgeError;
      return;
    }

    if (target.id === "otHoursInput") {
      const hrs = Math.max(0, Number((target as HTMLInputElement).value) || 0);
      const prevEl = document.getElementById("otLivePayPreview");
      if (prevEl) prevEl.textContent = formatPeso(computeOvertimePay(hrs), true);
      return;
    }

    if (target.id === "wpAdjustmentsInput") {
      const input = target as HTMLInputElement;
      wpAdjustments = roundCurrency(Number(input.value) || 0);
      render();
      restoreInputFocus("wpAdjustmentsInput");
      return;
    }

    if (target.id === "wpNotesInput") {
      wpNotes = (target as HTMLInputElement).value;
    }
  });

  container?.addEventListener("focusout", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.id === "stfModalName" || target.id === "stfModalPosition") {
      const valid = target.value.trim().length >= 2;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
    } else if (target.id === "stfModalAddress") {
      const valid = target.value.trim().length >= 5;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
    } else if (target.id === "stfModalSalaryRate") {
      const valid = Number(target.value) > 0;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
    } else if (target.id === "stfModalMobile") {
      const res = validatePhMobileNumber(target.value, true);
      if (res.valid && res.normalized) {
        target.value = res.normalized;
        modalMobileError = "";
        target.classList.remove("input-error");
        target.classList.add("input-valid");
      } else {
        modalMobileError = res.error || PH_MOBILE_ERROR_MESSAGE;
        target.classList.remove("input-valid");
        target.classList.add("input-error");
      }
      const errEl = document.getElementById("stfModalMobileError");
      if (errEl) errEl.textContent = modalMobileError;
    } else if (target.id === "stfModalAge") {
      const num = Number(target.value);
      const valid =
        target.value.trim() !== "" && Number.isInteger(num) && num >= 15 && num <= 100;
      modalAgeError = valid
        ? ""
        : "Enter a valid numeric age between 15 and 100.";
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
      const errEl = document.getElementById("stfModalAgeError");
      if (errEl) errEl.textContent = modalAgeError;
    }
  });

  container?.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement;

    // Switch between the TWO main panels
    const panelTab = target.closest<HTMLElement>("[data-staff-panel]");
    if (panelTab) {
      const nextPanel = panelTab.getAttribute("data-staff-panel") as StaffMainPanel;
      if (nextPanel === "staff-attendance" || nextPanel === "payroll-salary") {
        activePanel = nextPanel;
        render();
      }
      return;
    }

    // Collapsible Attendance Records History toggle
    if (target.closest("#toggleAttHistoryBtn")) {
      showAttendanceHistory = !showAttendanceHistory;
      render();
      return;
    }

    // Select staff member to view inline profile
    const selStaffBtn = target.closest<HTMLElement>("[data-select-staff-id]");
    if (selStaffBtn) {
      selectedStaffId = selStaffBtn.getAttribute("data-select-staff-id") || "";
      render();
      document
        .getElementById("selectedStaffProfileCard")
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }

    // Open Add Staff Modal
    if (target.closest("#openAddStaffBtn")) {
      editingStaffId = null;
      modalMobileError = "";
      modalAgeError = "";
      staffModalOpen = true;
      render();
      return;
    }

    // Close Add/Edit Staff Modal
    if (
      target.closest("#staffCloseModalBtn") ||
      target.closest("#staffCancelModalBtn") ||
      target.id === "staffRegModal"
    ) {
      staffModalOpen = false;
      editingStaffId = null;
      modalMobileError = "";
      modalAgeError = "";
      render();
      return;
    }

    // Edit existing staff profile
    const editStaffBtn = target.closest<HTMLElement>("[data-edit-staff-id]");
    if (editStaffBtn) {
      editingStaffId = editStaffBtn.getAttribute("data-edit-staff-id");
      modalMobileError = "";
      modalAgeError = "";
      staffModalOpen = true;
      render();
      return;
    }

    // Delete staff member
    const delStaffBtn = target.closest<HTMLElement>("[data-del-staff-id]");
    if (delStaffBtn) {
      const staffId = delStaffBtn.getAttribute("data-del-staff-id") || "";
      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      if (!stf) return;
      const confirmed = await ctx.confirmAction({
        title: "Delete Staff Member",
        message: `Remove ${stf.fullName} (${stf.staffCode}) from the staff directory? Their attendance, overtime, and payroll records will also be removed.`,
        confirmLabel: "Delete Staff",
        tone: "danger",
      });
      if (!confirmed) return;

      ctx.state.staffMembers = ctx.state.staffMembers.filter(
        (s) => s.id !== staffId
      );
      ctx.state.staffAttendance = ctx.state.staffAttendance.filter(
        (a) => a.staffMemberId !== staffId
      );
      ctx.state.staffOvertimeRecords = ctx.state.staffOvertimeRecords.filter(
        (o) => o.staffMemberId !== staffId
      );
      ctx.state.staffSalaryRecords = ctx.state.staffSalaryRecords.filter(
        (r) => r.staffMemberId !== staffId
      );
      ctx.state.staffSalaryPayments = ctx.state.staffSalaryPayments.filter(
        (p) => p.staffMemberId !== staffId
      );
      appendAuditLog(
        ctx.state,
        "Staff Monitoring",
        `Deleted staff member ${stf.fullName} (${stf.staffCode}).`,
        { actionType: "staff_admin", recordAffected: stf.staffCode }
      );
      ctx.refreshAll();
      ctx.showToast(`Removed ${stf.fullName}.`);
      return;
    }

    // Save single daily attendance row
    const saveAttBtn = target.closest<HTMLElement>("[data-save-att-id]");
    if (saveAttBtn) {
      if (isFutureIsoDate(selectedDate)) {
        selectedDate = getTodayIsoDate();
        ctx.showToast("Future dates are not allowed for daily attendance.");
        render();
        return;
      }
      const staffId = saveAttBtn.getAttribute("data-save-att-id") || "";
      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      if (!stf) return;
      const statusSel = container.querySelector<HTMLSelectElement>(
        `[data-att-status="${staffId}"]`
      );
      const inInput = container.querySelector<HTMLInputElement>(
        `[data-att-in="${staffId}"]`
      );
      const outInput = container.querySelector<HTMLInputElement>(
        `[data-att-out="${staffId}"]`
      );
      const remInput = container.querySelector<HTMLInputElement>(
        `[data-att-remarks="${staffId}"]`
      );
      const status = (statusSel?.value as StaffAttendanceStatus) || "Present";
      const rec = upsertAttendance(
        staffId,
        selectedDate,
        status,
        inInput?.value || "08:00",
        outInput?.value || "17:00",
        remInput?.value.trim() || ""
      );
      if (!rec) return;
      const dayEarned = computeDailyAttendanceEarnings(stf, rec);
      appendAuditLog(
        ctx.state,
        "Staff Attendance",
        `Marked ${stf.fullName} as ${status} on ${selectedDate} (${formatPeso(
          dayEarned,
          true
        )}).`,
        { actionType: "staff_admin", staffMemberId: staffId, recordAffected: selectedDate }
      );
      ctx.refreshAll();
      ctx.showToast(
        dayEarned > 0
          ? `Attendance saved for ${stf.fullName} (${status}) — ${formatPeso(
              dayEarned,
              true
            )} reflected in salary.`
          : `Attendance saved for ${stf.fullName} (${status}).`,
        "success"
      );
      return;
    }

    // Save All active staff attendance for selectedDate
    if (target.closest("#attSaveAllBtn")) {
      if (isFutureIsoDate(selectedDate)) {
        selectedDate = getTodayIsoDate();
        ctx.showToast("Future dates are not allowed for daily attendance.");
        render();
        return;
      }
      const active = ctx.state.staffMembers.filter(
        (s) => s.accountStatus === "Active"
      );
      if (active.length === 0) return;
      const confirmed = await ctx.confirmAction({
        title: "Save Daily Attendance",
        message: `Save attendance records for all ${active.length} active staff on ${selectedDate}?`,
        confirmLabel: "Save All",
      });
      if (!confirmed) return;

      let savedCount = 0;
      let skippedPaidCount = 0;
      active.forEach((stf) => {
        const statusSel = container.querySelector<HTMLSelectElement>(
          `[data-att-status="${stf.id}"]`
        );
        const inInput = container.querySelector<HTMLInputElement>(
          `[data-att-in="${stf.id}"]`
        );
        const outInput = container.querySelector<HTMLInputElement>(
          `[data-att-out="${stf.id}"]`
        );
        const remInput = container.querySelector<HTMLInputElement>(
          `[data-att-remarks="${stf.id}"]`
        );
        const record = upsertAttendance(
          stf.id,
          selectedDate,
          (statusSel?.value as StaffAttendanceStatus) || "Present",
          inInput?.value || "",
          outInput?.value || "",
          remInput?.value.trim() || ""
        );
        if (record) savedCount += 1;
        else skippedPaidCount += 1;
      });
      appendAuditLog(
        ctx.state,
        "Staff Attendance",
        `Saved attendance for ${savedCount} staff member(s) on ${selectedDate}.`,
        { actionType: "staff_admin", recordAffected: selectedDate }
      );
      ctx.refreshAll();
      ctx.showToast(
        `Saved attendance for ${savedCount} staff on ${selectedDate}.${
          skippedPaidCount > 0
            ? ` ${skippedPaidCount} paid record(s) were left unchanged.`
            : ""
        }`
      );
      return;
    }

    // Open Record Overtime Modal
    if (target.closest("#openAddOvertimeBtn")) {
      editingOtId = null;
      preselectedOtStaffId = selectedStaffId || ctx.state.staffMembers[0]?.id || "";
      otModalOpen = true;
      render();
      return;
    }

    const openOtForBtn = target.closest<HTMLElement>("[data-open-ot-for-staff]");
    if (openOtForBtn) {
      editingOtId = null;
      preselectedOtStaffId =
        openOtForBtn.getAttribute("data-open-ot-for-staff") || "";
      otModalOpen = true;
      render();
      return;
    }

    // Close Overtime Modal
    if (
      target.closest("#otCloseModalBtn") ||
      target.closest("#otCancelModalBtn") ||
      target.id === "overtimeModal"
    ) {
      otModalOpen = false;
      editingOtId = null;
      render();
      return;
    }

    // Edit Overtime Record
    const editOtBtn = target.closest<HTMLElement>("[data-edit-ot-id]");
    if (editOtBtn) {
      const otId = editOtBtn.getAttribute("data-edit-ot-id") || "";
      const ot = ctx.state.staffOvertimeRecords.find((o) => o.id === otId);
      if (!ot) return;
      if (isOvertimeLockedByPaidPayroll(ot)) {
        ctx.showToast(
          "This overtime record is locked inside a paid payroll and cannot be edited."
        );
        return;
      }
      editingOtId = ot.id;
      otModalOpen = true;
      render();
      return;
    }

    // Approve / Reject / Discard Overtime Record (Owner-Only — immediately reflects or discards OT pay)
    const approveOtBtn = target.closest<HTMLElement>("[data-approve-ot-id]");
    const rejectOtBtn = target.closest<HTMLElement>("[data-reject-ot-id]");
    const discardOtBtn = target.closest<HTMLElement>("[data-discard-ot-id]");
    if (approveOtBtn || rejectOtBtn || discardOtBtn) {
      const otId =
        approveOtBtn?.getAttribute("data-approve-ot-id") ||
        rejectOtBtn?.getAttribute("data-reject-ot-id") ||
        discardOtBtn?.getAttribute("data-discard-ot-id") ||
        "";
      const nextStatus: StaffOvertimeStatus = approveOtBtn
        ? "Approved"
        : "Rejected";
      const isDiscardAction = Boolean(discardOtBtn);
      const ot = ctx.state.staffOvertimeRecords.find((o) => o.id === otId);
      if (!ot) return;
      if (isOvertimeLockedByPaidPayroll(ot)) {
        ctx.showToast(
          "This overtime record is already locked inside a paid weekly payroll."
        );
        return;
      }
      if (nextStatus === "Rejected" && wouldDiscardViolatePaidAmount(ot)) {
        ctx.showToast(
          "Cannot discard overtime because part of this overtime pay has already been paid out."
        );
        return;
      }
      const stf = ctx.state.staffMembers.find((s) => s.id === ot.staffMemberId);
      const actionVerb = approveOtBtn
        ? "Approve"
        : isDiscardAction
        ? "Discard"
        : "Reject";
      const confirmed = await ctx.confirmAction({
        title: `${actionVerb} Overtime`,
        message:
          nextStatus === "Approved"
            ? `Approve ${ot.overtimeHours} hr(s) of overtime (${formatPeso(
                ot.overtimePay,
                true
              )}) for ${stf?.fullName || ot.staffMemberId} on ${
                ot.overtimeDate
              }? This will immediately add ${formatPeso(
                ot.overtimePay,
                true
              )} to Monthly Salary Earned.`
            : `${actionVerb} ${ot.overtimeHours} hr(s) of overtime (${formatPeso(
                ot.overtimePay,
                true
              )}) for ${stf?.fullName || ot.staffMemberId} on ${
                ot.overtimeDate
              }? This will immediately remove ${formatPeso(
                ot.overtimePay,
                true
              )} from Monthly Salary Earned.`,
        confirmLabel:
          nextStatus === "Approved"
            ? "Approve & Reflect OT Pay"
            : isDiscardAction
            ? "Discard OT Pay"
            : "Reject Overtime",
        tone: nextStatus === "Approved" ? "primary" : "danger",
      });
      if (!confirmed) return;

      if (isSupabaseConfigured() && isUuid(ot.dbId)) {
        const rpcRes = await approveStaffOvertimeInSupabase({
          overtimeId: ot.dbId,
          approvalStatus: nextStatus,
        });
        if (!rpcRes.success) {
          ctx.showToast(rpcRes.error || "Unable to update overtime status.");
          return;
        }
      }

      const prevStatus = ot.approvalStatus;
      ot.approvalStatus = nextStatus;
      ot.approvedAt = nextStatus === "Approved" ? formatLogbookDateNow() : undefined;
      ot.updatedAt = formatLogbookDateNow();
      ot.editHistory = [
        ...(ot.editHistory || []),
        {
          timestamp: formatLogbookDateNow(),
          field: "approvalStatus",
          previousValue: prevStatus,
          updatedValue: nextStatus,
          note: isDiscardAction
            ? "Owner discarded approved overtime pay from monthly salary"
            : `Owner marked overtime as ${nextStatus}`,
          editedBy: currentActorName(),
        },
      ];

      // Immediately reflect or discard OT pay in any covering weekly payroll & monthly summary
      syncOvertimeToCoveringPayroll(ot);

      appendAuditLog(
        ctx.state,
        "Staff Overtime",
        `${actionVerb}d overtime ${ot.id} for ${stf?.fullName || ot.staffMemberId} (${
          ot.overtimeHours
        }h = ${formatPeso(ot.overtimePay, true)}).`,
        {
          actionType: "staff_admin",
          staffMemberId: ot.staffMemberId,
          recordAffected: ot.id,
          previousValue: prevStatus,
          updatedValue: nextStatus,
        }
      );
      ctx.refreshAll();
      ctx.showToast(
        nextStatus === "Approved"
          ? `Overtime approved — ${formatPeso(
              ot.overtimePay,
              true
            )} is now reflected in Monthly Salary Earned.`
          : `Overtime discarded — ${formatPeso(
              ot.overtimePay,
              true
            )} removed from Monthly Salary Earned.`
      );
      return;
    }

    // View Overtime or Payroll Change History Modal
    const otHistBtn = target.closest<HTMLElement>("[data-ot-history-id]");
    if (otHistBtn) {
      const otId = otHistBtn.getAttribute("data-ot-history-id") || "";
      const ot = ctx.state.staffOvertimeRecords.find((o) => o.id === otId);
      if (ot) {
        historyModalTitle = `Overtime Change History — ${ot.id}`;
        historyModalEntries = ot.editHistory || [];
        render();
      }
      return;
    }

    const salHistBtn = target.closest<HTMLElement>("[data-sal-history-id]");
    if (salHistBtn) {
      const salId = salHistBtn.getAttribute("data-sal-history-id") || "";
      const rec = ctx.state.staffSalaryRecords.find((r) => r.id === salId);
      if (rec) {
        historyModalTitle = `Payroll Revision History — ${rec.id}`;
        historyModalEntries = rec.editHistory || [];
        render();
      }
      return;
    }

    if (
      target.closest("#phCloseModalBtn") ||
      target.closest("#phCloseBtn") ||
      target.id === "payrollHistoryModal"
    ) {
      historyModalEntries = null;
      historyModalTitle = "";
      render();
      return;
    }

    // Open Weekly Payroll Calculator Modal
    if (target.closest("#openCalcWeeklyPayrollBtn")) {
      openWeeklyPayrollCalculator();
      return;
    }

    const calcForStaffBtn = target.closest<HTMLElement>("[data-calc-payroll-staff]");
    if (calcForStaffBtn) {
      const sId = calcForStaffBtn.getAttribute("data-calc-payroll-staff") || "";
      activePanel = "payroll-salary";
      openWeeklyPayrollCalculator(sId);
      return;
    }

    const editSalBtn = target.closest<HTMLElement>("[data-edit-salary-id]");
    if (editSalBtn) {
      const recId = editSalBtn.getAttribute("data-edit-salary-id") || "";
      openWeeklyPayrollCalculator(undefined, recId);
      return;
    }

    // Close Weekly Payroll Modal
    if (
      target.closest("#wpCloseModalBtn") ||
      target.closest("#wpCancelModalBtn") ||
      target.id === "weeklyPayrollModal"
    ) {
      wpModalOpen = false;
      editingPayrollRecordId = null;
      render();
      return;
    }

    // Open payment preview for one attendance or approved overtime source.
    const payAttendanceBtn = target.closest<HTMLElement>(
      "[data-pay-attendance-id]"
    );
    const payOtRecordBtn = target.closest<HTMLElement>("[data-pay-ot-record-id]");
    if (payAttendanceBtn || payOtRecordBtn) {
      const attendance = payAttendanceBtn
        ? ctx.state.staffAttendance.find(
            (record) =>
              record.id === payAttendanceBtn.getAttribute("data-pay-attendance-id")
          )
        : undefined;
      const overtime = payOtRecordBtn
        ? ctx.state.staffOvertimeRecords.find(
            (record) =>
              record.id === payOtRecordBtn.getAttribute("data-pay-ot-record-id")
          )
        : undefined;

      if (attendance) {
        if (hasAttendancePayment(attendance)) {
          ctx.showToast("This attendance record has already been paid.");
          return;
        }
        if (!["Present", "Late", "Half Day"].includes(attendance.status)) {
          ctx.showToast("Only present, late, or half-day attendance can be paid.");
          return;
        }
        let payroll = getCoveringSalaryRecord(
          attendance.staffMemberId,
          attendance.attendanceDate
        );
        if (!payroll) {
          ctx.showToast("Calculate weekly payroll before paying this attendance day.");
          return;
        }
        if (
          isSupabaseConfigured() &&
          (!isUuid(attendance.dbId) || !isUuid(payroll.dbId))
        ) {
          const ownerId = getOwnerSession()?.userId;
          if (ownerId) await flushSupabaseStateSync(ownerId, ctx.state);
        }
        if (
          isSupabaseConfigured() &&
          (!isUuid(attendance.dbId) || !isUuid(payroll.dbId))
        ) {
          ctx.showToast("Unable to link this attendance payment to Supabase. Retry after sync completes.");
          return;
        }
        payroll =
          ctx.state.staffSalaryRecords.find((record) => record.id === payroll!.id) ||
          payroll;
        const staff = ctx.state.staffMembers.find(
          (record) => record.id === attendance.staffMemberId
        );
        if (!staff) return;
        const payRateProfile = {
          ...staff,
          payBasis: payroll.payBasis || staff.payBasis,
          salaryPeriod: payroll.salaryPeriod,
          salaryRate: payroll.salaryRate,
        };
        const amount = computeDailyAttendanceEarnings(payRateProfile, attendance);
        const categoryBalance = Math.max(
          0,
          roundCurrency(
            (payroll.regularSalary || 0) - (payroll.dailyPaid || 0)
          )
        );
        if (
          amount <= 0 ||
          amount > payroll.remainingBalance ||
          amount > categoryBalance ||
          payroll.isFinalized ||
          payroll.status === "Paid"
        ) {
          ctx.showToast("This attendance day has no eligible unpaid salary balance.");
          return;
        }
        paySalaryRecordId = payroll.id;
        paySalaryCategory = "Daily Rate";
        payAttendanceRecordId = attendance.id;
        payOvertimeRecordId = null;
      } else if (overtime) {
        if (overtime.approvalStatus !== "Approved") {
          ctx.showToast("Only approved overtime can be paid.");
          return;
        }
        if (hasOvertimePayment(overtime)) {
          ctx.showToast("This overtime record has already been paid.");
          return;
        }
        if (isOvertimeLockedByPaidPayroll(overtime)) {
          ctx.showToast("This overtime was already paid as part of a finalized payroll.");
          return;
        }
        let payroll = overtime.salaryRecordId
          ? ctx.state.staffSalaryRecords.find(
              (record) => record.id === overtime.salaryRecordId
            )
          : getCoveringSalaryRecord(overtime.staffMemberId, overtime.overtimeDate);
        const amount = roundCurrency(overtime.overtimePay);
        const canPayFromPayroll = (record: StaffSalaryRecord | undefined) =>
          Boolean(
            record &&
              amount > 0 &&
              amount <= record.remainingBalance &&
              amount <=
                (record.overtimePay || 0) - (record.overtimePaid || 0) &&
              !record.isFinalized &&
              record.status !== "Paid"
          );
        if (!canPayFromPayroll(payroll)) {
          payroll = createOvertimePayoutRecord(overtime);
        } else if (payroll && !overtime.salaryRecordId) {
          overtime.salaryRecordId = payroll.id;
        }
        if (!payroll) {
          ctx.showToast("Unable to prepare a payroll record for this overtime payment.");
          return;
        }
        if (
          isSupabaseConfigured() &&
          (!isUuid(overtime.dbId) || !isUuid(payroll.dbId))
        ) {
          const ownerId = getOwnerSession()?.userId;
          if (ownerId) await flushSupabaseStateSync(ownerId, ctx.state);
        }
        if (
          isSupabaseConfigured() &&
          (!isUuid(overtime.dbId) || !isUuid(payroll.dbId))
        ) {
          ctx.showToast("Unable to link this overtime payment to Supabase. Retry after sync completes.");
          return;
        }
        payroll =
          ctx.state.staffSalaryRecords.find((record) => record.id === payroll!.id) ||
          payroll;
        if (
          amount <= 0 ||
          amount > payroll.remainingBalance ||
          amount >
            roundCurrency((payroll.overtimePay || 0) - (payroll.overtimePaid || 0)) ||
          payroll.isFinalized ||
          payroll.status === "Paid" ||
          isOvertimeLockedByPaidPayroll(overtime)
        ) {
          ctx.showToast("This overtime record has no eligible unpaid balance.");
          return;
        }
        paySalaryRecordId = payroll.id;
        paySalaryCategory = "Overtime";
        payOvertimeRecordId = overtime.id;
        payAttendanceRecordId = null;
      }
      render();
      return;
    }

    // Close Record Salary Payment Modal
    if (
      target.closest("#salPayCloseBtn") ||
      target.closest("#salPayCancelBtn") ||
      target.id === "salaryPayModal"
    ) {
      paySalaryRecordId = null;
      paySalaryCategory = null;
      payAttendanceRecordId = null;
      payOvertimeRecordId = null;
      render();
      return;
    }

    // Print Reports
    if (target.closest("#attPrintBtn")) {
      printAttendanceReport();
      return;
    }
    if (target.closest("#salPrintBtn")) {
      printMonthlyPayrollReport();
      return;
    }
  });

  // ============================================================================
  // FORM SUBMISSIONS
  // ============================================================================

  container?.addEventListener("submit", async (event) => {
    const form = event.target as HTMLFormElement;

    // ---------------- SUBMIT 1: ADD / EDIT STAFF PROFILE ----------------
    if (form.id === "staffModalForm") {
      event.preventDefault();
      if (isSubmittingStaff) return;

      const name = (
        document.getElementById("stfModalName") as HTMLInputElement | null
      )?.value.trim();
      const ageRaw = (
        document.getElementById("stfModalAge") as HTMLInputElement | null
      )?.value.trim();
      const address = (
        document.getElementById("stfModalAddress") as HTMLInputElement | null
      )?.value.trim();
      const mobileRaw = (
        document.getElementById("stfModalMobile") as HTMLInputElement | null
      )?.value.trim();
      const position = (
        document.getElementById("stfModalPosition") as HTMLInputElement | null
      )?.value.trim();
      const shift =
        (
          document.getElementById("stfModalShift") as HTMLInputElement | null
        )?.value.trim() || "Mon–Sat 8:00 AM – 5:00 PM";
      const regDate =
        (
          document.getElementById("stfModalRegDate") as HTMLInputElement | null
        )?.value.trim() || getTodayIsoDate();
      const payBasis = ((
        document.getElementById("stfModalPayBasis") as HTMLSelectElement | null
      )?.value || "Daily Rate") as StaffPayBasis;
      const rawSalaryRate = Math.max(
        0,
        roundCurrency(
          Number(
            (
              document.getElementById(
                "stfModalSalaryRate"
              ) as HTMLInputElement | null
            )?.value
          ) || 0
        )
      );
      const salaryRate =
        rawSalaryRate > 0
          ? rawSalaryRate
          : payBasis === "Daily Rate"
          ? DEFAULT_STAFF_DAILY_RATE
          : 0;
      const accountStatus = ((
        document.getElementById("stfModalStatus") as HTMLSelectElement | null
      )?.value || "Active") as "Active" | "Inactive";
      const staffEmailVal = (
        (document.getElementById("stfModalEmail") as HTMLInputElement | null)
          ?.value || ""
      )
        .trim()
        .toLowerCase();
      const staffPasswordVal =
        (document.getElementById("stfModalPassword") as HTMLInputElement | null)
          ?.value || "";
      const permOrders = Boolean(
        (document.getElementById("stfPermOrders") as HTMLInputElement | null)
          ?.checked
      );
      const permPos = Boolean(
        (document.getElementById("stfPermPos") as HTMLInputElement | null)
          ?.checked
      );
      const permPayments = Boolean(
        (document.getElementById("stfPermPayments") as HTMLInputElement | null)
          ?.checked
      );
      const permDiscounts = Boolean(
        (document.getElementById("stfPermDiscounts") as HTMLInputElement | null)
          ?.checked
      );
      const permInventory = Boolean(
        (document.getElementById("stfPermInventory") as HTMLInputElement | null)
          ?.checked
      );
      const permReports = Boolean(
        (document.getElementById("stfPermReports") as HTMLInputElement | null)
          ?.checked
      );

      if (
        staffEmailVal &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(staffEmailVal)
      ) {
        ctx.showToast("Please enter a valid Staff Login Email address.");
        return;
      }
      const existingEditingStaff = editingStaffId
        ? ctx.state.staffMembers.find((s) => s.id === editingStaffId)
        : undefined;
      if (
        staffEmailVal &&
        !existingEditingStaff?.authUserId &&
        staffPasswordVal.length < 8
      ) {
        ctx.showToast(
          "Staff Login Password must be at least 8 characters when setting up a Staff Portal login."
        );
        return;
      }
      if (staffPasswordVal && staffPasswordVal.length < 8) {
        ctx.showToast("New Staff Login Password must be at least 8 characters.");
        return;
      }

      if (!name || !position) {
        ctx.showToast("Please enter the staff member's full name and position.");
        return;
      }

      const ageNum = Number(ageRaw);
      if (!ageRaw || !Number.isInteger(ageNum) || ageNum < 15 || ageNum > 100) {
        modalAgeError = "Age must be a valid whole number between 15 and 100.";
        render();
        return;
      }
      modalAgeError = "";

      if (!address || address.length < 5) {
        ctx.showToast("Please enter a complete Philippine address.");
        return;
      }

      if (isFutureIsoDate(regDate)) {
        const regInput = document.getElementById("stfModalRegDate");
        regInput?.classList.remove("input-valid");
        regInput?.classList.add("input-error");
        ctx.showToast("Date Registered cannot be in the future.");
        return;
      }

      const phoneCheck = validatePhMobileNumber(mobileRaw || "", true);
      if (!phoneCheck.valid) {
        modalMobileError = phoneCheck.error || PH_MOBILE_ERROR_MESSAGE;
        render();
        return;
      }
      modalMobileError = "";

      isSubmittingStaff = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: editingStaffId ? "Update Staff Profile" : "Register Staff Member",
          message: editingStaffId
            ? `Save updated profile and pay arrangement (${formatPeso(
                salaryRate,
                true
              )} / ${payBasis}) for ${name}? Past finalized payroll records will remain unchanged.`
            : `Register ${name} (${position}, Age ${ageNum}) at ${formatPeso(
                salaryRate,
                true
              )} (${payBasis})?`,
          confirmLabel: editingStaffId ? "Save Profile" : "Register Staff",
        });
        if (!confirmed) return;

        const mappedPeriod =
          payBasis === "Fixed Weekly" ? "Weekly" : "Daily";
        const updatedPermissions = {
          canManagePOS: permPos,
          canManageOrders: permOrders,
          canManageInventory: permInventory,
          canVerifyPayments: permPayments,
          canApplyDiscounts: permDiscounts,
          canViewReports: permReports,
        };
        let savedStaffRef: StaffMember | undefined;

        if (editingStaffId) {
          const targetStaff = ctx.state.staffMembers.find(
            (s) => s.id === editingStaffId
          );
          if (targetStaff) {
            targetStaff.fullName = name;
            targetStaff.age = ageNum;
            targetStaff.address = address;
            targetStaff.registeredDate = regDate;
            targetStaff.email = staffEmailVal || undefined;
            targetStaff.positionTitle = position;
            targetStaff.contactNumber = phoneCheck.normalized;
            targetStaff.shiftSchedule = shift;
            targetStaff.salaryRate = salaryRate;
            targetStaff.payBasis = payBasis;
            targetStaff.salaryPeriod = mappedPeriod;
            targetStaff.accountStatus = accountStatus;
            targetStaff.permissions = updatedPermissions;
            selectedStaffId = targetStaff.id;
            savedStaffRef = targetStaff;
            appendAuditLog(
              ctx.state,
              "Staff Monitoring",
              `Updated staff profile ${targetStaff.staffCode} (${name}, Age ${ageNum}, ${formatPeso(
                salaryRate,
                true
              )} / ${payBasis}).`,
              { actionType: "staff_admin", staffMemberId: targetStaff.id }
            );
          }
          ctx.showToast(`Updated profile for ${name}.`);
        } else {
          const code = generateNextStaffCode(ctx.state.staffMembers);
          const newStaff: StaffMember = {
            id: code,
            staffCode: code,
            fullName: name,
            age: ageNum,
            address,
            registeredDate: regDate,
            email: staffEmailVal || undefined,
            contactNumber: phoneCheck.normalized,
            positionTitle: position,
            roleLevel: "staff",
            availabilityStatus: "On Duty",
            accountStatus,
            shiftSchedule: shift,
            salaryRate,
            salaryPeriod: mappedPeriod,
            payBasis,
            permissions: updatedPermissions,
            createdAt: regDate,
          };
          ctx.state.staffMembers.push(newStaff);
          selectedStaffId = newStaff.id;
          savedStaffRef = newStaff;
          appendAuditLog(
            ctx.state,
            "Staff Monitoring",
            `Registered staff member ${name} (${code}, Age ${ageNum}, ${formatPeso(
              salaryRate,
              true
            )} / ${payBasis}).`,
            { actionType: "staff_admin", staffMemberId: newStaff.id }
          );
          ctx.showToast(`Registered ${name} (${code}).`);
        }

        staffModalOpen = false;
        editingStaffId = null;
        ctx.refreshAll();

        // Provision or update dedicated Staff Portal login via hardened Edge Function
        if (staffEmailVal && savedStaffRef && isSupabaseConfigured()) {
          const ownerId = getOwnerSession()?.userId;
          if (ownerId) {
            await flushSupabaseStateSync(ownerId, ctx.state);
          }
          if (isUuid(savedStaffRef.dbId)) {
            const provRes = await provisionStaffAccountViaEdge({
              staffMemberId: savedStaffRef.dbId,
              email: staffEmailVal,
              password: staffPasswordVal || undefined,
              fullName: name,
              accountStatus,
              permissions: updatedPermissions,
            });
            if (provRes.success) {
              if (provRes.authUserId) {
                savedStaffRef.authUserId = provRes.authUserId;
              }
              ctx.refreshAll();
              ctx.showToast(
                provRes.message ||
                  `Staff Portal login saved for ${name} (${staffEmailVal}).`
              );
            } else {
              ctx.showToast(
                provRes.error ||
                  "Staff profile saved, but Staff Portal login provisioning failed.",
                "error"
              );
            }
          }
        }
      } finally {
        isSubmittingStaff = false;
      }
      return;
    }

    // ---------------- SUBMIT 2: RECORD / EDIT OVERTIME (₱100/HR) ----------------
    if (form.id === "overtimeModalForm") {
      event.preventDefault();
      if (isSubmittingOt) return;

      const staffId =
        (
          document.getElementById("otStaffSelect") as HTMLSelectElement | null
        )?.value || "";
      const otDate =
        (
          document.getElementById("otDateInput") as HTMLInputElement | null
        )?.value || "";
      const otHours = roundCurrency(
        Number(
          (document.getElementById("otHoursInput") as HTMLInputElement | null)
            ?.value
        ) || 0
      );
      const approvalStatus = ((
        document.getElementById("otStatusSelect") as HTMLSelectElement | null
      )?.value || "Pending") as StaffOvertimeStatus;
      const reason =
        (
          document.getElementById("otReasonInput") as HTMLInputElement | null
        )?.value.trim() || "";

      if (!staffId || !otDate) {
        ctx.showToast("Select a staff member and date of overtime.");
        return;
      }
      if (isFutureIsoDate(otDate)) {
        const otDateEl = document.getElementById("otDateInput");
        otDateEl?.classList.remove("input-valid");
        otDateEl?.classList.add("input-error");
        ctx.showToast("Overtime date cannot be in the future.");
        return;
      }
      if (otHours <= 0 || otHours > 16) {
        ctx.showToast("Overtime hours must be between 0.5 and 16 hours.");
        return;
      }

      // Prevent duplicate overtime records for the same staff on the same date!
      const duplicate = ctx.state.staffOvertimeRecords.find(
        (o) =>
          o.staffMemberId === staffId &&
          o.overtimeDate === otDate &&
          o.id !== editingOtId
      );
      if (duplicate) {
        ctx.showToast(
          `Duplicate prevented: ${duplicate.id} already records overtime for this staff member on ${otDate}. Edit the existing record instead.`
        );
        return;
      }

      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      const calcPay = computeOvertimePay(otHours);

      isSubmittingOt = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: editingOtId ? "Save Overtime Correction" : "Record Overtime",
          message: `${editingOtId ? "Update" : "Record"} ${otHours} hr(s) of overtime for ${
            stf?.fullName || staffId
          } on ${otDate} = ${formatPeso(
            calcPay,
            true
          )} (\u20B1${OVERTIME_HOURLY_RATE}/hr) as ${approvalStatus}?`,
          confirmLabel: "Save Overtime",
        });
        if (!confirmed) return;

        if (editingOtId) {
          const targetOt = ctx.state.staffOvertimeRecords.find(
            (o) => o.id === editingOtId
          );
          if (targetOt) {
            if (isOvertimeLockedByPaidPayroll(targetOt)) {
              ctx.showToast(
                "This overtime record is locked inside a paid payroll and cannot be modified."
              );
              return;
            }
            const changes: PayrollChangeLogEntry[] = [];
            if (targetOt.overtimeHours !== otHours) {
              changes.push({
                timestamp: formatLogbookDateNow(),
                field: "overtimeHours",
                previousValue: `${targetOt.overtimeHours}h (${formatPeso(
                  targetOt.overtimePay,
                  true
                )})`,
                updatedValue: `${otHours}h (${formatPeso(calcPay, true)})`,
                note: reason || "Owner correction",
                editedBy: currentActorName(),
              });
            }
            if (targetOt.approvalStatus !== approvalStatus) {
              changes.push({
                timestamp: formatLogbookDateNow(),
                field: "approvalStatus",
                previousValue: targetOt.approvalStatus,
                updatedValue: approvalStatus,
                note: reason || "Owner status update",
                editedBy: currentActorName(),
              });
            }
            targetOt.overtimeDate = otDate;
            targetOt.overtimeHours = otHours;
            targetOt.hourlyRate = OVERTIME_HOURLY_RATE;
            targetOt.overtimePay = calcPay;
            targetOt.approvalStatus = approvalStatus;
            targetOt.approvedAt =
              approvalStatus === "Approved"
                ? targetOt.approvedAt || formatLogbookDateNow()
                : undefined;
            targetOt.reason = reason;
            targetOt.updatedAt = formatLogbookDateNow();
            if (changes.length > 0) {
              targetOt.editHistory = [...(targetOt.editHistory || []), ...changes];
            }
            syncOvertimeToCoveringPayroll(targetOt);
            appendAuditLog(
              ctx.state,
              "Staff Overtime",
              `Updated overtime ${targetOt.id} for ${stf?.fullName || staffId}: ${otHours}h = ${formatPeso(
                calcPay,
                true
              )} (${approvalStatus}).`,
              { actionType: "staff_admin", staffMemberId: staffId, recordAffected: targetOt.id }
            );
          }
          ctx.showToast(
            approvalStatus === "Approved"
              ? `Updated overtime — ${formatPeso(calcPay, true)} immediately reflected in Monthly Salary Earned.`
              : `Updated overtime (${approvalStatus}) — excluded from Monthly Salary Earned.`
          );
        } else {
          const otCode = generateNextOvertimeCode(ctx.state.staffOvertimeRecords);
          const matchedAtt = ctx.state.staffAttendance.find(
            (a) => a.staffMemberId === staffId && a.attendanceDate === otDate
          );
          const newOt: StaffOvertimeRecord = {
            id: otCode,
            staffMemberId: staffId,
            attendanceId: matchedAtt?.dbId,
            overtimeDate: otDate,
            overtimeHours: otHours,
            hourlyRate: OVERTIME_HOURLY_RATE,
            overtimePay: calcPay,
            approvalStatus,
            approvedAt:
              approvalStatus === "Approved" ? formatLogbookDateNow() : undefined,
            reason,
            editHistory: [
              {
                timestamp: formatLogbookDateNow(),
                field: "created",
                previousValue: "—",
                updatedValue: `${otHours}h (${formatPeso(calcPay, true)}) • ${approvalStatus}`,
                note: reason || "Initial overtime record",
                editedBy: currentActorName(),
              },
            ],
            updatedAt: formatLogbookDateNow(),
          };
          ctx.state.staffOvertimeRecords.unshift(newOt);
          syncOvertimeToCoveringPayroll(newOt);
          appendAuditLog(
            ctx.state,
            "Staff Overtime",
            `Recorded overtime ${otCode} for ${stf?.fullName || staffId} on ${otDate}: ${otHours}h = ${formatPeso(
              calcPay,
              true
            )} (${approvalStatus}).`,
            { actionType: "staff_admin", staffMemberId: staffId, recordAffected: otCode }
          );
          ctx.showToast(
            approvalStatus === "Approved"
              ? `Overtime recorded & approved — ${formatPeso(calcPay, true)} immediately added to Monthly Salary Earned.`
              : `Overtime recorded (${otHours}h = ${formatPeso(calcPay, true)}, ${approvalStatus}).`
          );
        }

        otModalOpen = false;
        editingOtId = null;
        ctx.refreshAll();
      } finally {
        isSubmittingOt = false;
      }
      return;
    }

    // ---------------- SUBMIT 3: CALCULATE & SAVE WEEKLY PAYROLL ----------------
    if (form.id === "weeklyPayrollForm") {
      event.preventDefault();
      if (isSubmittingPayroll) return;

      const existing = editingPayrollRecordId
        ? ctx.state.staffSalaryRecords.find((r) => r.id === editingPayrollRecordId)
        : undefined;
      const targetStaffId = existing?.staffMemberId || wpStaffId;
      const staff = ctx.state.staffMembers.find((s) => s.id === targetStaffId);
      if (!staff) {
        ctx.showToast("Please select a valid staff member.");
        return;
      }

      if (!existing && isFutureIsoDate(wpWeekRefDate)) {
        wpWeekRefDate = getTodayIsoDate();
        ctx.showToast("Payroll week reference date cannot be in the future.");
        render();
        return;
      }

      const weekRange =
        existing?.periodStart && existing?.periodEnd
          ? {
              periodStart: existing.periodStart,
              periodEnd: existing.periodEnd,
              periodLabel: `${existing.periodStart} to ${existing.periodEnd}`,
              attributionMonth: existing.periodEnd.slice(0, 7),
              spansTwoMonths:
                existing.periodStart.slice(0, 7) !== existing.periodEnd.slice(0, 7),
            }
          : getPayrollWeekRange(wpWeekRefDate);

      // Duplicate weekly payroll safeguard
      const dupWeek = ctx.state.staffSalaryRecords.find(
        (r) =>
          r.staffMemberId === staff.id &&
          r.salaryPeriod === "Weekly" &&
          r.periodStart === weekRange.periodStart &&
          r.periodEnd === weekRange.periodEnd &&
          r.id !== existing?.id
      );
      if (dupWeek) {
        ctx.showToast(
          `Weekly payroll ${dupWeek.id} already exists for ${staff.fullName} (${weekRange.periodLabel}). Use Review on that record instead.`
        );
        return;
      }

      const preview = computeWeeklyPayrollPreview({
        staff,
        attendance: ctx.state.staffAttendance,
        overtimeRecords: ctx.state.staffOvertimeRecords,
        periodStart: weekRange.periodStart,
        periodEnd: weekRange.periodEnd,
        adjustments: wpAdjustments,
        allowPaidAbsence: wpAllowPaidAbsence,
        existingRecordId: existing?.id,
      });

      if (existing && preview.totalWeeklySalary < existing.amountPaid) {
        ctx.showToast(
          `Recalculated total (${formatPeso(
            preview.totalWeeklySalary,
            true
          )}) cannot be lower than already paid (${formatPeso(
            existing.amountPaid,
            true
          )}).`
        );
        return;
      }

      isSubmittingPayroll = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: existing ? "Save Reviewed Weekly Payroll" : "Save Weekly Payroll",
          message: `${staff.fullName} (${preview.periodLabel}): Regular ${formatPeso(
            preview.regularSalary,
            true
          )} + Approved OT ${preview.approvedOvertimeHours}h (${formatPeso(
            preview.approvedOvertimePay,
            true
          )}) + Adjustments ${formatPeso(
            preview.adjustments,
            true
          )} = ${formatPeso(preview.totalWeeklySalary, true)}. Save payroll record?`,
          confirmLabel: "Save Weekly Payroll",
        });
        if (!confirmed) return;

        // If connected to Supabase, flush latest staff/attendance/overtime first,
        // then invoke authoritative PostgreSQL calculate_and_save_weekly_payroll RPC!
        let savedRecordCode = existing?.id || generateNextSalaryRecordId(ctx.state.staffSalaryRecords);
        let savedDbId = existing?.dbId;

        if (isSupabaseConfigured()) {
          const ownerId = getOwnerSession()?.userId;
          if (!ownerId || !hasCompletedSupabaseHydration(ownerId)) {
            ctx.showToast(
              "Cannot save payroll until the latest Supabase data has loaded. Please retry.",
              "error"
            );
            return;
          }
          await flushSupabaseStateSync(ownerId, ctx.state);
          if (isUuid(staff.dbId)) {
            const rpcRes = await calculateAndSaveWeeklyPayrollInSupabase({
              staffMemberId: staff.dbId,
              periodStart: preview.periodStart,
              periodEnd: preview.periodEnd,
              adjustments: preview.adjustments,
              allowPaidAbsence: wpAllowPaidAbsence,
              notes: wpNotes,
              finalize: false,
            });
            if (!rpcRes.success || !rpcRes.data) {
              ctx.showToast(
                rpcRes.error || "Unable to save weekly payroll in database."
              );
              return;
            }
            savedRecordCode = rpcRes.data.recordCode;
            savedDbId = rpcRes.data.recordId;
          }
        }

        if (existing) {
          const prevEarned = existing.totalEarned;
          existing.dbId = savedDbId || existing.dbId;
          existing.salaryRate = preview.salaryRate;
          existing.payBasis = preview.payBasis;
          existing.periodStart = preview.periodStart;
          existing.periodEnd = preview.periodEnd;
          existing.attributionMonth = preview.attributionMonth;
          existing.periodLabel = preview.periodLabel;
          existing.unitsWorked = Math.max(
            0.5,
            preview.payBasis === "Hourly Rate"
              ? preview.loggedHours || 1
              : preview.payBasis === "Fixed Weekly"
                ? 1
                : preview.paidDayUnits || 1
          );
          existing.presentDays = preview.paidDayUnits;
          existing.absentDays = preview.absentDays;
          existing.regularSalary = preview.regularSalary;
          existing.overtimeHours = preview.approvedOvertimeHours;
          existing.overtimePay = preview.approvedOvertimePay;
          existing.adjustments = preview.adjustments;
          existing.allowPaidAbsence = wpAllowPaidAbsence;
          existing.totalEarned = preview.totalWeeklySalary;
          existing.notes = wpNotes;
          existing.updatedAt = formatLogbookDateNow();
          existing.editHistory = [
            ...(existing.editHistory || []),
            {
              timestamp: formatLogbookDateNow(),
              field: "weeklyPayroll",
              previousValue: formatPeso(prevEarned, true),
              updatedValue: formatPeso(preview.totalWeeklySalary, true),
              note: wpNotes || "Owner reviewed weekly payroll",
              editedBy: currentActorName(),
            },
          ];
          recalcSalaryRecordFromPayments(existing);
        } else {
          const newRec: StaffSalaryRecord = {
            id: savedRecordCode,
            dbId: savedDbId,
            staffMemberId: staff.id,
            salaryRate: preview.salaryRate,
            salaryPeriod: "Weekly",
            payBasis: preview.payBasis,
            periodStart: preview.periodStart,
            periodEnd: preview.periodEnd,
            attributionMonth: preview.attributionMonth,
            periodLabel: preview.periodLabel,
            unitsWorked: Math.max(
              0.5,
              preview.payBasis === "Hourly Rate"
                ? preview.loggedHours || 1
                : preview.payBasis === "Fixed Weekly"
                  ? 1
                  : preview.paidDayUnits || 1
            ),
            presentDays: preview.paidDayUnits,
            absentDays: preview.absentDays,
            regularSalary: preview.regularSalary,
            overtimeHours: preview.approvedOvertimeHours,
            overtimePay: preview.approvedOvertimePay,
            adjustments: preview.adjustments,
            allowPaidAbsence: wpAllowPaidAbsence,
            isFinalized: false,
            editHistory: [
              {
                timestamp: formatLogbookDateNow(),
                field: "created",
                previousValue: "—",
                updatedValue: formatPeso(preview.totalWeeklySalary, true),
                note: wpNotes || "Calculated weekly payroll",
                editedBy: currentActorName(),
              },
            ],
            totalEarned: preview.totalWeeklySalary,
            amountPaid: 0,
            remainingBalance: preview.totalWeeklySalary,
            status: "Unpaid",
            notes: wpNotes,
            updatedAt: formatLogbookDateNow(),
          };
          ctx.state.staffSalaryRecords.unshift(newRec);
        }

        // Link approved overtime records included in this week to prevent double-counting
        const includedSet = new Set(preview.includedOvertimeIds);
        ctx.state.staffOvertimeRecords.forEach((ot) => {
          if (includedSet.has(ot.id)) {
            ot.salaryRecordId = savedRecordCode;
          }
        });

        selectedMonthKey = preview.attributionMonth;
        activePanel = "payroll-salary";
        appendAuditLog(
          ctx.state,
          "Staff Payroll",
          `Saved weekly payroll ${savedRecordCode} for ${staff.fullName} (${preview.periodLabel}): ${formatPeso(
            preview.totalWeeklySalary,
            true
          )}.`,
          { actionType: "staff_admin", staffMemberId: staff.id, recordAffected: savedRecordCode }
        );

        wpModalOpen = false;
        editingPayrollRecordId = null;
        ctx.refreshAll();
        ctx.showToast(
          `Weekly payroll ${savedRecordCode} saved (${formatPeso(
            preview.totalWeeklySalary,
            true
          )}).`
        );
      } finally {
        isSubmittingPayroll = false;
      }
      return;
    }

    // ---------------- SUBMIT 4: SOURCE-LINKED STAFF PAYMENT ----------------
    if (form.id === "salaryPaymentForm" && paySalaryRecordId) {
      event.preventDefault();
      if (isSubmittingPayment) return;

      const rec = ctx.state.staffSalaryRecords.find(
        (r) => r.id === paySalaryRecordId
      );
      if (!rec || !paySalaryCategory) return;
      recalcSalaryRecordFromPayments(rec);

      const attendance = payAttendanceRecordId
        ? ctx.state.staffAttendance.find(
            (record) => record.id === payAttendanceRecordId
          )
        : undefined;
      const overtime = payOvertimeRecordId
        ? ctx.state.staffOvertimeRecords.find(
            (record) => record.id === payOvertimeRecordId
          )
        : undefined;
      if (
        (paySalaryCategory === "Daily Rate" && !attendance) ||
        (paySalaryCategory === "Overtime" && !overtime)
      ) {
        ctx.showToast("The source attendance or overtime record is no longer available.");
        return;
      }

      const stf = ctx.state.staffMembers.find((s) => s.id === rec.staffMemberId);
      if (!stf) return;
      if (
        paySalaryCategory === "Daily Rate" &&
        attendance &&
        (hasAttendancePayment(attendance) ||
          !["Present", "Late", "Half Day"].includes(attendance.status))
      ) {
        ctx.showToast("This attendance record is no longer eligible for payment.");
        return;
      }
      if (
        paySalaryCategory === "Overtime" &&
        overtime &&
        (overtime.approvalStatus !== "Approved" ||
          hasOvertimePayment(overtime) ||
          isOvertimeLockedByPaidPayroll(overtime))
      ) {
        ctx.showToast("This overtime record is no longer eligible for payment.");
        return;
      }

      const payProfile = {
        ...stf,
        payBasis: rec.payBasis || stf.payBasis,
        salaryPeriod: rec.salaryPeriod,
        salaryRate: rec.salaryRate,
      };
      const amount =
        paySalaryCategory === "Daily Rate" && attendance
          ? computeDailyAttendanceEarnings(payProfile, attendance)
          : roundCurrency(overtime?.overtimePay || 0);
      const amountInput = document.getElementById(
        "salPayAmountInput"
      ) as HTMLInputElement | null;
      const amountShown = roundCurrency(Number(amountInput?.value) || 0);
      if (amount <= 0 || amountShown !== amount) {
        ctx.showToast("The source payment amount changed. Close and reopen the preview.");
        return;
      }
      const paymentDate =
        (
          document.getElementById("salPayDateInput") as HTMLInputElement | null
        )?.value || getTodayIsoDate();
      const paymentMethod = ((
        document.getElementById("salPayMethodSelect") as HTMLSelectElement | null
      )?.value || "Cash") as PaymentMethod;
      const notes =
        (
          document.getElementById("salPayNotesInput") as HTMLInputElement | null
        )?.value.trim() || "";

      if (isFutureIsoDate(paymentDate)) {
        const payDateEl = document.getElementById("salPayDateInput");
        payDateEl?.classList.remove("input-valid");
        payDateEl?.classList.add("input-error");
        ctx.showToast("Salary payment date cannot be in the future.");
        return;
      }
      const categoryTotal =
        paySalaryCategory === "Overtime"
          ? rec.overtimePay || 0
          : rec.regularSalary || 0;
      const categoryPaid =
        paySalaryCategory === "Overtime"
          ? rec.overtimePaid || 0
          : rec.dailyPaid || 0;
      const categoryRemaining =
        Math.max(0, roundCurrency(categoryTotal - categoryPaid));
      if (
        amount > categoryRemaining ||
        amount > rec.remainingBalance ||
        rec.isFinalized ||
        rec.status === "Paid"
      ) {
        ctx.showToast(
          `This source payment exceeds the outstanding ${paySalaryCategory} balance.`
        );
        return;
      }

      const attendanceSourceId = attendance?.dbId || attendance?.id;
      const overtimeSourceId = overtime?.dbId || overtime?.id;
      const idempotencyKey =
        paySalaryCategory === "Daily Rate"
          ? `spay_att_${attendanceSourceId}`
          : `spay_ot_${overtimeSourceId}`;
      const sourceLabel =
        paySalaryCategory === "Daily Rate" && attendance
          ? `${attendance.attendanceDate} • ${attendance.status}`
          : overtime
            ? `${overtime.id} • ${overtime.overtimeHours} hr × ₱${OVERTIME_HOURLY_RATE}/hr`
            : "";
      const previousBalance = rec.remainingBalance;
      const newBalance = Math.max(0, roundCurrency(previousBalance - amount));

      isSubmittingPayment = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: paySalaryCategory === "Overtime" ? "Confirm Overtime Payment" : "Confirm Daily Salary Payment",
          message: `Payment Category: ${paySalaryCategory || "Salary"}\nRecipient: ${
            stf?.fullName || rec.staffMemberId
          }\nSource: ${sourceLabel}\nPayment: ${formatPeso(amount, true)} (${paymentMethod})\nPrevious Outstanding Balance: ${formatPeso(
            previousBalance,
            true
          )}\nConfirmed Payment Deduction: −${formatPeso(amount, true)}\nNew Remaining Balance: ${formatPeso(
            newBalance,
            true
          )}\nPeriod: ${rec.periodLabel}\nPayment Date: ${paymentDate}`,
          confirmLabel: paySalaryCategory === "Overtime" ? "Pay Overtime" : "Pay Daily Salary",
        });
        if (!confirmed) return;

        let payCode = generateNextSalaryPaymentId(ctx.state.staffSalaryPayments);
        let remainingAfter = newBalance;
        let totalAmountPaid = roundCurrency(rec.amountPaid + amount);
        let savedStatus = computeSalaryStatus(rec.totalEarned, totalAmountPaid);

        if (isSupabaseConfigured()) {
          let sourceRecordId =
            paySalaryCategory === "Daily Rate"
              ? attendance?.dbId
              : overtime?.dbId;
          if (!isUuid(rec.dbId) || !isUuid(sourceRecordId)) {
            const ownerId = getOwnerSession()?.userId;
            if (ownerId) await flushSupabaseStateSync(ownerId, ctx.state);
            sourceRecordId =
              paySalaryCategory === "Daily Rate"
                ? attendance?.dbId
                : overtime?.dbId;
          }
          if (!isUuid(rec.dbId) || !isUuid(sourceRecordId)) {
            ctx.showToast("The payroll source is not synchronized to Supabase yet. Retry after sync completes.");
            return;
          }
          const rpcRes = await recordStaffSalaryPaymentCategoryInSupabase({
            salaryRecordId: rec.dbId,
            paymentCategory: paySalaryCategory,
            expectedAmount: amount,
            attendanceRecordId:
              paySalaryCategory === "Daily Rate" ? sourceRecordId : undefined,
            overtimeRecordId:
              paySalaryCategory === "Overtime" ? sourceRecordId : undefined,
            paymentDate,
            paymentMethod,
            notes,
            idempotencyKey,
          });
          if (!rpcRes.success || !rpcRes.data) {
            ctx.showToast(
              rpcRes.error || "Unable to record salary payment in database."
            );
            return;
          }
          if (rpcRes.data.duplicate) {
            ctx.showToast("This attendance or overtime record has already been paid; no duplicate was created.");
            paySalaryRecordId = null;
            paySalaryCategory = null;
            payAttendanceRecordId = null;
            payOvertimeRecordId = null;
            ctx.refreshAll();
            return;
          }
          payCode = rpcRes.data.paymentCode;
          remainingAfter = rpcRes.data.remainingBalance;
          totalAmountPaid = rpcRes.data.totalAmountPaid;
          savedStatus =
            rpcRes.data.status === "Paid"
              ? "Paid"
              : rpcRes.data.status === "Unpaid"
                ? "Unpaid"
                : "Partially Paid";
        }

        const newPayment: StaffSalaryPayment = {
          id: payCode,
          salaryRecordId: rec.id,
          staffMemberId: rec.staffMemberId,
          salaryPeriod: rec.salaryPeriod,
          periodLabel: rec.periodLabel,
          amountPaid: amount,
          remainingAfter,
          paymentDate,
          paymentMethod,
          notes,
          referenceNote: notes,
          paymentCategory: paySalaryCategory,
          attendanceRecordId:
            paySalaryCategory === "Daily Rate"
              ? attendance?.dbId || attendance?.id
              : undefined,
          overtimeRecordId:
            paySalaryCategory === "Overtime"
              ? overtime?.dbId || overtime?.id
              : undefined,
          idempotencyKey,
          recordedAt: formatLogbookDateNow(),
        };

        ctx.state.staffSalaryPayments.unshift(newPayment);
        if (paySalaryCategory === "Overtime") {
          rec.overtimePaid = roundCurrency((rec.overtimePaid || 0) + amount);
        } else {
          rec.dailyPaid = roundCurrency((rec.dailyPaid || 0) + amount);
        }
        rec.amountPaid = totalAmountPaid;
        rec.remainingBalance = remainingAfter;
        rec.status = savedStatus;
        rec.isFinalized = savedStatus === "Paid";
        rec.lastPaymentDate = paymentDate;
        rec.updatedAt = formatLogbookDateNow();

        appendAuditLog(
          ctx.state,
          "Staff Payroll",
          `Recorded salary payment ${payCode} of ${formatPeso(
            amount,
            true
          )} (${paymentMethod}) for ${stf?.fullName || rec.staffMemberId}. Remaining: ${formatPeso(
            rec.remainingBalance,
            true
          )} (${formatSalaryStatusDisplay(rec.status)}).`,
          {
            actionType: "payment",
            staffMemberId: rec.staffMemberId,
            recordAffected: payCode,
            updatedValue: formatPeso(amount, true),
          }
        );

        paySalaryRecordId = null;
        paySalaryCategory = null;
        payAttendanceRecordId = null;
        payOvertimeRecordId = null;
        ctx.refreshAll();
        ctx.showToast(
          `Paid ${formatPeso(amount, true)}. Remaining balance: ${formatPeso(
            rec.remainingBalance,
            true
          )} (${formatSalaryStatusDisplay(rec.status)}).`
        );
      } finally {
        isSubmittingPayment = false;
      }
    }
  });

  render();
  return { render };
}
