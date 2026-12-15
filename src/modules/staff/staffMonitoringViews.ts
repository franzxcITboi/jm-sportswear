// ============================================================================
// JM MAKER SPORTSWEAR — TWO-PANEL STAFF MONITORING & PAYROLL VIEW BUILDERS
// Clean, pure HTML template renderers for:
//   - Top KPI Strip & Two-Panel Navigation Bar
//   - Panel 1: Staff Management & Attendance (Staff Overview, Inline Profile,
//     Daily Attendance Marking, Overtime ₱100/hr Recording & Approval, Attendance History)
//   - Panel 2: Payroll & Salary Monitoring (Month/Year Selector, Overall All-Staff
//     Monthly Summary & Real Expense Chart, Weekly Payroll Records, Per-Staff Monthly
//     Summary, Salary Payment History)
//   - Modals: Add/Edit Staff (with Age, Complete PH Address, Contact, Date Registered),
//     Record/Edit Overtime, Weekly Payroll Calculator, Record Payment, Change History
// ============================================================================

import { DEFAULT_STAFF_DAILY_RATE } from "../../config/constants";
import type {
  OverallMonthlyPayrollSummary,
  WeeklyPayrollPreview,
} from "../../utils/calculations";
import {
  buildMonthlyPayrollExpenseSeries,
  computeDailyAttendanceEarnings,
  computeOvertimePay,
  formatSalaryStatusDisplay,
  getSalaryRecordAttributionMonth,
  OVERTIME_HOURLY_RATE,
  resolveEffectiveStaffRate,
} from "../../utils/calculations";
import { renderBarChartSvg } from "../../utils/charts";
import { escapeHtml } from "../../utils/dom";
import { formatPeso, getTodayIsoDate } from "../../utils/formatters";
import {
  renderPesoPaymentIcon,
  renderSearchBoxHtml,
  renderStaffProfileIcon,
} from "../../utils/icons";
import { renderInfoTip } from "../../utils/infoTip";
import { PH_MOBILE_EXAMPLE } from "../../utils/phoneValidation";
import type {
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

export type StaffMainPanel = "staff-attendance" | "payroll-salary";

export const ATTENDANCE_STATUSES: StaffAttendanceStatus[] = [
  "Present",
  "Late",
  "Half Day",
  "Absent",
  "On Leave",
];

export const PAY_BASES: StaffPayBasis[] = [
  "Daily Rate",
  "Fixed Weekly",
  "Hourly Rate",
];

const MONTH_OPTIONS = [
  { value: "01", label: "January" },
  { value: "02", label: "February" },
  { value: "03", label: "March" },
  { value: "04", label: "April" },
  { value: "05", label: "May" },
  { value: "06", label: "June" },
  { value: "07", label: "July" },
  { value: "08", label: "August" },
  { value: "09", label: "September" },
  { value: "10", label: "October" },
  { value: "11", label: "November" },
  { value: "12", label: "December" },
];

export function formatMonthKeyLabel(monthKey: string): string {
  const [y, m] = String(monthKey || "").split("-");
  const found = MONTH_OPTIONS.find((opt) => opt.value === m);
  return found ? `${found.label} ${y}` : monthKey;
}

export function getAttendancePillClass(status: StaffAttendanceStatus): string {
  switch (status) {
    case "Present":
      return "status-available";
    case "Late":
    case "Half Day":
      return "status-low-warn";
    case "Absent":
      return "status-out";
    case "On Leave":
      return "status-pending";
  }
}

export function getSalaryStatusPillClass(status: StaffSalaryStatus): string {
  if (status === "Paid") return "status-available";
  if (status === "Partially Paid") return "status-pending";
  return "status-out";
}

export function getOvertimePillClass(status: StaffOvertimeStatus): string {
  if (status === "Approved") return "status-available";
  if (status === "Rejected") return "status-out";
  return "status-pending";
}

export interface StaffViewRenderInput {
  activePanel: StaffMainPanel;
  selectedDate: string;
  selectedMonthKey: string; // YYYY-MM
  selectedWeekStart: string; // YYYY-MM-DD
  selectedWeekEnd: string; // YYYY-MM-DD
  selectedStaffId: string;
  showAttendanceHistory: boolean;
  // Filters
  historyStatusFilter: "ALL" | StaffAttendanceStatus;
  historyStaffFilter: string;
  searchQuery: string;
  otStatusFilter: "ALL" | StaffOvertimeStatus;
  otStaffFilter: string;
  salaryStatusFilter: "ALL" | StaffSalaryStatus;
  salaryStaffFilter: string;
  salaryHistoryStaffFilter: string;
  // Domain lists
  staffList: StaffMember[];
  attendanceAll: StaffAttendanceRecord[];
  overtimeAll: StaffOvertimeRecord[];
  salaryRecords: StaffSalaryRecord[];
  salaryPayments: StaffSalaryPayment[];
  monthlySummary: OverallMonthlyPayrollSummary;
  // Modal HTML fragments
  modalsHtml: string;
}

export function renderStaffMonitoringPageHtml(input: StaffViewRenderInput): string {
  const {
    activePanel,
    selectedDate,
    selectedMonthKey,
    selectedWeekStart,
    selectedWeekEnd,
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
  } = input;

  const activeStaff = staffList.filter((s) => s.accountStatus === "Active");
  const staffMap = new Map(staffList.map((s) => [s.id, s]));
  const monthLabel = formatMonthKeyLabel(selectedMonthKey);

  const todayAtt = attendanceAll.filter((a) => a.attendanceDate === selectedDate);
  const presentToday = todayAtt.filter(
    (a) => a.status === "Present" || a.status === "Late"
  ).length;
  const pendingOtCount = overtimeAll.filter(
    (o) => o.approvalStatus === "Pending"
  ).length;

  // ---------------- TOP KPI STRIP ----------------
  const topKpisHtml = `
    <div class="kpi-strip compact-kpi-strip">
      <div class="kpi-box kpi-box-with-icon">
        ${renderStaffProfileIcon("slate")}
        <div class="kpi-box-body">
          <span class="kpi-label">Active Staff</span>
          <strong class="kpi-val">${activeStaff.length} <small style="font-family:var(--font-body);font-size:0.74rem;font-weight:600;color:var(--text-muted);">/ ${staffList.length} total</small></strong>
        </div>
      </div>
      <div class="kpi-box kpi-box-with-icon">
        ${renderStaffProfileIcon("green")}
        <div class="kpi-box-body">
          <span class="kpi-label">Present (${escapeHtml(selectedDate)})</span>
          <strong class="kpi-val kpi-green">${presentToday}</strong>
        </div>
      </div>
      <div class="kpi-box kpi-box-with-icon">
        ${renderPesoPaymentIcon("slate")}
        <div class="kpi-box-body">
          <span class="kpi-label">Monthly Salary Earned (${escapeHtml(monthLabel)})</span>
          <strong class="kpi-val">${formatPeso(monthlySummary.totalSalaryEarned, true)}</strong>
        </div>
      </div>
      <div class="kpi-box kpi-box-with-icon">
        ${renderPesoPaymentIcon(monthlySummary.totalRemainingUnpaid > 0 ? "amber" : "green")}
        <div class="kpi-box-body">
          <span class="kpi-label">Remaining Unpaid (${escapeHtml(monthLabel)})</span>
          <strong class="kpi-val ${
            monthlySummary.totalRemainingUnpaid > 0 ? "kpi-red" : "kpi-green"
          }">${formatPeso(monthlySummary.totalRemainingUnpaid, true)}</strong>
        </div>
      </div>
    </div>
  `;

  // ---------------- TWO-PANEL NAVIGATION SWITCHER ----------------
  const panelNavHtml = `
    <nav class="staff-panel-nav" role="tablist" aria-label="Staff Monitoring Panels">
      <button
        type="button"
        role="tab"
        id="staffPanelTab1"
        aria-selected="${activePanel === "staff-attendance" ? "true" : "false"}"
        class="staff-panel-tab ${activePanel === "staff-attendance" ? "active" : ""}"
        data-staff-panel="staff-attendance"
      >
        <span>1. Staff Management &amp; Attendance</span>
        ${
          pendingOtCount > 0
            ? `<span class="sidebar-badge" style="background:#fff;color:var(--brand-red);">${pendingOtCount} OT</span>`
            : `<span class="staff-panel-tab-sub">Profiles &bull; Attendance &bull; Overtime</span>`
        }
      </button>
      <button
        type="button"
        role="tab"
        id="staffPanelTab2"
        aria-selected="${activePanel === "payroll-salary" ? "true" : "false"}"
        class="staff-panel-tab ${activePanel === "payroll-salary" ? "active" : ""}"
        data-staff-panel="payroll-salary"
      >
        <span>2. Payroll &amp; Salary Monitoring</span>
        <span class="staff-panel-tab-sub">Weekly Payroll &bull; Monthly Totals &bull; History</span>
      </button>
    </nav>
  `;

  // ---------------- PANEL 1: STAFF MANAGEMENT & ATTENDANCE ----------------
  const monthAttByStaff = new Map<string, { present: number; absent: number }>();
  for (const a of attendanceAll) {
    if (!a.attendanceDate.startsWith(selectedMonthKey)) continue;
    const entry = monthAttByStaff.get(a.staffMemberId) || { present: 0, absent: 0 };
    if (a.status === "Present" || a.status === "Late") entry.present += 1;
    else if (a.status === "Half Day") entry.present += 0.5;
    else if (a.status === "Absent") entry.absent += 1;
    monthAttByStaff.set(a.staffMemberId, entry);
  }

  const monthOtByStaff = new Map<string, { approvedHrs: number; approvedPay: number }>();
  for (const ot of overtimeAll) {
    if (!ot.overtimeDate.startsWith(selectedMonthKey)) continue;
    if (ot.approvalStatus !== "Approved") continue;
    const entry = monthOtByStaff.get(ot.staffMemberId) || {
      approvedHrs: 0,
      approvedPay: 0,
    };
    entry.approvedHrs += ot.overtimeHours;
    entry.approvedPay += ot.overtimePay;
    monthOtByStaff.set(ot.staffMemberId, entry);
  }

  const monthlyPerStaffMap = new Map(
    monthlySummary.perStaff.map((r) => [r.staffMemberId, r])
  );

  const staffOverviewRows =
    staffList.length > 0
      ? staffList
          .map((s) => {
            const attStat = monthAttByStaff.get(s.id) || { present: 0, absent: 0 };
            const otStat = monthOtByStaff.get(s.id) || {
              approvedHrs: 0,
              approvedPay: 0,
            };
            const mRow = monthlyPerStaffMap.get(s.id);
            const isSelected = s.id === selectedStaffId;
            const basis =
              s.payBasis ||
              (s.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");

            return `<tr class="${isSelected ? "staff-row-selected" : ""}">
              <td class="stf-col-member">
                <div class="staff-member-cell">
                  ${renderStaffProfileIcon(s.accountStatus === "Active" ? "red" : "slate", "sm")}
                  <div class="staff-member-info">
                    <div class="staff-name-line">
                      <strong>${escapeHtml(s.fullName)}</strong>
                      <span class="status-pill ${
                        s.accountStatus === "Active" ? "status-available" : "status-out"
                      }" style="font-size:0.67rem;padding:2px 7px;">${escapeHtml(
              s.accountStatus
            )}</span>
                    </div>
                    <div class="staff-sub-meta">${escapeHtml(
                      s.staffCode
                    )} &bull; ${escapeHtml(s.positionTitle)}${
              s.age ? ` &bull; Age ${s.age}` : ""
            }</div>
                  </div>
                </div>
              </td>
              <td class="stf-col-contact">
                <div class="staff-contact-num">${escapeHtml(s.contactNumber) || "&mdash;"}</div>
                <div class="staff-sub-meta">${escapeHtml(s.address || "No address on file")}</div>
              </td>
              <td class="stf-col-pay">
                <strong>${formatPeso(resolveEffectiveStaffRate(s), true)}</strong>
                <div class="staff-sub-meta">${escapeHtml(basis)}</div>
                ${
                  otStat.approvedHrs > 0
                    ? `<div class="staff-ot-meta">+${otStat.approvedHrs}h OT (${formatPeso(
                        otStat.approvedPay,
                        true
                      )})</div>`
                    : ""
                }
              </td>
              <td class="stf-col-att">
                <span style="color:var(--green-text);font-weight:700;">${attStat.present}d Present</span>
                <div class="staff-sub-meta" style="color:${
                  attStat.absent > 0 ? "var(--brand-red)" : "var(--text-muted)"
                };">${attStat.absent} Absent</div>
              </td>
              <td class="stf-col-earned">
                <strong>${formatPeso(mRow?.totalEarned || 0, true)}</strong>
                <div style="margin-top:2px;">${
                  mRow
                    ? `<span class="status-pill ${getSalaryStatusPillClass(
                        mRow.status
                      )}">${escapeHtml(formatSalaryStatusDisplay(mRow.status))}</span>`
                    : `<span class="status-pill status-pending">No Payroll</span>`
                }</div>
              </td>
              <td class="stf-col-actions">
                <div class="staff-action-row">
                  <button type="button" class="btn ${
                    isSelected ? "btn-red" : "btn-light"
                  } btn-sm" data-select-staff-id="${escapeHtml(s.id)}">Profile</button>
                  <button type="button" class="btn btn-light btn-sm" data-edit-staff-id="${escapeHtml(
                    s.id
                  )}">Edit</button>
                  <button type="button" class="btn btn-danger-outline btn-sm" data-del-staff-id="${escapeHtml(
                    s.id
                  )}">Del</button>
                </div>
              </td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:20px;">No staff members registered yet. Click <strong>+ Add Staff</strong> to register your team.</td></tr>`;

  // Inline Selected Staff Profile Card
  const selectedStaff = staffList.find((s) => s.id === selectedStaffId) || staffList[0];
  let selectedProfileHtml = "";
  if (selectedStaff) {
    const selAtt = monthAttByStaff.get(selectedStaff.id) || { present: 0, absent: 0 };
    const selOt = monthOtByStaff.get(selectedStaff.id) || {
      approvedHrs: 0,
      approvedPay: 0,
    };
    const selMonth = monthlyPerStaffMap.get(selectedStaff.id);
    const selBasis =
      selectedStaff.payBasis ||
      (selectedStaff.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");

    selectedProfileHtml = `
      <div class="staff-profile-drawer" id="selectedStaffProfileCard">
        <div class="staff-profile-head">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="font-size:0.98rem;">${escapeHtml(
                selectedStaff.fullName
              )}</strong>
              <span class="module-tag tag-blue">${escapeHtml(
                selectedStaff.staffCode
              )}</span>
              <span class="status-pill ${
                selectedStaff.accountStatus === "Active"
                  ? "status-available"
                  : "status-out"
              }">${escapeHtml(selectedStaff.accountStatus)}</span>
            </div>
            <div style="font-size:0.78rem;color:var(--text-secondary);margin-top:2px;">
              ${escapeHtml(selectedStaff.positionTitle)} &bull; ${escapeHtml(
      selectedStaff.shiftSchedule
    )}
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-light btn-sm" data-open-ot-for-staff="${escapeHtml(
              selectedStaff.id
            )}">+ Record Overtime</button>
            <button type="button" class="btn btn-light btn-sm" data-calc-payroll-staff="${escapeHtml(
              selectedStaff.id
            )}">Calculate Weekly Payroll</button>
            <button type="button" class="btn btn-red btn-sm" data-edit-staff-id="${escapeHtml(
              selectedStaff.id
            )}">Edit Profile</button>
          </div>
        </div>

        <div class="staff-profile-meta-grid">
          <div class="staff-meta-item">
            <span class="staff-meta-label">Age &amp; Registered</span>
            <span class="staff-meta-val">${
              selectedStaff.age ? `${selectedStaff.age} yrs old` : "Not set"
            } &bull; ${escapeHtml(
      selectedStaff.registeredDate || selectedStaff.createdAt.slice(0, 10)
    )}</span>
          </div>
          <div class="staff-meta-item">
            <span class="staff-meta-label">Contact Number</span>
            <span class="staff-meta-val">${
              escapeHtml(selectedStaff.contactNumber) || "&mdash;"
            }</span>
          </div>
          <div class="staff-meta-item">
            <span class="staff-meta-label">Pay Arrangement</span>
            <span class="staff-meta-val">${formatPeso(
              resolveEffectiveStaffRate(selectedStaff),
              true
            )} (${escapeHtml(selBasis)})</span>
          </div>
          <div class="staff-meta-item">
            <span class="staff-meta-label">${escapeHtml(monthLabel)} Summary</span>
            <span class="staff-meta-val">${selAtt.present}d Present &bull; ${
      selAtt.absent
    } Absent</span>
            <div style="font-size:0.73rem;color:var(--text-secondary);margin-top:2px;">
              Reg ${formatPeso(selMonth?.regularSalary || 0, true)} + OT ${
      selOt.approvedHrs
    }h (${formatPeso(selOt.approvedPay, true)}) = <strong>${formatPeso(
      selMonth?.totalEarned || 0,
      true
    )}</strong>
            </div>
          </div>
        </div>

        <div class="staff-meta-item">
          <span class="staff-meta-label">Complete Address</span>
          <span class="staff-meta-val">${
            escapeHtml(selectedStaff.address || "") ||
            '<span style="color:var(--text-muted);font-weight:500;">No address recorded yet &mdash; click Edit Profile to add complete Philippine address.</span>'
          }</span>
        </div>
      </div>
    `;
  }

  // Daily Attendance Table Rows
  const dailyAttRowsHtml =
    activeStaff.length > 0
      ? activeStaff
          .map((staff) => {
            const rec = attendanceAll.find(
              (a) =>
                a.staffMemberId === staff.id && a.attendanceDate === selectedDate
            );
            const payrollRecord = salaryRecords.find(
              (salary) =>
                salary.staffMemberId === staff.id &&
                (!salary.periodStart || selectedDate >= salary.periodStart) &&
                (!salary.periodEnd || selectedDate <= salary.periodEnd)
            );
            const attendanceSourceId = rec?.dbId || rec?.id;
            const attendancePayment = rec
              ? salaryPayments.find(
                  (payment) =>
                    payment.attendanceRecordId === attendanceSourceId ||
                    payment.idempotencyKey === `spay_att_${attendanceSourceId}`
                )
              : undefined;
            const payrollStaff = payrollRecord
              ? {
                  ...staff,
                  payBasis: payrollRecord.payBasis || staff.payBasis,
                  salaryPeriod: payrollRecord.salaryPeriod,
                  salaryRate: payrollRecord.salaryRate,
                }
              : staff;
            const curStatus: StaffAttendanceStatus = rec?.status || "Present";
            const curTimeIn = rec?.timeIn || "08:00";
            const curTimeOut = rec?.timeOut || "17:00";
            const curRemarks = rec?.remarks || "";
            const isMarked = Boolean(rec);
            const dayRateVal = rec
              ? computeDailyAttendanceEarnings(payrollStaff, rec)
              : resolveEffectiveStaffRate(staff);
            const isPayrollLocked = Boolean(
              payrollRecord &&
                (payrollRecord.isFinalized || payrollRecord.status === "Paid")
            );
            const canPayDaily = Boolean(
              rec &&
                !attendancePayment &&
                !isPayrollLocked &&
                payrollRecord &&
                dayRateVal > 0 &&
                dayRateVal <= payrollRecord.remainingBalance &&
                dayRateVal <=
                  (payrollRecord.regularSalary || 0) -
                    (payrollRecord.dailyPaid || 0)
            );
            const attendancePaymentStatus = attendancePayment
              ? `<span class="status-pill status-available">Paid</span>`
              : !rec
                ? `<span class="status-pill status-pending">Not recorded</span>`
                : dayRateVal <= 0
                  ? `<span class="status-pill status-out">Not payable</span>`
                  : `<span class="status-pill status-pending">Unpaid</span>`;

            return `<tr data-att-staff-row="${escapeHtml(staff.id)}">
              <td>
                <strong>${escapeHtml(staff.fullName)}</strong>
                <div style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(
                  staff.staffCode
                )} &bull; ${escapeHtml(staff.positionTitle)}</div>
              </td>
              <td>
                <select class="toolbar-input att-status-sel" data-att-status="${escapeHtml(
                  staff.id
                )}" style="width:130px;min-width:120px;padding:6px 8px;" ${
                  attendancePayment ? "disabled" : ""
                }>
                  ${ATTENDANCE_STATUSES.map(
                    (st) =>
                      `<option value="${st}" ${
                        curStatus === st ? "selected" : ""
                      }>${st}</option>`
                  ).join("")}
                </select>
              </td>
              <td>
                ${
                  isMarked
                    ? `<span class="status-pill ${
                        dayRateVal > 0 ? "status-available" : "status-out"
                      }">${formatPeso(dayRateVal, true)}</span>`
                    : `<span class="status-pill status-pending" title="Click Mark or select status to record">${formatPeso(
                        dayRateVal,
                        true
                      )}/day</span>`
                }
              </td>
              <td><input type="time" class="toolbar-input" data-att-in="${escapeHtml(
                staff.id
              )}" value="${escapeHtml(curTimeIn)}" style="width:128px;min-width:120px;padding:6px 8px;" ${
                attendancePayment ? "disabled" : ""
              } /></td>
              <td><input type="time" class="toolbar-input" data-att-out="${escapeHtml(
                staff.id
              )}" value="${escapeHtml(curTimeOut)}" style="width:128px;min-width:120px;padding:6px 8px;" ${
                attendancePayment ? "disabled" : ""
              } /></td>
              <td><input type="text" class="toolbar-input" data-att-remarks="${escapeHtml(
                staff.id
              )}" value="${escapeHtml(
              curRemarks
            )}" placeholder="Optional note..." style="width:100%;min-width:160px;padding:6px 10px;" ${
              attendancePayment ? "disabled" : ""
            } /></td>
              <td>
                <button type="button" class="btn ${
                  isMarked ? "btn-light" : "btn-red"
                } btn-sm" data-save-att-id="${escapeHtml(staff.id)}" ${
                  attendancePayment ? "disabled title=\"Attendance cannot be changed after payment.\"" : ""
                }>
                  ${isMarked ? "Update" : "Mark"}
                </button>
              </td>
              <td>
                ${attendancePaymentStatus}
                ${
                  canPayDaily
                    ? `<button type="button" class="btn btn-sm" style="margin-top:5px;background:var(--green-text);border-color:var(--green-text);color:#fff;" data-pay-attendance-id="${escapeHtml(
                        rec!.id
                      )}">Pay Daily Salary</button>`
                    : ""
                }
              </td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:16px;">No active staff registered yet.</td></tr>`;

  // Overtime Records Table (₱100/hr)
  const filteredOvertime = overtimeAll
    .filter((ot) => {
      if (otStatusFilter !== "ALL" && ot.approvalStatus !== otStatusFilter) {
        return false;
      }
      if (otStaffFilter !== "ALL" && ot.staffMemberId !== otStaffFilter) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.overtimeDate.localeCompare(a.overtimeDate));

  const overtimeRowsHtml =
    filteredOvertime.length > 0
      ? filteredOvertime
          .slice(0, 50)
          .map((ot) => {
            const stf = staffMap.get(ot.staffMemberId);
            const linkedPayroll = ot.salaryRecordId
              ? salaryRecords.find((r) => r.id === ot.salaryRecordId)
              : salaryRecords.find(
                  (r) =>
                    r.staffMemberId === ot.staffMemberId &&
                    (!r.periodStart || ot.overtimeDate >= r.periodStart) &&
                    (!r.periodEnd || ot.overtimeDate <= r.periodEnd)
                );
            const overtimeSourceId = ot.dbId || ot.id;
            const overtimePayment = salaryPayments.find(
              (payment) =>
                payment.overtimeRecordId === overtimeSourceId ||
                payment.idempotencyKey === `spay_ot_${overtimeSourceId}`
            );
            const overtimeCoveredByPaidPayroll = Boolean(
              ot.salaryRecordId &&
                linkedPayroll &&
                (linkedPayroll.overtimePay || 0) >= ot.overtimePay &&
                ((linkedPayroll.overtimePaid || 0) >=
                  (linkedPayroll.overtimePay || 0) ||
                  linkedPayroll.isFinalized ||
                  linkedPayroll.status === "Paid")
            );
            const isLocked = Boolean(overtimePayment || overtimeCoveredByPaidPayroll);

            return `<tr>
              <td>
                <strong>${escapeHtml(ot.overtimeDate)}</strong>
                <div style="font-size:0.71rem;color:var(--text-muted);">${escapeHtml(
                  ot.id
                )}</div>
              </td>
              <td>
                <strong>${escapeHtml(stf?.fullName || ot.staffMemberId)}</strong>
                <div style="font-size:0.71rem;color:var(--text-muted);">${escapeHtml(
                  stf?.positionTitle || ""
                )}</div>
              </td>
              <td><strong>${ot.overtimeHours} hr${
              ot.overtimeHours === 1 ? "" : "s"
            }</strong></td>
              <td><strong style="color:var(--brand-red);">${formatPeso(
                ot.overtimePay,
                true
              )}</strong><div style="font-size:0.7rem;color:var(--text-muted);">\u20B1${OVERTIME_HOURLY_RATE}/hr</div></td>
              <td>${escapeHtml(ot.reason || "") || "&mdash;"}${
              ot.salaryRecordId
                ? `<div style="font-size:0.7rem;color:var(--text-muted);">Payroll: ${escapeHtml(
                    ot.salaryRecordId
                  )}</div>`
                : ""
            }</td>
              <td><span class="status-pill ${getOvertimePillClass(
                ot.approvalStatus
              )}">${escapeHtml(ot.approvalStatus)}</span></td>
              <td>${
                overtimePayment
                  ? `<span class="status-pill status-available">Paid</span>`
                  : ot.approvalStatus !== "Approved"
                    ? `<span class="status-pill status-pending">Awaiting approval</span>`
                    : `<span class="status-pill status-pending">Unpaid</span>`
              }</td>
              <td>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">
                  ${
                    !isLocked && ot.approvalStatus !== "Approved"
                      ? `<button type="button" class="btn btn-red btn-sm" data-approve-ot-id="${escapeHtml(
                          ot.id
                        )}">Approve</button>`
                      : ""
                  }
                  ${
                    !isLocked && ot.approvalStatus === "Approved"
                      ? `<button type="button" class="btn btn-danger-outline btn-sm" data-discard-ot-id="${escapeHtml(
                          ot.id
                        )}" title="Immediately remove this OT pay from Monthly Salary Earned">Discard</button>`
                      : ""
                  }
                  ${
                    ot.approvalStatus === "Approved" && !isLocked
                      ? `<button type="button" class="btn btn-sm" style="background:#2563eb;border-color:#2563eb;color:#fff;" data-pay-ot-record-id="${escapeHtml(
                          ot.id
                        )}" title="Pay this approved overtime. A separate payout record is created if the weekly payroll is already closed.">Pay Overtime</button>`
                      : ""
                  }
                  ${
                    !isLocked && ot.approvalStatus === "Pending"
                      ? `<button type="button" class="btn btn-light btn-sm" data-reject-ot-id="${escapeHtml(
                          ot.id
                        )}">Reject</button>`
                      : ""
                  }
                  ${
                    !isLocked
                      ? `<button type="button" class="btn btn-light btn-sm" data-edit-ot-id="${escapeHtml(
                          ot.id
                        )}">Edit</button>`
                      : `<span style="font-size:0.72rem;color:var(--text-muted);padding:4px 6px;">Locked (Paid)</span>`
                  }
                  ${
                    (ot.editHistory?.length || 0) > 0
                      ? `<button type="button" class="btn btn-light btn-sm" data-ot-history-id="${escapeHtml(
                          ot.id
                        )}">Log (${ot.editHistory!.length})</button>`
                      : ""
                  }
                </div>
              </td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:16px;">No overtime records yet. Click <strong>+ Record Overtime</strong> when a staff member works approved overtime (\u20B1${OVERTIME_HOURLY_RATE}/hour).</td></tr>`;

  // Attendance History Table
  const filteredAttHistory = attendanceAll
    .filter((rec) => {
      if (historyStatusFilter !== "ALL" && rec.status !== historyStatusFilter) {
        return false;
      }
      if (historyStaffFilter !== "ALL" && rec.staffMemberId !== historyStaffFilter) {
        return false;
      }
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      const stf = staffMap.get(rec.staffMemberId);
      return (
        rec.attendanceDate.includes(q) ||
        rec.status.toLowerCase().includes(q) ||
        rec.remarks.toLowerCase().includes(q) ||
        (stf?.fullName || "").toLowerCase().includes(q)
      );
    })
    .sort((a, b) => b.attendanceDate.localeCompare(a.attendanceDate));

  const attHistoryRowsHtml =
    filteredAttHistory.length > 0
      ? filteredAttHistory
          .slice(0, 40)
          .map((rec) => {
            const stf = staffMap.get(rec.staffMemberId);
            return `<tr>
              <td><strong>${escapeHtml(rec.attendanceDate)}</strong></td>
              <td><strong>${escapeHtml(stf?.fullName || rec.staffMemberId)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(
              stf?.positionTitle || ""
            )}</small></td>
              <td><span class="status-pill ${getAttendancePillClass(
                rec.status
              )}">${escapeHtml(rec.status)}</span></td>
              <td>${escapeHtml(rec.timeIn || "") || "&mdash;"} &ndash; ${
              escapeHtml(rec.timeOut || "") || "&mdash;"
            }</td>
              <td>${escapeHtml(rec.remarks || "") || "&mdash;"}</td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:14px;">No attendance records recorded yet.</td></tr>`;

  const panel1Html = `
    <div id="staffPanel1View" ${
      activePanel !== "staff-attendance" ? "hidden" : ""
    } style="display:${activePanel === "staff-attendance" ? "flex" : "none"};flex-direction:column;gap:18px;">
      <!-- 1A. FULL-WIDTH LANDSCAPE STAFF OVERVIEW & PROFILES -->
      <section class="module-card staff-overview-landscape-card" id="staffProfilesSection">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderStaffProfileIcon("slate", "sm")}
            <h2>Staff Overview &amp; Profiles (${staffList.length})</h2>
            ${renderInfoTip(
              "Select any staff member to inspect their complete profile (age, Philippine address, contact, pay basis), attendance, overtime, and monthly salary."
            )}
          </div>
          <div class="toolbar-group">
            <button type="button" id="openAddStaffBtn" class="btn btn-red btn-sm">+ Add Staff</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table staff-landscape-table">
            <thead>
              <tr>
                <th class="stf-col-member">Staff Member</th>
                <th class="stf-col-contact">Contact &amp; Address</th>
                <th class="stf-col-pay">Pay &amp; OT</th>
                <th class="stf-col-att">Attendance (${escapeHtml(monthLabel)})</th>
                <th class="stf-col-earned">Monthly Earned</th>
                <th class="stf-col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>${staffOverviewRows}</tbody>
          </table>
        </div>

        ${selectedProfileHtml}
      </section>

      <!-- 1B. FULL-WIDTH LANDSCAPE DAILY STAFF ATTENDANCE -->
      <section class="module-card staff-attendance-card" id="staffDailyAttendanceSection">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderStaffProfileIcon("green", "sm")}
            <h2>Daily Staff Attendance (${presentToday}/${activeStaff.length} Present)</h2>
            ${renderInfoTip(
              "Record daily attendance status, time in/out, and remarks. Attendance feeds directly into weekly payroll calculations (absences are unpaid by default)."
            )}
          </div>
          <div class="toolbar-group">
            <input type="date" id="attDatePicker" class="toolbar-input" value="${escapeHtml(
              selectedDate
            )}" max="${getTodayIsoDate()}" />
            <button type="button" id="attSaveAllBtn" class="btn btn-red btn-sm" ${
              activeStaff.length === 0 ? "disabled" : ""
            }>Save All (${escapeHtml(selectedDate)})</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table staff-attendance-landscape-table">
            <thead>
              <tr>
                <th>Staff Member</th>
                <th>Status</th>
                <th>Daily Earned</th>
                <th>Time In</th>
                <th>Time Out</th>
                <th>Remarks</th>
                <th>Action</th>
                <th>Payment</th>
              </tr>
            </thead>
            <tbody>${dailyAttRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 1C. FULL-WIDTH LANDSCAPE OVERTIME RECORDING & OWNER APPROVAL (₱100/hour) -->
      <section class="module-card staff-overtime-card" id="staffOvertimeSection">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderPesoPaymentIcon("amber", "sm")}
            <h2>Overtime Recording &amp; Approval</h2>
            <span class="ot-rate-badge">\u20B1${OVERTIME_HOURLY_RATE}.00 / hr</span>
            ${renderInfoTip(
              "Overtime is fixed at ₱100 per approved hour. Overtime is never assumed automatically — only owner-approved overtime is added to weekly and monthly salary."
            )}
          </div>
          <div class="toolbar-group">
            <select id="otFilterStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}" ${
                      otStaffFilter === s.id ? "selected" : ""
                    }>${escapeHtml(s.fullName)}</option>`
                )
                .join("")}
            </select>
            <select id="otFilterStatusSel" class="toolbar-input" style="width:auto;">
              <option value="ALL" ${otStatusFilter === "ALL" ? "selected" : ""}>All Status</option>
              <option value="Pending" ${otStatusFilter === "Pending" ? "selected" : ""}>Pending</option>
              <option value="Approved" ${otStatusFilter === "Approved" ? "selected" : ""}>Approved</option>
              <option value="Rejected" ${otStatusFilter === "Rejected" ? "selected" : ""}>Rejected</option>
            </select>
            <button type="button" id="openAddOvertimeBtn" class="btn btn-red btn-sm" ${
              staffList.length === 0 ? "disabled" : ""
            }>+ Record Overtime</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Staff Member</th>
                <th>OT Hours</th>
                <th>OT Pay (\u20B1100/hr)</th>
                <th>Reason / Payroll Ref</th>
                <th>Status</th>
                <th>Payment Status</th>
                <th>Owner Actions</th>
              </tr>
            </thead>
            <tbody>${overtimeRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 1D. Attendance Records History (Full-Width Bottom Panel) -->
      <section class="module-card staff-records-card" id="staffAttendanceLogSection">
        <div class="module-top">
          <button type="button" id="toggleAttHistoryBtn" class="collapsible-section-toggle">
            <div class="title-with-tip">
              <h2>Attendance Records (${filteredAttHistory.length})</h2>
              <span style="font-size:0.75rem;color:var(--text-muted);">${
                showAttendanceHistory ? "Hide ▲" : "Show ▼"
              }</span>
            </div>
          </button>
          <div class="toolbar-group" ${!showAttendanceHistory ? "hidden" : ""}>
            ${renderSearchBoxHtml({
              id: "attSearchInput",
              value: searchQuery,
              placeholder: "Search staff name, date, or remarks...",
            })}
            <select id="attHistoryStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}" ${
                      historyStaffFilter === s.id ? "selected" : ""
                    }>${escapeHtml(s.fullName)}</option>`
                )
                .join("")}
            </select>
            <select id="attHistoryStatusSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Status</option>
              ${ATTENDANCE_STATUSES.map(
                (st) =>
                  `<option value="${st}" ${
                    historyStatusFilter === st ? "selected" : ""
                  }>${st}</option>`
              ).join("")}
            </select>
            <button type="button" id="attPrintBtn" class="btn btn-light btn-sm">Print</button>
          </div>
        </div>

        <div class="table-scroll" ${!showAttendanceHistory ? "hidden" : ""}>
          <table class="clean-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Staff</th>
                <th>Status</th>
                <th>Time In &ndash; Out</th>
                <th>Remarks</th>
              </tr>
            </thead>
            <tbody>${attHistoryRowsHtml}</tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  // ---------------- PANEL 2: PAYROLL & SALARY MONITORING ----------------
  const [selYearStr, selMonthStr] = selectedMonthKey.split("-");
  const currentYear = new Date().getFullYear();
  const yearSet = new Set<number>([currentYear - 1, currentYear, currentYear + 1]);
  salaryRecords.forEach((r) => {
    const yr = Number(getSalaryRecordAttributionMonth(r).slice(0, 4));
    if (yr >= 2020 && yr <= 2100) yearSet.add(yr);
  });
  const yearOptions = Array.from(yearSet).sort((a, b) => b - a);

  const expenseSeries = buildMonthlyPayrollExpenseSeries(
    salaryRecords,
    Number(selYearStr) || undefined,
    overtimeAll,
    staffList,
    attendanceAll
  );
  const expenseChartHtml = renderBarChartSvg(expenseSeries, {
    width: 1040,
    height: 190,
    emptyMessage: `No recorded staff payroll expenses in ${selYearStr} yet.`,
  });

  // Weekly & Period Payroll Records (filtered by month/staff/status)
  const filteredPayrollRecords = salaryRecords
    .filter((r) => {
      if (getSalaryRecordAttributionMonth(r) !== selectedMonthKey) return false;
      if (salaryStaffFilter !== "ALL" && r.staffMemberId !== salaryStaffFilter) {
        return false;
      }
      if (salaryStatusFilter !== "ALL" && r.status !== salaryStatusFilter) {
        return false;
      }
      return true;
    })
    .sort((a, b) =>
      (b.periodEnd || b.periodLabel).localeCompare(a.periodEnd || a.periodLabel)
    );

  const weeklyPayrollRowsHtml =
    filteredPayrollRecords.length > 0
      ? filteredPayrollRecords
          .map((rec) => {
            const stf = staffMap.get(rec.staffMemberId);
            const isPaid = rec.status === "Paid";
            const otHours = rec.overtimeHours ?? 0;
            const otPay =
              rec.overtimePay !== undefined
                ? rec.overtimePay
                : computeOvertimePay(otHours);
            const adj = rec.adjustments ?? 0;
            const reg =
              rec.regularSalary !== undefined
                ? rec.regularSalary
                : Math.max(0, rec.totalEarned - otPay - adj);

            return `<tr>
              <td>
                <strong>${escapeHtml(stf?.fullName || rec.staffMemberId)}</strong>
                <div style="font-size:0.71rem;color:var(--text-muted);">${escapeHtml(
                  rec.payBasis || rec.salaryPeriod
                )} &bull; ${formatPeso(rec.salaryRate, true)}</div>
              </td>
              <td>
                <span class="module-tag tag-blue">${escapeHtml(rec.salaryPeriod)}</span>
                <div style="font-size:0.72rem;color:var(--text-muted);margin-top:2px;">${escapeHtml(
                  rec.periodLabel
                )}</div>
              </td>
              <td><strong>${formatPeso(reg, true)}</strong>${
              rec.presentDays !== undefined && rec.salaryPeriod === "Weekly"
                ? `<div style="font-size:0.7rem;color:var(--text-muted);">${rec.presentDays}d${
                    rec.absentDays ? ` &bull; ${rec.absentDays} abs` : ""
                  }</div>`
                : ""
            }</td>
              <td>
                <strong>${formatPeso(otPay, true)}</strong>
                <div style="font-size:0.7rem;color:var(--text-muted);">${otHours} hr${
              otHours === 1 ? "" : "s"
            }</div>
              </td>
              <td>${
                adj !== 0
                  ? `<strong style="color:${
                      adj > 0 ? "var(--green-text)" : "var(--brand-red)"
                    };">${adj > 0 ? "+" : ""}${formatPeso(adj, true)}</strong>`
                  : "&mdash;"
              }</td>
              <td><strong>${formatPeso(rec.totalEarned, true)}</strong></td>
              <td><strong style="color:var(--green-text);">${formatPeso(
                rec.amountPaid,
                true
              )}</strong></td>
              <td><strong style="color:${
                rec.remainingBalance > 0 ? "var(--brand-red)" : "var(--green-text)"
              };">${formatPeso(rec.remainingBalance, true)}</strong></td>
              <td><span class="status-pill ${getSalaryStatusPillClass(
                rec.status
              )}">${escapeHtml(formatSalaryStatusDisplay(rec.status))}</span></td>
              <td>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">
                  ${
                    !isPaid && !rec.isFinalized
                      ? `<button type="button" class="btn btn-light btn-sm" data-edit-salary-id="${escapeHtml(
                          rec.id
                        )}">Review</button>`
                      : ""
                  }
                  ${
                    (rec.editHistory?.length || 0) > 0
                      ? `<button type="button" class="btn btn-light btn-sm" data-sal-history-id="${escapeHtml(
                          rec.id
                        )}">Log</button>`
                      : ""
                  }
                </div>
              </td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="10" style="text-align:center;color:var(--text-muted);padding:16px;">No payroll records attributed to <strong>${escapeHtml(
          monthLabel
        )}</strong>. Click <strong>+ Calculate Weekly Payroll</strong> to compute weekly salary from attendance and approved overtime.</td></tr>`;

  // Per-Staff Monthly Salary Summary Rows
  const monthlyStaffRowsHtml =
    monthlySummary.perStaff.length > 0
      ? monthlySummary.perStaff
          .map(
            (m) => `<tr>
              <td>
                <strong>${escapeHtml(m.staffName)}</strong>
                <div style="font-size:0.71rem;color:var(--text-muted);">${escapeHtml(
                  m.positionTitle
                )} &bull; ${m.recordsCount} payroll${
              m.recordsCount === 1 ? "" : "s"
            }</div>
              </td>
              <td>${escapeHtml(monthLabel)}</td>
              <td>${formatPeso(m.regularSalary, true)}</td>
              <td>${m.overtimeHours} hrs</td>
              <td>${formatPeso(m.overtimePay, true)}</td>
              <td>${m.adjustments !== 0 ? formatPeso(m.adjustments, true) : "&mdash;"}</td>
              <td><strong>${formatPeso(m.totalEarned, true)}</strong></td>
              <td><strong style="color:var(--green-text);">${formatPeso(
                m.totalPaid,
                true
              )}</strong></td>
              <td><strong style="color:${
                m.remainingUnpaid > 0 ? "var(--brand-red)" : "var(--green-text)"
              };">${formatPeso(m.remainingUnpaid, true)}</strong></td>
              <td><span class="status-pill ${getSalaryStatusPillClass(
                m.status
              )}">${escapeHtml(formatSalaryStatusDisplay(m.status))}</span></td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="10" style="text-align:center;color:var(--text-muted);padding:14px;">No monthly staff salary records consolidated for ${escapeHtml(
          monthLabel
        )} yet.</td></tr>`;

  // Salary Payment History Rows
  const filteredPayments = salaryPayments
    .filter((p) => {
      if (
        salaryHistoryStaffFilter !== "ALL" &&
        p.staffMemberId !== salaryHistoryStaffFilter
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.paymentDate.localeCompare(a.paymentDate));

  const paymentHistoryRowsHtml =
    filteredPayments.length > 0
      ? filteredPayments
          .slice(0, 50)
          .map((pay) => {
            const stf = staffMap.get(pay.staffMemberId);
            const attendanceSource = attendanceAll.find(
              (record) =>
                record.dbId === pay.attendanceRecordId ||
                record.id === pay.attendanceRecordId
            );
            const overtimeSource = overtimeAll.find(
              (record) =>
                record.dbId === pay.overtimeRecordId ||
                record.id === pay.overtimeRecordId
            );
            const sourceLabel = attendanceSource
              ? `Attendance ${attendanceSource.attendanceDate}`
              : overtimeSource
                ? `Overtime ${overtimeSource.id}`
                : "";
            const payStatusLabel =
              pay.remainingAfter <= 0 ? "Fully Paid" : "Partially Paid";
            const payPill =
              pay.remainingAfter <= 0 ? "status-available" : "status-pending";
            return `<tr>
              <td><strong>${escapeHtml(pay.paymentDate)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(
              pay.id
            )}</small></td>
              <td><strong>${escapeHtml(stf?.fullName || pay.staffMemberId)}</strong></td>
              <td><span class="module-tag ${pay.paymentCategory === "Overtime" ? "tag-red" : "tag-blue"}">${escapeHtml(pay.paymentCategory || "Salary")}</span>${
                sourceLabel
                  ? `<div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(
                      sourceLabel
                    )}</div>`
                  : ""
              }</td>
              <td><span class="module-tag tag-blue">${escapeHtml(
                pay.salaryPeriod
              )}</span> <small style="color:var(--text-muted);">${escapeHtml(
              pay.periodLabel
            )}</small></td>
              <td><strong style="color:var(--green-text);">${formatPeso(
                pay.amountPaid,
                true
              )}</strong></td>
              <td><strong style="color:${
                pay.remainingAfter > 0 ? "var(--brand-red)" : "var(--green-text)"
              };">${formatPeso(pay.remainingAfter, true)}</strong></td>
              <td>${escapeHtml(pay.paymentMethod)}${
              pay.notes
                ? ` &bull; <small style="color:var(--text-muted);">${escapeHtml(
                    pay.notes
                  )}</small>`
                : ""
            }</td>
              <td><span class="status-pill ${payPill}">${payStatusLabel}</span></td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:14px;">No salary payments recorded yet.</td></tr>`;

  const panel2Html = `
    <div id="staffPanel2View" ${
      activePanel !== "payroll-salary" ? "hidden" : ""
    } style="display:${activePanel === "payroll-salary" ? "flex" : "none"};flex-direction:column;gap:18px;">
      <!-- 2A. Overall Monthly Salary of All Staff & Month/Year Selector -->
      <section class="module-card" id="overallMonthlySalarySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Overall Monthly Salary of All Staff &mdash; ${escapeHtml(
              monthLabel
            )}</h2>
            ${renderInfoTip(
              "Combined monthly payroll across all staff members. Total Staff Salary Earned = Sum of Monthly Salary Earned for All Staff (Regular + Approved Overtime + Adjustments)."
            )}
          </div>
          <div class="toolbar-group">
            <select id="payrollMonthSelect" class="toolbar-input" style="width:auto;" aria-label="Select Month">
              ${MONTH_OPTIONS.map(
                (m) =>
                  `<option value="${m.value}" ${
                    selMonthStr === m.value ? "selected" : ""
                  }>${m.label}</option>`
              ).join("")}
            </select>
            <select id="payrollYearSelect" class="toolbar-input" style="width:auto;" aria-label="Select Year">
              ${yearOptions
                .map(
                  (y) =>
                    `<option value="${y}" ${
                      String(y) === selYearStr ? "selected" : ""
                    }>${y}</option>`
                )
                .join("")}
            </select>
            <button type="button" id="salPrintBtn" class="btn btn-light btn-sm">Print Payroll</button>
            <button type="button" id="openCalcWeeklyPayrollBtn" class="btn btn-red btn-sm" ${
              staffList.length === 0 ? "disabled" : ""
            }>+ Calculate Weekly Payroll</button>
          </div>
        </div>

        <div class="overall-payroll-grid">
          <div class="overall-payroll-card">
            <span class="op-label">Regular Salary</span>
            <strong class="op-val">${formatPeso(
              monthlySummary.totalRegularSalary,
              true
            )}</strong>
            <span class="op-sub">${monthlySummary.recordsCount} payroll record(s)</span>
          </div>
          <div class="overall-payroll-card">
            <span class="op-label">Approved Overtime</span>
            <strong class="op-val">${formatPeso(
              monthlySummary.totalOvertimePay,
              true
            )}</strong>
            <span class="op-sub">${monthlySummary.totalOvertimeHours} hrs &times; \u20B1${OVERTIME_HOURLY_RATE}</span>
          </div>
          <div class="overall-payroll-card">
            <span class="op-label">Adjustments</span>
            <strong class="op-val">${formatPeso(
              monthlySummary.totalAdjustments,
              true
            )}</strong>
            <span class="op-sub">Owner-approved</span>
          </div>
          <div class="overall-payroll-card highlight-earned">
            <span class="op-label">Total Staff Salary Earned</span>
            <strong class="op-val">${formatPeso(
              monthlySummary.totalSalaryEarned,
              true
            )}</strong>
            <span class="op-sub">${monthlySummary.staffCount} staff included</span>
          </div>
          <div class="overall-payroll-card">
            <span class="op-label">Total Salary Paid</span>
            <strong class="op-val" style="color:var(--green-text);">${formatPeso(
              monthlySummary.totalSalaryPaid,
              true
            )}</strong>
            <span class="op-sub">Recorded payouts</span>
          </div>
          <div class="overall-payroll-card">
            <span class="op-label">Remaining Unpaid</span>
            <strong class="op-val" style="color:${
              monthlySummary.totalRemainingUnpaid > 0
                ? "var(--brand-red)"
                : "var(--green-text)"
            };">${formatPeso(monthlySummary.totalRemainingUnpaid, true)}</strong>
            <span class="op-sub">Earned &minus; Paid</span>
          </div>
        </div>

        <div style="margin-top:4px;">
          <div style="font-size:0.77rem;font-weight:700;color:var(--text-secondary);margin-bottom:6px;">
            Recorded Monthly Staff Salary Expense (${escapeHtml(selYearStr)})
          </div>
          ${expenseChartHtml}
        </div>
      </section>

      <!-- 2B. Weekly Salary Calculations & Staff Salary Monitoring -->
      <section class="module-card" id="staffSalarySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Weekly Payroll &amp; Staff Salary Monitoring (${filteredPayrollRecords.length})</h2>
            ${renderInfoTip(
              "Weekly Salary = Regular Salary Earned + Approved Overtime Pay (₱100/hr) + Approved Adjustments. Review before paying; supports partial and full payouts."
            )}
          </div>
          <div class="toolbar-group">
            <span style="font-size:0.74rem;color:var(--text-muted);">Week: ${escapeHtml(
              selectedWeekStart
            )} &ndash; ${escapeHtml(selectedWeekEnd)}</span>
            <select id="salFilterStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}" ${
                      salaryStaffFilter === s.id ? "selected" : ""
                    }>${escapeHtml(s.fullName)}</option>`
                )
                .join("")}
            </select>
            <select id="salFilterStatusSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Status</option>
              <option value="Unpaid" ${
                salaryStatusFilter === "Unpaid" ? "selected" : ""
              }>Unpaid</option>
              <option value="Partially Paid" ${
                salaryStatusFilter === "Partially Paid" ? "selected" : ""
              }>Partially Paid</option>
              <option value="Paid" ${
                salaryStatusFilter === "Paid" ? "selected" : ""
              }>Fully Paid</option>
            </select>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Staff Member</th>
                <th>Payroll Period</th>
                <th>Regular Salary</th>
                <th>Approved OT</th>
                <th>Adjustments</th>
                <th>Total Earned</th>
                <th>Paid</th>
                <th>Remaining</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>${weeklyPayrollRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 2C. Monthly Salary Summary Per Staff Member -->
      <section class="module-card" id="staffMonthlySummarySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Monthly Salary Summary Per Staff (${escapeHtml(monthLabel)})</h2>
            ${renderInfoTip(
              "Auto-consolidated from payroll records attributed to this month. Monthly Earned = Regular + Approved OT + Adjustments; Remaining = Earned minus Recorded Payments."
            )}
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Staff Member</th>
                <th>Month &amp; Year</th>
                <th>Regular Salary</th>
                <th>OT Hours</th>
                <th>OT Pay</th>
                <th>Adjustments</th>
                <th>Monthly Earned</th>
                <th>Total Paid</th>
                <th>Remaining</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${monthlyStaffRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 2D. Salary Payment History -->
      <section class="module-card" id="staffSalaryHistorySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Salary Payment History (${filteredPayments.length})</h2>
            ${renderInfoTip(
              "Immutable payment ledger showing all full and partial payouts, dates, payment methods, notes, and duplicate-payment protection."
            )}
          </div>
          <div class="toolbar-group">
            <select id="salHistoryStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}" ${
                      salaryHistoryStaffFilter === s.id ? "selected" : ""
                    }>${escapeHtml(s.fullName)}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Payment Date &amp; ID</th>
                <th>Staff Member</th>
                <th>Category</th>
                <th>Payroll Period</th>
                <th>Amount Paid</th>
                <th>Remaining After</th>
                <th>Method &amp; Notes</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${paymentHistoryRowsHtml}</tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  return `${topKpisHtml}${panelNavHtml}${panel1Html}${panel2Html}${modalsHtml}`;
}

// ============================================================================
// MODALS HTML BUILDERS
// ============================================================================

export function renderAddEditStaffModalHtml(params: {
  editStaff?: StaffMember;
  mobileError: string;
  ageError: string;
}): string {
  const { editStaff, mobileError, ageError } = params;
  const currentBasis: StaffPayBasis =
    editStaff?.payBasis ||
    (editStaff?.salaryPeriod === "Weekly" ? "Fixed Weekly" : "Daily Rate");

  return `
    <div id="staffRegModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="staffRegModalTitle">
      <div class="jm-modal-card jm-restock-modal">
        <div class="jm-modal-head">
          <h3 id="staffRegModalTitle">${
            editStaff
              ? `Edit Staff Profile &mdash; ${escapeHtml(editStaff.fullName)}`
              : "Add Staff Member"
          }</h3>
          <button type="button" class="modal-close-btn" id="staffCloseModalBtn" aria-label="Close">&times;</button>
        </div>

        <form id="staffModalForm" novalidate>
          <div class="form-grid-2">
            <div class="field">
              <label for="stfModalName">Full Name *</label>
              <input type="text" id="stfModalName" value="${escapeHtml(
                editStaff?.fullName || ""
              )}" placeholder="e.g., Carlo Mendoza" required />
            </div>
            <div class="field">
              <label for="stfModalAge">Age *</label>
              <input type="number" id="stfModalAge" min="15" max="100" step="1" inputmode="numeric" value="${
                editStaff?.age ?? ""
              }" placeholder="e.g., 24" class="${
    ageError ? "input-error" : ""
  }" required />
              <span id="stfModalAgeError" class="field-error-text">${escapeHtml(
                ageError
              )}</span>
            </div>
          </div>

          <div class="field">
            <label for="stfModalAddress">Complete Address *</label>
            <input type="text" id="stfModalAddress" value="${escapeHtml(
              editStaff?.address || ""
            )}" placeholder="House/Blk/Lot, Street, Barangay, City/Municipality, Province" required />
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="stfModalMobile">Contact Number (PH Mobile) *</label>
              <input type="tel" id="stfModalMobile" value="${escapeHtml(
                editStaff?.contactNumber || ""
              )}" maxlength="13" placeholder="${PH_MOBILE_EXAMPLE}" class="${
    mobileError ? "input-error" : ""
  }" required />
              <span id="stfModalMobileError" class="field-error-text">${escapeHtml(
                mobileError
              )}</span>
            </div>
            <div class="field">
              <label for="stfModalPosition">Position *</label>
              <input type="text" id="stfModalPosition" value="${escapeHtml(
                editStaff?.positionTitle || ""
              )}" placeholder="e.g., Sublimation Artist" required />
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="stfModalShift">Shift Schedule</label>
              <input type="text" id="stfModalShift" value="${escapeHtml(
                editStaff?.shiftSchedule || "Mon–Sat 8:00 AM – 5:00 PM"
              )}" />
            </div>
            <div class="field">
              <label for="stfModalRegDate">Date Registered *</label>
              <input type="date" id="stfModalRegDate" value="${escapeHtml(
                editStaff?.registeredDate || getTodayIsoDate()
              )}" max="${getTodayIsoDate()}" required />
            </div>
          </div>

          <div class="form-grid-3">
            <div class="field">
              <label for="stfModalPayBasis">Pay Basis *</label>
              <select id="stfModalPayBasis">
                ${PAY_BASES.map(
                  (pb) =>
                    `<option value="${pb}" ${
                      currentBasis === pb ? "selected" : ""
                    }>${pb}</option>`
                ).join("")}
              </select>
            </div>
            <div class="field">
              <label for="stfModalSalaryRate">Agreed Rate (\u20B1) *</label>
              <input type="number" id="stfModalSalaryRate" min="0" step="0.01" value="${
                editStaff
                  ? resolveEffectiveStaffRate(editStaff)
                  : DEFAULT_STAFF_DAILY_RATE
              }" required />
            </div>
            <div class="field">
              <label for="stfModalStatus">Employment Status</label>
              <select id="stfModalStatus">
                <option value="Active" ${
                  (editStaff?.accountStatus || "Active") === "Active"
                    ? "selected"
                    : ""
                }>Active</option>
                <option value="Inactive" ${
                  editStaff?.accountStatus === "Inactive" ? "selected" : ""
                }>Inactive</option>
              </select>
            </div>
          </div>

          <!-- Dedicated Staff Portal Login & Role Permissions (Owner Provisioned Only) -->
          <div style="margin-top:0.75rem;padding:0.85rem;border:1px solid var(--border-color);border-radius:10px;background:var(--bg-subtle);">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;margin-bottom:0.55rem;flex-wrap:wrap;">
              <strong style="font-size:0.84rem;">Staff Portal Account &amp; Permissions</strong>
              <span class="status-pill ${
                editStaff?.authUserId ? "status-available" : "status-pending"
              }" style="font-size:0.68rem;">${
                editStaff?.authUserId ? "Staff Login Linked" : "No Portal Login Yet"
              }</span>
            </div>
            <div class="form-grid-2">
              <div class="field" style="margin-bottom:0.5rem;">
                <label for="stfModalEmail">Staff Login Email (Optional)</label>
                <input type="email" id="stfModalEmail" value="${escapeHtml(
                  editStaff?.email || ""
                )}" placeholder="e.g., staff.name@gmail.com" autocomplete="off" />
              </div>
              <div class="field" style="margin-bottom:0.5rem;">
                <label for="stfModalPassword">Staff Login Password</label>
                <input type="password" id="stfModalPassword" placeholder="${
                  editStaff?.authUserId
                    ? "Leave blank to keep current password"
                    : "Min 8 chars (required when setting email)"
                }" autocomplete="new-password" />
              </div>
            </div>
            <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0.45rem;font-size:0.78rem;">
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermOrders" ${
                  editStaff ? (editStaff.permissions.canManageOrders ? "checked" : "") : "checked"
                } />
                <span>Orders (Online &amp; Walk-In)</span>
              </label>
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermPos" ${
                  editStaff ? (editStaff.permissions.canManagePOS ? "checked" : "") : "checked"
                } />
                <span>POS Management</span>
              </label>
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermPayments" ${
                  editStaff ? (editStaff.permissions.canVerifyPayments ? "checked" : "") : "checked"
                } />
                <span>Payment Recording</span>
              </label>
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermDiscounts" ${
                  editStaff ? (editStaff.permissions.canApplyDiscounts !== false ? "checked" : "") : "checked"
                } />
                <span>Authorized Discounts</span>
              </label>
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermInventory" ${
                  editStaff ? (editStaff.permissions.canManageInventory ? "checked" : "") : "checked"
                } />
                <span>Inventory Access</span>
              </label>
              <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;">
                <input type="checkbox" id="stfPermReports" ${
                  editStaff?.permissions.canViewReports ? "checked" : ""
                } />
                <span>View Reports</span>
              </label>
            </div>
          </div>

          <div class="jm-modal-actions">
            <button type="button" id="staffCancelModalBtn" class="btn btn-light">Cancel</button>
            <button type="submit" class="btn btn-red">${
              editStaff ? "Save Staff Profile" : "Register Staff"
            }</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderOvertimeModalHtml(params: {
  staffList: StaffMember[];
  editOt?: StaffOvertimeRecord;
  preselectedStaffId: string;
}): string {
  const { staffList, editOt, preselectedStaffId } = params;
  const staffId =
    editOt?.staffMemberId || preselectedStaffId || staffList[0]?.id || "";
  const dateVal = editOt?.overtimeDate || getTodayIsoDate();
  const hoursVal = editOt?.overtimeHours ?? 1;
  const calcPay = computeOvertimePay(hoursVal);
  const statusVal: StaffOvertimeStatus = editOt?.approvalStatus || "Pending";

  return `
    <div id="overtimeModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="overtimeModalTitle">
      <div class="jm-modal-card">
        <div class="jm-modal-head">
          <h3 id="overtimeModalTitle">${
            editOt
              ? `Edit Overtime &mdash; ${escapeHtml(editOt.id)}`
              : "Record Staff Overtime"
          }</h3>
          <button type="button" class="modal-close-btn" id="otCloseModalBtn" aria-label="Close">&times;</button>
        </div>

        <form id="overtimeModalForm" novalidate>
          <div class="field">
            <label for="otStaffSelect">Staff Member *</label>
            <select id="otStaffSelect" ${editOt ? "disabled" : ""}>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}" ${
                      staffId === s.id ? "selected" : ""
                    }>${escapeHtml(s.fullName)} (${escapeHtml(
                      s.positionTitle
                    )})</option>`
                )
                .join("")}
            </select>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="otDateInput">Date of Overtime *</label>
              <input type="date" id="otDateInput" value="${escapeHtml(
                dateVal
              )}" max="${getTodayIsoDate()}" required />
            </div>
            <div class="field">
              <label for="otHoursInput">Overtime Hours *</label>
              <input type="number" id="otHoursInput" min="0.5" max="16" step="0.5" value="${hoursVal}" required />
            </div>
          </div>

          <div class="payroll-breakdown-box">
            <div class="payroll-breakdown-row">
              <span>Overtime Compensation Rate</span>
              <strong>\u20B1${OVERTIME_HOURLY_RATE}.00 / hour</strong>
            </div>
            <div class="payroll-breakdown-row payroll-breakdown-total">
              <span>Calculated Overtime Pay</span>
              <strong id="otLivePayPreview" style="color:var(--brand-red);">${formatPeso(
                calcPay,
                true
              )}</strong>
            </div>
          </div>

          <div class="field">
            <label for="otStatusSelect">Owner Approval Status *</label>
            <select id="otStatusSelect">
              <option value="Pending" ${
                statusVal === "Pending" ? "selected" : ""
              }>Pending (Not included in salary yet)</option>
              <option value="Approved" ${
                statusVal === "Approved" ? "selected" : ""
              }>Approved (Include in weekly &amp; monthly salary)</option>
              <option value="Rejected" ${
                statusVal === "Rejected" ? "selected" : ""
              }>Rejected (Excluded from salary)</option>
            </select>
          </div>

          <div class="field">
            <label for="otReasonInput">Work Done / Reason</label>
            <input type="text" id="otReasonInput" value="${escapeHtml(
              editOt?.reason || ""
            )}" placeholder="e.g., Rush sublimation batch printing" />
          </div>

          <div class="jm-modal-actions">
            <button type="button" id="otCancelModalBtn" class="btn btn-light">Cancel</button>
            <button type="submit" class="btn btn-red">${
              editOt ? "Save Overtime Update" : "Save Overtime Record"
            }</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderWeeklyPayrollModalHtml(params: {
  staffList: StaffMember[];
  selectedStaffId: string;
  weekRefDate: string;
  adjustments: number;
  allowPaidAbsence: boolean;
  notes: string;
  preview: WeeklyPayrollPreview | null;
  existingRecord?: StaffSalaryRecord;
}): string {
  const {
    staffList,
    selectedStaffId,
    weekRefDate,
    adjustments,
    allowPaidAbsence,
    notes,
    preview,
    existingRecord,
  } = params;

  const previewHtml = preview
    ? `
      <div class="payroll-breakdown-box">
        <div style="font-size:0.74rem;font-weight:700;color:var(--text-secondary);">
          Payroll Week: <strong>${escapeHtml(preview.periodLabel)}</strong>
          &bull; Attributed to: <strong>${escapeHtml(
            formatMonthKeyLabel(preview.attributionMonth)
          )}</strong>${
        preview.spansTwoMonths ? " (Week End-Date Rule)" : ""
      }
        </div>
        <div style="font-size:0.75rem;color:var(--text-muted);">
          Attendance: <strong>${preview.presentDays}</strong> Present,
          <strong>${preview.lateDays}</strong> Late,
          <strong>${preview.halfDays}</strong> Half Day,
          <strong style="color:${
            preview.absentDays > 0 ? "var(--brand-red)" : "inherit"
          };">${preview.absentDays}</strong> Absent,
          <strong>${preview.leaveDays}</strong> On Leave
          (${preview.payBasis} @ ${formatPeso(preview.salaryRate, true)})
        </div>
        <div class="payroll-breakdown-row">
          <span>Regular Salary Earned (${
            preview.payBasis === "Hourly Rate"
              ? `${preview.loggedHours} hrs`
              : preview.payBasis === "Fixed Weekly"
                ? allowPaidAbsence || preview.absentDays === 0
                  ? "Full week"
                  : `Prorated (${preview.absentDays} unpaid abs)`
                : `${preview.paidDayUnits} paid day(s)`
          })</span>
          <strong>${formatPeso(preview.regularSalary, true)}</strong>
        </div>
        <div class="payroll-breakdown-row">
          <span>Approved Overtime (${preview.approvedOvertimeHours} hrs &times; \u20B1${OVERTIME_HOURLY_RATE})</span>
          <strong style="color:var(--brand-red);">${formatPeso(
            preview.approvedOvertimePay,
            true
          )}</strong>
        </div>
        ${
          preview.pendingOvertimeHours > 0
            ? `<div style="font-size:0.72rem;color:#b45309;">Note: ${preview.pendingOvertimeHours} hr(s) of unapproved/pending overtime in this week are excluded until approved.</div>`
            : ""
        }
        <div class="payroll-breakdown-row">
          <span>Owner-Approved Adjustments</span>
          <strong>${formatPeso(preview.adjustments, true)}</strong>
        </div>
        <div class="payroll-breakdown-row payroll-breakdown-total">
          <span>Calculated Weekly Salary</span>
          <strong style="color:var(--brand-red);">${formatPeso(
            preview.totalWeeklySalary,
            true
          )}</strong>
        </div>
      </div>
    `
    : "";

  return `
    <div id="weeklyPayrollModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="weeklyPayrollModalTitle">
      <div class="jm-modal-card jm-restock-modal">
        <div class="jm-modal-head">
          <h3 id="weeklyPayrollModalTitle">${
            existingRecord
              ? `Review Weekly Payroll &mdash; ${escapeHtml(existingRecord.id)}`
              : "Calculate Weekly Staff Payroll"
          }</h3>
          <button type="button" class="modal-close-btn" id="wpCloseModalBtn" aria-label="Close">&times;</button>
        </div>

        <form id="weeklyPayrollForm" novalidate>
          <div class="form-grid-2">
            <div class="field">
              <label for="wpStaffSelect">Staff Member *</label>
              <select id="wpStaffSelect" ${existingRecord ? "disabled" : ""}>
                ${staffList
                  .map(
                    (s) =>
                      `<option value="${escapeHtml(s.id)}" ${
                        selectedStaffId === s.id ? "selected" : ""
                      }>${escapeHtml(s.fullName)} (${formatPeso(
                        s.salaryRate || 0,
                        true
                      )} / ${escapeHtml(s.payBasis || "Daily Rate")})</option>`
                  )
                  .join("")}
              </select>
            </div>
            <div class="field">
              <label for="wpWeekDateInput">Any Date in Payroll Week (Mon&ndash;Sun) *</label>
              <input type="date" id="wpWeekDateInput" value="${escapeHtml(
                weekRefDate
              )}" max="${getTodayIsoDate()}" ${existingRecord ? "disabled" : ""} required />
            </div>
          </div>

          ${previewHtml}

          ${
            existingRecord && existingRecord.amountPaid > 0
              ? `<div class="otp-notice-banner" style="margin-bottom:8px;">
                  Already Paid: <strong>${formatPeso(
                    existingRecord.amountPaid,
                    true
                  )}</strong> &bull; Prior payment records are preserved automatically.
                </div>`
              : ""
          }

          <div class="form-grid-2">
            <div class="field">
              <label for="wpAdjustmentsInput">Approved Adjustments (\u00B1\u20B1)</label>
              <input type="number" id="wpAdjustmentsInput" step="0.01" value="${adjustments}" placeholder="0.00" />
            </div>
            <div class="field" style="display:flex;align-items:flex-end;padding-bottom:6px;">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:0.8rem;">
                <input type="checkbox" id="wpAllowPaidAbsenceChk" ${
                  allowPaidAbsence ? "checked" : ""
                } />
                <span>Count absence/leave as paid (owner override)</span>
              </label>
            </div>
          </div>

          <div class="field">
            <label for="wpNotesInput">Payroll Notes / Adjustment Reason</label>
            <input type="text" id="wpNotesInput" value="${escapeHtml(
              notes
            )}" placeholder="Optional bonus, deduction, or verification note" />
          </div>

          <div class="jm-modal-actions">
            <button type="button" id="wpCancelModalBtn" class="btn btn-light">Cancel</button>
            <button type="submit" class="btn btn-red">${
              existingRecord
                ? "Save Reviewed Payroll"
                : "Save Weekly Payroll"
            }</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderSalaryPaymentModalHtml(params: {
  payTarget: StaffSalaryRecord;
  staffName: string;
  paymentCategory: "Daily Rate" | "Overtime";
  paymentAmount: number;
  sourceLabel: string;
}): string {
  const { payTarget, staffName, paymentCategory: category, sourceLabel } = params;
  const paymentAmount = Math.max(0, Number(params.paymentAmount) || 0);
  const newBalance = Math.max(
    0,
    (Number(payTarget.remainingBalance) || 0) - paymentAmount
  );
  const isDaily = category === "Daily Rate";
  return `
    <div id="salaryPayModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="salaryPayModalTitle">
      <div class="jm-modal-card">
        <div class="jm-modal-head">
          <h3 id="salaryPayModalTitle">${isDaily ? "Pay Daily Salary" : "Pay Overtime"}</h3>
          <button type="button" class="modal-close-btn" id="salPayCloseBtn" aria-label="Close">&times;</button>
        </div>

        <div class="payroll-breakdown-box">
          <div><strong>${escapeHtml(staffName)}</strong> &bull; ${escapeHtml(
    payTarget.salaryPeriod
  )} (${escapeHtml(payTarget.periodLabel)})</div>
          <div class="payroll-breakdown-row">
            <span>Payment Status</span>
            <span class="status-pill status-available">Eligible &bull; Unpaid</span>
          </div>
          <div class="payroll-breakdown-row">
            <span>Payment Category</span>
            <strong>${escapeHtml(category)}</strong>
          </div>
          <div class="payroll-breakdown-row">
            <span>Source Record</span>
            <strong>${escapeHtml(sourceLabel)}</strong>
          </div>
          <div class="payroll-breakdown-row">
            <span>Previous Outstanding Balance</span>
            <strong>${formatPeso(payTarget.remainingBalance, true)}</strong>
          </div>
          <div class="payroll-breakdown-row">
            <span>Confirmed Payment Deduction</span>
            <strong style="color:${isDaily ? "var(--green-text)" : "#2563eb"};">−${formatPeso(
              paymentAmount,
              true
            )}</strong>
          </div>
          <div class="payroll-breakdown-row payroll-breakdown-total">
            <span>New Remaining Balance</span>
            <strong style="color:${
              newBalance > 0 ? "var(--brand-red)" : "var(--green-text)"
            };">${formatPeso(newBalance, true)}</strong>
          </div>
        </div>

        <form id="salaryPaymentForm" novalidate>
          <div class="form-grid-2">
            <div class="field">
              <label for="salPayAmountInput">Payment Amount (\u20B1) *</label>
              <input type="number" id="salPayAmountInput" min="0.01" step="0.01" value="${paymentAmount}" readonly required />
            </div>
            <div class="field">
              <label for="salPayDateInput">Payment Date *</label>
              <input type="date" id="salPayDateInput" value="${getTodayIsoDate()}" max="${getTodayIsoDate()}" required />
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="salPayMethodSelect">Payment Method</label>
              <select id="salPayMethodSelect">
                <option value="Cash">Cash</option>
                <option value="GCash">GCash</option>
                <option value="Bank Transfer">Bank Transfer</option>
                <option value="Maya">Maya</option>
              </select>
            </div>
            <div class="field">
              <label for="salPayNotesInput">Reference / Notes (Optional)</label>
              <input type="text" id="salPayNotesInput" placeholder="e.g., Weekly payout or partial advance" />
            </div>
          </div>

          <div class="jm-modal-actions">
            <button type="button" id="salPayCancelBtn" class="btn btn-light">Cancel</button>
            <button type="submit" class="btn" style="background:${
              isDaily ? "var(--green-text)" : "#2563eb"
            };border-color:${isDaily ? "var(--green-text)" : "#2563eb"};color:#fff;" ${
              paymentAmount <= 0 ? "disabled" : ""
            }>${isDaily ? "Confirm Daily Salary Payment" : "Confirm Overtime Payment"}</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderChangeHistoryModalHtml(params: {
  title: string;
  entries: PayrollChangeLogEntry[];
}): string {
  const rows =
    params.entries.length > 0
      ? [...params.entries]
          .reverse()
          .map(
            (e) => `<tr>
              <td><small>${escapeHtml(String(e.timestamp || ""))}</small></td>
              <td><strong>${escapeHtml(e.field || "")}</strong></td>
              <td>${escapeHtml(e.previousValue || "—")} &rarr; <strong>${escapeHtml(
              e.updatedValue || "—"
            )}</strong></td>
              <td>${escapeHtml(e.note || "") || "&mdash;"}</td>
              <td>${escapeHtml(e.editedBy || "Owner")}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:14px;">No change history recorded yet.</td></tr>`;

  return `
    <div id="payrollHistoryModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="payrollHistoryModalTitle">
      <div class="jm-modal-card jm-receipt-modal">
        <div class="jm-modal-head">
          <h3 id="payrollHistoryModalTitle">${escapeHtml(params.title)}</h3>
          <button type="button" class="modal-close-btn" id="phCloseModalBtn" aria-label="Close">&times;</button>
        </div>
        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Field</th>
                <th>Change</th>
                <th>Note</th>
                <th>Edited By</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="jm-modal-actions">
          <button type="button" id="phCloseBtn" class="btn btn-light">Close</button>
        </div>
      </div>
    </div>
  `;
}
