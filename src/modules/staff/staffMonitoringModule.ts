// ============================================================================
// JM MAKER SPORTSWEAR — STAFF MONITORING, ATTENDANCE & SALARY MANAGEMENT
// Master Overhaul (Part 8):
//   - Owner-only access (staff do NOT log into the website)
//   - Single "+ Add Staff" pop-up registration form (NO RBAC, Role Level,
//     Staff Password, Staff Gmail, Task Tracking, or Immutable Activity Trail)
//   - Staff Attendance Monitoring (daily marking, records, filters, print)
//   - Integrated Staff Salary Monitoring:
//       * Daily, Weekly, and Monthly salary periods
//       * Editable salary rates, periods, and corrections (preserving history)
//       * Full & partial salary payment recording with confirmation dialogs
//       * Remaining Salary = Total Salary Earned − Total Recorded Salary Payments
//       * Statuses: Paid, Partially Paid, Unpaid
//       * Filterable Salary Payment History
//   - Accepts both Philippine mobile formats (09XXXXXXXXX & 639XXXXXXXXX)
// ============================================================================

import { isSupabaseConfigured } from "../../lib/supabaseClient";
import { isUuid } from "../../services/supabaseMappers";
import { recordStaffSalaryPaymentInSupabase } from "../../services/supabaseRepository";
import { appendAuditLog } from "../../store/systemStore";
import type {
  PaymentMethod,
  StaffAttendanceRecord,
  StaffAttendanceStatus,
  StaffMember,
  StaffSalaryPayment,
  StaffSalaryPeriod,
  StaffSalaryRecord,
  StaffSalaryStatus,
} from "../../types/system.types";
import {
  computeRemainingSalary,
  computeSalaryStatus,
  roundCurrency,
} from "../../utils/calculations";
import { escapeHtml, restoreInputFocus } from "../../utils/dom";
import {
  formatLogbookDateNow,
  formatPeso,
  formatTimeNow,
  getTodayIsoDate,
} from "../../utils/formatters";
import { renderInfoTip } from "../../utils/infoTip";
import {
  PH_MOBILE_ERROR_MESSAGE,
  PH_MOBILE_EXAMPLE,
  sanitizePhMobileInput,
  validatePhMobileNumber,
} from "../../utils/phoneValidation";
import type { ModuleContext } from "../moduleTypes";
import { generateNextStaffCode } from "./staffMonitoringMetrics";

const ATTENDANCE_STATUSES: StaffAttendanceStatus[] = [
  "Present",
  "Late",
  "Half Day",
  "Absent",
  "On Leave",
];

const SALARY_PERIODS: StaffSalaryPeriod[] = ["Daily", "Weekly", "Monthly"];

function getStatusPillClass(status: StaffAttendanceStatus): string {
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

function getSalaryStatusPillClass(status: StaffSalaryStatus): string {
  if (status === "Paid") return "status-available";
  if (status === "Partially Paid") return "status-pending";
  return "status-out";
}

function defaultPeriodLabel(period: StaffSalaryPeriod): string {
  const today = getTodayIsoDate();
  if (period === "Daily") return today;
  if (period === "Weekly") return `Week of ${today}`;
  const d = new Date();
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric" });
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

export function initStaffMonitoringModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("staffMonitoringPageContent");

  // Attendance state
  let selectedDate = getTodayIsoDate();
  let historyStatusFilter: "ALL" | StaffAttendanceStatus = "ALL";
  let historyStaffFilter = "ALL";
  let searchQuery = "";

  // Salary monitoring filter state
  let salaryPeriodFilter: "ALL" | StaffSalaryPeriod = "ALL";
  let salaryStatusFilter: "ALL" | StaffSalaryStatus = "ALL";
  let salaryHistoryStaffFilter = "ALL";

  // Add / Edit Staff Pop-Up Modal state
  let staffModalOpen = false;
  let editingStaffId: string | null = null;
  let modalMobileError = "";

  // Add / Edit Salary Record Modal state
  let salaryModalOpen = false;
  let editingSalaryRecordId: string | null = null;
  let preselectedSalaryStaffId = "";

  // Record Salary Payment Modal state + double-submit guards
  let paySalaryRecordId: string | null = null;
  let isSubmittingStaff = false;
  let isSubmittingSalaryRecord = false;
  let isSubmittingSalaryPayment = false;

  function findAttendance(
    staffId: string,
    dateIso: string
  ): StaffAttendanceRecord | undefined {
    return (ctx.state.staffAttendance || []).find(
      (a) => a.staffMemberId === staffId && a.attendanceDate === dateIso
    );
  }

  function recalcSalaryRecordFromPayments(rec: StaffSalaryRecord): void {
    const payments = (ctx.state.staffSalaryPayments || []).filter(
      (p) => p.salaryRecordId === rec.id
    );
    const totalPaid = roundCurrency(
      payments.reduce((sum, p) => sum + Math.max(0, roundCurrency(p.amountPaid)), 0)
    );
    const earned = Math.max(0, roundCurrency(rec.totalEarned));
    rec.totalEarned = earned;
    rec.amountPaid = totalPaid;
    rec.remainingBalance = computeRemainingSalary(earned, totalPaid);
    rec.status = computeSalaryStatus(earned, totalPaid);
    if (payments.length > 0) {
      const sorted = [...payments].sort((a, b) =>
        b.paymentDate.localeCompare(a.paymentDate)
      );
      rec.lastPaymentDate = sorted[0].paymentDate;
    }
  }

  function render(): void {
    if (!container) return;

    const staffList = ctx.state.staffMembers || [];
    const activeStaff = staffList.filter((s) => s.accountStatus === "Active");
    const attendanceAll = ctx.state.staffAttendance || [];
    const salaryRecords = ctx.state.staffSalaryRecords || [];
    const salaryPayments = ctx.state.staffSalaryPayments || [];
    const staffNameMap = new Map(staffList.map((s) => [s.id, s]));

    // Keep computed salary totals strictly synchronized with recorded payments
    salaryRecords.forEach((rec) => recalcSalaryRecordFromPayments(rec));

    const todayRecords = attendanceAll.filter(
      (a) => a.attendanceDate === selectedDate
    );
    const presentCount = todayRecords.filter((a) => a.status === "Present").length;

    const totalSalaryEarnedAll = roundCurrency(
      salaryRecords.reduce((sum, r) => sum + r.totalEarned, 0)
    );
    const totalSalaryRemainingAll = roundCurrency(
      salaryRecords.reduce((sum, r) => sum + r.remainingBalance, 0)
    );

    // 1. Daily Attendance Marking Rows
    const dailyRowsHtml =
      activeStaff.length > 0
        ? activeStaff
            .map((staff) => {
              const rec = findAttendance(staff.id, selectedDate);
              const curStatus: StaffAttendanceStatus = rec?.status || "Present";
              const curTimeIn = rec?.timeIn || "08:00";
              const curTimeOut = rec?.timeOut || "17:00";
              const curRemarks = rec?.remarks || "";
              const isMarked = Boolean(rec);

              return `<tr data-att-staff-row="${escapeHtml(staff.id)}">
                <td>
                  <strong>${escapeHtml(staff.fullName)}</strong>
                  <div style="font-size:0.73rem;color:var(--text-muted);">${escapeHtml(staff.staffCode)} &bull; ${escapeHtml(staff.positionTitle)}</div>
                </td>
                <td>
                  <select class="toolbar-input att-status-sel" data-att-status="${escapeHtml(staff.id)}" style="width:auto;min-width:115px;">
                    ${ATTENDANCE_STATUSES.map(
                      (st) =>
                        `<option value="${st}" ${
                          curStatus === st ? "selected" : ""
                        }>${st}</option>`
                    ).join("")}
                  </select>
                </td>
                <td>
                  <input type="time" class="toolbar-input" data-att-in="${escapeHtml(staff.id)}" value="${escapeHtml(curTimeIn)}" style="width:116px;" />
                </td>
                <td>
                  <input type="time" class="toolbar-input" data-att-out="${escapeHtml(staff.id)}" value="${escapeHtml(curTimeOut)}" style="width:116px;" />
                </td>
                <td>
                  <input type="text" class="toolbar-input" data-att-remarks="${escapeHtml(staff.id)}" value="${escapeHtml(curRemarks)}" placeholder="Optional note" style="min-width:130px;" />
                </td>
                <td>
                  <button type="button" class="btn ${
                    isMarked ? "btn-light" : "btn-red"
                  } btn-sm" data-save-att-id="${escapeHtml(staff.id)}">
                    ${isMarked ? "Update" : "Mark"}
                  </button>
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:18px;">No staff registered yet. Click <strong>+ Add Staff</strong> to register staff members.</td></tr>`;

    // 2. Staff Salary Monitoring Rows
    const filteredSalaryRecords = salaryRecords.filter((r) => {
      if (salaryPeriodFilter !== "ALL" && r.salaryPeriod !== salaryPeriodFilter) {
        return false;
      }
      if (salaryStatusFilter !== "ALL" && r.status !== salaryStatusFilter) {
        return false;
      }
      return true;
    });

    const salaryRowsHtml =
      filteredSalaryRecords.length > 0
        ? filteredSalaryRecords
            .map((rec) => {
              const stf = staffNameMap.get(rec.staffMemberId);
              const isPaid = rec.status === "Paid";
              return `<tr>
                <td>
                  <strong>${escapeHtml(stf?.fullName || rec.staffMemberId)}</strong>
                  <div style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(stf?.positionTitle || rec.staffMemberId)}</div>
                </td>
                <td><strong>${formatPeso(rec.salaryRate, true)}</strong></td>
                <td>
                  <span class="module-tag tag-blue">${escapeHtml(rec.salaryPeriod)}</span>
                  <div style="font-size:0.72rem;color:var(--text-muted);margin-top:2px;">${escapeHtml(rec.periodLabel)} (${rec.unitsWorked})</div>
                </td>
                <td><strong>${formatPeso(rec.totalEarned, true)}</strong></td>
                <td><strong style="color:var(--green-text);">${formatPeso(rec.amountPaid, true)}</strong></td>
                <td><strong style="color:${
                  rec.remainingBalance > 0 ? "var(--brand-red)" : "var(--green-text)"
                };">${formatPeso(rec.remainingBalance, true)}</strong></td>
                <td>${escapeHtml(rec.lastPaymentDate || "") || "&mdash;"}</td>
                <td><span class="status-pill ${getSalaryStatusPillClass(rec.status)}">${escapeHtml(rec.status)}</span></td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;">
                    ${
                      !isPaid
                        ? `<button type="button" class="btn btn-red btn-sm" data-pay-salary-id="${escapeHtml(rec.id)}">Pay</button>`
                        : ""
                    }
                    <button type="button" class="btn btn-light btn-sm" data-edit-salary-id="${escapeHtml(rec.id)}">Edit</button>
                    <button type="button" class="btn btn-light btn-sm" data-view-sal-hist-staff="${escapeHtml(rec.staffMemberId)}">History</button>
                  </div>
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:16px;">${
            staffList.length === 0
              ? 'Register staff first using <strong>+ Add Staff</strong> to track Daily, Weekly, or Monthly salaries.'
              : 'No salary records yet. Click <strong>+ Add Salary Record</strong> to track staff earnings and payments.'
          }</td></tr>`;

    // 3. Salary Payment History Rows
    const filteredSalaryHistory = salaryPayments
      .filter((p) => {
        if (
          salaryHistoryStaffFilter !== "ALL" &&
          p.staffMemberId !== salaryHistoryStaffFilter
        ) {
          return false;
        }
        if (salaryPeriodFilter !== "ALL" && p.salaryPeriod !== salaryPeriodFilter) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.paymentDate.localeCompare(a.paymentDate));

    const salaryHistoryRowsHtml =
      filteredSalaryHistory.length > 0
        ? filteredSalaryHistory
            .slice(0, 40)
            .map((pay) => {
              const stf = staffNameMap.get(pay.staffMemberId);
              return `<tr>
                <td><strong>${escapeHtml(pay.paymentDate)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(pay.id)}</small></td>
                <td><strong>${escapeHtml(stf?.fullName || pay.staffMemberId)}</strong></td>
                <td><span class="module-tag tag-blue">${escapeHtml(pay.salaryPeriod)}</span> <small style="color:var(--text-muted);">${escapeHtml(pay.periodLabel)}</small></td>
                <td><strong style="color:var(--green-text);">${formatPeso(pay.amountPaid, true)}</strong></td>
                <td><strong style="color:${
                  pay.remainingAfter > 0 ? "var(--brand-red)" : "var(--green-text)"
                };">${formatPeso(pay.remainingAfter, true)}</strong></td>
                <td>${escapeHtml(pay.paymentMethod)}${pay.notes ? ` &bull; <small style="color:var(--text-muted);">${escapeHtml(pay.notes)}</small>` : ""}</td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:14px;">No salary payments recorded yet.</td></tr>`;

    // 4. Attendance History Table
    const filteredHistory = attendanceAll
      .filter((rec) => {
        if (
          historyStatusFilter !== "ALL" &&
          rec.status !== historyStatusFilter
        ) {
          return false;
        }
        if (
          historyStaffFilter !== "ALL" &&
          rec.staffMemberId !== historyStaffFilter
        ) {
          return false;
        }
        const q = searchQuery.trim().toLowerCase();
        if (!q) return true;
        const staff = staffNameMap.get(rec.staffMemberId);
        return (
          rec.attendanceDate.includes(q) ||
          rec.status.toLowerCase().includes(q) ||
          rec.remarks.toLowerCase().includes(q) ||
          (staff?.fullName || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => b.attendanceDate.localeCompare(a.attendanceDate));

    const historyRowsHtml =
      filteredHistory.length > 0
        ? filteredHistory
            .slice(0, 40)
            .map((rec) => {
              const stf = staffNameMap.get(rec.staffMemberId);
              return `<tr>
                <td><strong>${escapeHtml(rec.attendanceDate)}</strong></td>
                <td><strong>${escapeHtml(stf?.fullName || rec.staffMemberId)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(stf?.positionTitle || "")}</small></td>
                <td><span class="status-pill ${getStatusPillClass(rec.status)}">${escapeHtml(rec.status)}</span></td>
                <td>${escapeHtml(rec.timeIn || "") || "&mdash;"} &ndash; ${escapeHtml(rec.timeOut || "") || "&mdash;"}</td>
                <td>${escapeHtml(rec.remarks || "") || "&mdash;"}</td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:14px;">No attendance records recorded yet.</td></tr>`;

    // 5. Staff Directory Table
    const staffDirRows =
      staffList.length > 0
        ? staffList
            .map(
              (s) => `<tr>
                <td><strong>${escapeHtml(s.fullName)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(s.staffCode)}</small></td>
                <td>${escapeHtml(s.positionTitle)}</td>
                <td>${escapeHtml(s.contactNumber || "") || "&mdash;"}</td>
                <td><strong>${formatPeso(s.salaryRate || 0, true)}</strong> / ${escapeHtml(s.salaryPeriod || "Daily")}</td>
                <td>${escapeHtml(s.shiftSchedule)}</td>
                <td><span class="status-pill ${
                  s.accountStatus === "Active" ? "status-available" : "status-out"
                }">${escapeHtml(s.accountStatus)}</span></td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button type="button" class="btn btn-light btn-sm" data-quick-salary-staff="${escapeHtml(s.id)}">+ Salary</button>
                    <button type="button" class="btn btn-light btn-sm" data-edit-staff-id="${escapeHtml(s.id)}">Edit</button>
                    <button type="button" class="btn btn-danger-outline btn-sm" data-del-staff-id="${escapeHtml(s.id)}">Delete</button>
                  </div>
                </td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:14px;">No staff members registered.</td></tr>`;

    // ---------------- MODAL 1: ADD / EDIT STAFF (NO RBAC/PASSWORD/GMAIL) ----------------
    const editStaff = editingStaffId
      ? staffList.find((s) => s.id === editingStaffId)
      : undefined;
    const staffModalHtml = staffModalOpen
      ? `
      <div id="staffRegModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="staffRegModalTitle">
        <div class="jm-modal-card jm-restock-modal">
          <div class="jm-modal-head">
            <h3 id="staffRegModalTitle">${
              editStaff
                ? `Edit Staff &mdash; ${escapeHtml(editStaff.fullName)}`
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
                <label for="stfModalPosition">Position *</label>
                <input type="text" id="stfModalPosition" value="${escapeHtml(
                  editStaff?.positionTitle || ""
                )}" placeholder="e.g., Sublimation Artist" required />
              </div>
            </div>

            <div class="form-grid-2">
              <div class="field">
                <label for="stfModalMobile">Philippine Mobile *</label>
                <input type="tel" id="stfModalMobile" value="${escapeHtml(
                  editStaff?.contactNumber || ""
                )}" maxlength="13" placeholder="${PH_MOBILE_EXAMPLE}" class="${
      modalMobileError ? "input-error" : ""
    }" required />
                <span id="stfModalMobileError" class="field-error-text">${escapeHtml(modalMobileError)}</span>
              </div>
              <div class="field">
                <label for="stfModalShift">Shift Schedule</label>
                <input type="text" id="stfModalShift" value="${escapeHtml(
                  editStaff?.shiftSchedule || "Mon–Sat 8:00 AM – 5:00 PM"
                )}" />
              </div>
            </div>

            <div class="form-grid-3">
              <div class="field">
                <label for="stfModalSalaryRate">Salary Rate (\u20B1)</label>
                <input type="number" id="stfModalSalaryRate" min="0" step="0.01" value="${
                  editStaff?.salaryRate ?? 550
                }" />
              </div>
              <div class="field">
                <label for="stfModalSalaryPeriod">Salary Period</label>
                <select id="stfModalSalaryPeriod">
                  ${SALARY_PERIODS.map(
                    (p) =>
                      `<option value="${p}" ${
                        (editStaff?.salaryPeriod || "Daily") === p
                          ? "selected"
                          : ""
                      }>${p}</option>`
                  ).join("")}
                </select>
              </div>
              <div class="field">
                <label for="stfModalStatus">Status</label>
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

            <div class="jm-modal-actions">
              <button type="button" id="staffCancelModalBtn" class="btn btn-light">Cancel</button>
              <button type="submit" class="btn btn-red">${
                editStaff ? "Save Staff" : "Register Staff"
              }</button>
            </div>
          </form>
        </div>
      </div>
    `
      : "";

    // ---------------- MODAL 2: ADD / EDIT SALARY RECORD ----------------
    const editSalRec = editingSalaryRecordId
      ? salaryRecords.find((r) => r.id === editingSalaryRecordId)
      : undefined;
    const defaultSalStaff =
      editSalRec?.staffMemberId ||
      preselectedSalaryStaffId ||
      activeStaff[0]?.id ||
      staffList[0]?.id ||
      "";
    const defaultStaffObj = staffNameMap.get(defaultSalStaff);
    const defaultPeriod: StaffSalaryPeriod =
      editSalRec?.salaryPeriod || defaultStaffObj?.salaryPeriod || "Daily";
    const defaultRate = editSalRec?.salaryRate ?? defaultStaffObj?.salaryRate ?? 550;
    const defaultUnits = editSalRec?.unitsWorked ?? 1;
    const defaultEarned =
      editSalRec?.totalEarned ?? roundCurrency(defaultRate * defaultUnits);

    const salaryModalHtml = salaryModalOpen
      ? `
      <div id="salaryEditModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="salaryEditModalTitle">
        <div class="jm-modal-card jm-restock-modal">
          <div class="jm-modal-head">
            <h3 id="salaryEditModalTitle">${
              editSalRec
                ? `Edit Salary Record &mdash; ${editSalRec.id}`
                : "Add Staff Salary Record"
            }</h3>
            <button type="button" class="modal-close-btn" id="salCloseModalBtn" aria-label="Close">&times;</button>
          </div>

          <form id="salaryRecordForm" novalidate>
            <div class="form-grid-2">
              <div class="field">
                <label for="salStaffSelect">Staff Member *</label>
                <select id="salStaffSelect" ${editSalRec ? "disabled" : ""}>
                  ${staffList
                    .map(
                      (s) =>
                        `<option value="${s.id}" ${
                          defaultSalStaff === s.id ? "selected" : ""
                        }>${s.fullName} (${s.positionTitle})</option>`
                    )
                    .join("")}
                </select>
              </div>
              <div class="field">
                <label for="salPeriodSelect">Salary Period *</label>
                <select id="salPeriodSelect">
                  ${SALARY_PERIODS.map(
                    (p) =>
                      `<option value="${p}" ${
                        defaultPeriod === p ? "selected" : ""
                      }>${p}</option>`
                  ).join("")}
                </select>
              </div>
            </div>

            <div class="field">
              <label for="salPeriodLabelInput">Period Label / Date Range *</label>
              <input type="text" id="salPeriodLabelInput" value="${escapeHtml(
                editSalRec?.periodLabel || defaultPeriodLabel(defaultPeriod)
              )}" placeholder="e.g., 2026-12-03, Week of 2026-12-01, or December 2026" required />
            </div>

            <div class="form-grid-3">
              <div class="field">
                <label for="salRateInput">Salary Rate (\u20B1) *</label>
                <input type="number" id="salRateInput" min="0" step="0.01" value="${defaultRate}" required />
              </div>
              <div class="field">
                <label for="salUnitsInput">Units Worked *</label>
                <input type="number" id="salUnitsInput" min="0.5" step="0.5" value="${defaultUnits}" required />
              </div>
              <div class="field">
                <label for="salTotalEarnedInput">Total Earned (\u20B1) *</label>
                <input type="number" id="salTotalEarnedInput" min="0" step="0.01" value="${defaultEarned}" required />
              </div>
            </div>

            ${
              editSalRec
                ? `<div class="otp-notice-banner" style="margin-bottom:8px;">
                    Already Paid: <strong>${formatPeso(
                      editSalRec.amountPaid,
                      true
                    )}</strong> &bull; Prior payment history is preserved when updating this record.
                  </div>`
                : ""
            }

            <div class="field">
              <label for="salNotesInput">Notes / Correction Reason</label>
              <input type="text" id="salNotesInput" value="${escapeHtml(
                editSalRec?.notes || ""
              )}" placeholder="Optional note or reason for correction" />
            </div>

            <div class="jm-modal-actions">
              <button type="button" id="salCancelModalBtn" class="btn btn-light">Cancel</button>
              <button type="submit" class="btn btn-red">${
                editSalRec ? "Save Salary Update" : "Save Salary Record"
              }</button>
            </div>
          </form>
        </div>
      </div>
    `
      : "";

    // ---------------- MODAL 3: RECORD SALARY PAYMENT ----------------
    const payTarget = paySalaryRecordId
      ? salaryRecords.find((r) => r.id === paySalaryRecordId)
      : undefined;
    const payStaff = payTarget
      ? staffNameMap.get(payTarget.staffMemberId)
      : undefined;

    const payModalHtml = payTarget
      ? `
      <div id="salaryPayModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="salaryPayModalTitle">
        <div class="jm-modal-card">
          <div class="jm-modal-head">
            <h3 id="salaryPayModalTitle">Record Salary Payment</h3>
            <button type="button" class="modal-close-btn" id="salPayCloseBtn" aria-label="Close">&times;</button>
          </div>

          <div class="otp-notice-banner" style="margin-bottom:10px;">
            <strong>${escapeHtml(payStaff?.fullName || payTarget.staffMemberId)}</strong> &bull; ${escapeHtml(payTarget.salaryPeriod)} (${escapeHtml(payTarget.periodLabel)})<br/>
            Earned: <strong>${formatPeso(payTarget.totalEarned, true)}</strong> &bull;
            Paid: <strong style="color:var(--green-text);">${formatPeso(payTarget.amountPaid, true)}</strong> &bull;
            Remaining: <strong style="color:var(--brand-red);">${formatPeso(payTarget.remainingBalance, true)}</strong>
          </div>

          <form id="salaryPaymentForm" novalidate>
            <div class="form-grid-2">
              <div class="field">
                <label for="salPayAmountInput">Payment Amount (\u20B1) *</label>
                <input type="number" id="salPayAmountInput" min="0.01" max="${payTarget.remainingBalance}" step="0.01" value="${payTarget.remainingBalance}" required />
              </div>
              <div class="field">
                <label for="salPayDateInput">Payment Date *</label>
                <input type="date" id="salPayDateInput" value="${getTodayIsoDate()}" required />
              </div>
            </div>

            <div class="form-grid-2">
              <div class="field">
                <label for="salPayMethodSelect">Method</label>
                <select id="salPayMethodSelect">
                  <option value="Cash">Cash</option>
                  <option value="GCash">GCash</option>
                  <option value="Bank Transfer">Bank Transfer</option>
                  <option value="Maya">Maya</option>
                </select>
              </div>
              <div class="field">
                <label for="salPayNotesInput">Notes (Optional)</label>
                <input type="text" id="salPayNotesInput" placeholder="e.g., Partial cash advance or full payout" />
              </div>
            </div>

            <div class="jm-modal-actions">
              <button type="button" id="salPayCancelBtn" class="btn btn-light">Cancel</button>
              <button type="submit" class="btn btn-red">Record Payment</button>
            </div>
          </form>
        </div>
      </div>
    `
      : "";

    container.innerHTML = `
      <div class="kpi-strip compact-kpi-strip">
        <div class="kpi-box">
          <span class="kpi-label">Active Staff</span>
          <strong class="kpi-val">${activeStaff.length}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Present (${selectedDate})</span>
          <strong class="kpi-val kpi-green">${presentCount}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Total Salary Earned</span>
          <strong class="kpi-val">${formatPeso(totalSalaryEarnedAll, true)}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-label">Remaining Salary Balance</span>
          <strong class="kpi-val ${totalSalaryRemainingAll > 0 ? "kpi-red" : "kpi-green"}">${formatPeso(totalSalaryRemainingAll, true)}</strong>
        </div>
      </div>

      <!-- 1. DAILY STAFF ATTENDANCE MONITORING -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Daily Staff Attendance</h2>
            ${renderInfoTip("Record daily attendance status, time in/out, and remarks. Staff members do not have website access.")}
          </div>
          <div class="toolbar-group">
            <input type="date" id="attDatePicker" class="toolbar-input" value="${selectedDate}" />
            <button type="button" id="attSaveAllBtn" class="btn btn-light btn-sm" ${
              activeStaff.length === 0 ? "disabled" : ""
            }>Save All (${selectedDate})</button>
            <button type="button" id="openAddStaffBtn" class="btn btn-red btn-sm">+ Add Staff</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Staff Member</th>
                <th>Attendance Status</th>
                <th>Time In</th>
                <th>Time Out</th>
                <th>Remarks</th>
                <th>Save</th>
              </tr>
            </thead>
            <tbody>${dailyRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 2. STAFF SALARY MONITORING -->
      <section class="module-card" id="staffSalarySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Staff Salary Monitoring</h2>
            ${renderInfoTip("Track Daily, Weekly, and Monthly staff salaries. Remaining Salary = Total Salary Earned minus Total Recorded Salary Payments.")}
          </div>
          <div class="toolbar-group">
            <select id="salFilterPeriodSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Periods</option>
              ${SALARY_PERIODS.map(
                (p) =>
                  `<option value="${p}" ${
                    salaryPeriodFilter === p ? "selected" : ""
                  }>${p}</option>`
              ).join("")}
            </select>
            <select id="salFilterStatusSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Status</option>
              <option value="Paid" ${salaryStatusFilter === "Paid" ? "selected" : ""}>Paid</option>
              <option value="Partially Paid" ${salaryStatusFilter === "Partially Paid" ? "selected" : ""}>Partially Paid</option>
              <option value="Unpaid" ${salaryStatusFilter === "Unpaid" ? "selected" : ""}>Unpaid</option>
            </select>
            <button type="button" id="salPrintBtn" class="btn btn-light btn-sm">Print</button>
            <button type="button" id="openAddSalaryBtn" class="btn btn-red btn-sm" ${
              staffList.length === 0 ? "disabled" : ""
            }>+ Add Salary Record</button>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Staff Name</th>
                <th>Salary Rate</th>
                <th>Salary Period</th>
                <th>Total Earned</th>
                <th>Amount Paid</th>
                <th>Remaining Balance</th>
                <th>Payment Date</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>${salaryRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 3. SALARY PAYMENT HISTORY -->
      <section class="module-card" id="staffSalaryHistorySection">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Salary Payment History (${filteredSalaryHistory.length})</h2>
            ${renderInfoTip("Historical record of all staff salary payouts, partial payments, periods, and remaining balances.")}
          </div>
          <div class="toolbar-group">
            <select id="salHistoryStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${s.id}" ${
                      salaryHistoryStaffFilter === s.id ? "selected" : ""
                    }>${s.fullName}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Payment Date</th>
                <th>Staff</th>
                <th>Salary Period</th>
                <th>Amount Paid</th>
                <th>Remaining Balance</th>
                <th>Method &amp; Notes</th>
              </tr>
            </thead>
            <tbody>${salaryHistoryRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 4. ATTENDANCE RECORDS & HISTORY -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Attendance Records (${filteredHistory.length})</h2>
            ${renderInfoTip("Historical staff attendance log filterable by staff member, date, or status.")}
          </div>
          <div class="toolbar-group">
            <input type="search" id="attSearchInput" class="toolbar-input" placeholder="Search date or name..." value="${escapeHtml(searchQuery)}" />
            <select id="attHistoryStaffSel" class="toolbar-input" style="width:auto;">
              <option value="ALL">All Staff</option>
              ${staffList
                .map(
                  (s) =>
                    `<option value="${s.id}" ${
                      historyStaffFilter === s.id ? "selected" : ""
                    }>${s.fullName}</option>`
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

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Date</th><th>Staff</th><th>Status</th><th>Time In &ndash; Out</th><th>Remarks</th>
              </tr>
            </thead>
            <tbody>${historyRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- 5. REGISTERED STAFF DIRECTORY -->
      <section class="module-card">
        <div class="module-top">
          <h2>Staff Directory (${staffList.length})</h2>
        </div>
        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Staff</th><th>Position</th><th>Mobile</th><th>Salary Rate</th><th>Shift</th><th>Status</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>${staffDirRows}</tbody>
          </table>
        </div>
      </section>

      ${staffModalHtml}
      ${salaryModalHtml}
      ${payModalHtml}
    `;
  }

  function upsertAttendance(
    staffId: string,
    dateIso: string,
    status: StaffAttendanceStatus,
    timeIn: string,
    timeOut: string,
    remarks: string
  ): void {
    if (!ctx.state.staffAttendance) ctx.state.staffAttendance = [];
    const existing = findAttendance(staffId, dateIso);
    if (existing) {
      existing.status = status;
      existing.timeIn = timeIn;
      existing.timeOut = timeOut;
      existing.remarks = remarks;
      existing.updatedAt = formatTimeNow();
    } else {
      ctx.state.staffAttendance.unshift({
        id: `${staffId}_${dateIso}`,
        staffMemberId: staffId,
        attendanceDate: dateIso,
        status,
        timeIn,
        timeOut,
        remarks,
        updatedAt: formatTimeNow(),
      });
    }
  }

  // ---------------- Input Events ----------------
  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "attSearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("attSearchInput");
      return;
    }

    if (target.id === "stfModalMobile") {
      const sanitized = sanitizePhMobileInput(target.value);
      if (sanitized !== target.value) target.value = sanitized;
      const check = validatePhMobileNumber(sanitized, true);
      modalMobileError = !sanitized
        ? ""
        : check.valid
        ? ""
        : check.error || PH_MOBILE_ERROR_MESSAGE;
      target.classList.toggle("input-error", Boolean(modalMobileError));
      target.classList.toggle("input-valid", check.valid && Boolean(sanitized));
      const errEl = document.getElementById("stfModalMobileError");
      if (errEl) errEl.textContent = modalMobileError;
      return;
    }

    // Auto-calculate Total Salary Earned when editing Rate or Units
    if (target.id === "salRateInput" || target.id === "salUnitsInput") {
      const rate = Number(
        (document.getElementById("salRateInput") as HTMLInputElement | null)?.value ||
          "0"
      );
      const units = Number(
        (document.getElementById("salUnitsInput") as HTMLInputElement | null)?.value ||
          "0"
      );
      const earnedEl = document.getElementById(
        "salTotalEarnedInput"
      ) as HTMLInputElement | null;
      if (earnedEl && rate >= 0 && units >= 0) {
        earnedEl.value = String(roundCurrency(rate * units));
      }
    }
  });

  container?.addEventListener("focusout", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "stfModalMobile") {
      const check = validatePhMobileNumber(target.value, true);
      if (check.valid && check.normalized) {
        target.value = check.normalized;
        modalMobileError = "";
        target.classList.remove("input-error");
        target.classList.add("input-valid");
        const errEl = document.getElementById("stfModalMobileError");
        if (errEl) errEl.textContent = "";
      }
    }
  });

  container?.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    if (target.id === "attDatePicker") {
      selectedDate = target.value || getTodayIsoDate();
      render();
    } else if (target.id === "attHistoryStaffSel") {
      historyStaffFilter = target.value;
      render();
    } else if (target.id === "attHistoryStatusSel") {
      historyStatusFilter = target.value as "ALL" | StaffAttendanceStatus;
      render();
    } else if (target.id === "salFilterPeriodSel") {
      salaryPeriodFilter = target.value as "ALL" | StaffSalaryPeriod;
      render();
    } else if (target.id === "salFilterStatusSel") {
      salaryStatusFilter = target.value as "ALL" | StaffSalaryStatus;
      render();
    } else if (target.id === "salHistoryStaffSel") {
      salaryHistoryStaffFilter = target.value;
      render();
    } else if (target.id === "salStaffSelect") {
      const chosen = ctx.state.staffMembers.find((s) => s.id === target.value);
      if (chosen) {
        const rateEl = document.getElementById("salRateInput") as HTMLInputElement | null;
        const periodEl = document.getElementById("salPeriodSelect") as HTMLSelectElement | null;
        const labelEl = document.getElementById("salPeriodLabelInput") as HTMLInputElement | null;
        const unitsEl = document.getElementById("salUnitsInput") as HTMLInputElement | null;
        const earnedEl = document.getElementById("salTotalEarnedInput") as HTMLInputElement | null;
        const rate = chosen.salaryRate || 550;
        const period = chosen.salaryPeriod || "Daily";
        const units = Number(unitsEl?.value || "1") || 1;
        if (rateEl) rateEl.value = String(rate);
        if (periodEl) periodEl.value = period;
        if (labelEl) labelEl.value = defaultPeriodLabel(period);
        if (earnedEl) earnedEl.value = String(roundCurrency(rate * units));
      }
    } else if (target.id === "salPeriodSelect") {
      const period = target.value as StaffSalaryPeriod;
      const labelEl = document.getElementById("salPeriodLabelInput") as HTMLInputElement | null;
      if (labelEl && !editingSalaryRecordId) {
        labelEl.value = defaultPeriodLabel(period);
      }
    }
  });

  // ---------------- Click Events ----------------
  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    if (target.closest("#openAddStaffBtn")) {
      editingStaffId = null;
      modalMobileError = "";
      staffModalOpen = true;
      render();
      return;
    }

    if (
      target.closest("#staffCloseModalBtn") ||
      target.closest("#staffCancelModalBtn") ||
      target.id === "staffRegModal"
    ) {
      staffModalOpen = false;
      editingStaffId = null;
      modalMobileError = "";
      render();
      return;
    }

    if (target.closest("#openAddSalaryBtn")) {
      editingSalaryRecordId = null;
      preselectedSalaryStaffId = "";
      salaryModalOpen = true;
      render();
      return;
    }

    const quickSalBtn = target.closest(
      "[data-quick-salary-staff]"
    ) as HTMLElement | null;
    if (quickSalBtn) {
      editingSalaryRecordId = null;
      preselectedSalaryStaffId =
        quickSalBtn.getAttribute("data-quick-salary-staff") || "";
      salaryModalOpen = true;
      render();
      return;
    }

    const editSalBtn = target.closest("[data-edit-salary-id]") as HTMLElement | null;
    if (editSalBtn) {
      editingSalaryRecordId = editSalBtn.getAttribute("data-edit-salary-id");
      salaryModalOpen = true;
      render();
      return;
    }

    if (
      target.closest("#salCloseModalBtn") ||
      target.closest("#salCancelModalBtn") ||
      target.id === "salaryEditModal"
    ) {
      salaryModalOpen = false;
      editingSalaryRecordId = null;
      preselectedSalaryStaffId = "";
      render();
      return;
    }

    const paySalBtn = target.closest("[data-pay-salary-id]") as HTMLElement | null;
    if (paySalBtn) {
      paySalaryRecordId = paySalBtn.getAttribute("data-pay-salary-id");
      render();
      return;
    }

    if (
      target.closest("#salPayCloseBtn") ||
      target.closest("#salPayCancelBtn") ||
      target.id === "salaryPayModal"
    ) {
      paySalaryRecordId = null;
      render();
      return;
    }

    const histBtn = target.closest(
      "[data-view-sal-hist-staff]"
    ) as HTMLElement | null;
    if (histBtn) {
      salaryHistoryStaffFilter =
        histBtn.getAttribute("data-view-sal-hist-staff") || "ALL";
      render();
      document
        .getElementById("staffSalaryHistorySection")
        ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      return;
    }

    const editBtn = target.closest("[data-edit-staff-id]") as HTMLElement | null;
    if (editBtn) {
      editingStaffId = editBtn.getAttribute("data-edit-staff-id");
      modalMobileError = "";
      staffModalOpen = true;
      render();
      return;
    }

    const delBtn = target.closest("[data-del-staff-id]") as HTMLElement | null;
    if (delBtn) {
      const id = delBtn.getAttribute("data-del-staff-id") || "";
      const stf = ctx.state.staffMembers.find((s) => s.id === id);
      if (!stf) return;

      const ok = await ctx.confirmAction({
        title: "Delete Staff Record",
        message: `Are you sure you want to remove "${stf.fullName}" and their attendance records?`,
        confirmLabel: "Delete",
        tone: "danger",
      });
      if (!ok) return;

      ctx.state.staffMembers = ctx.state.staffMembers.filter((s) => s.id !== id);
      ctx.state.staffAttendance = (ctx.state.staffAttendance || []).filter(
        (a) => a.staffMemberId !== id
      );
      ctx.state.staffSalaryRecords = (ctx.state.staffSalaryRecords || []).filter(
        (r) => r.staffMemberId !== id
      );
      ctx.state.staffSalaryPayments = (ctx.state.staffSalaryPayments || []).filter(
        (p) => p.staffMemberId !== id
      );
      ctx.refreshAll();
      ctx.showToast(`Removed "${stf.fullName}".`);
      return;
    }

    // Mark single staff attendance
    const saveAttBtn = target.closest("[data-save-att-id]") as HTMLElement | null;
    if (saveAttBtn) {
      const staffId = saveAttBtn.getAttribute("data-save-att-id") || "";
      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      if (!stf) return;

      const statusSel = container.querySelector<HTMLSelectElement>(
        `[data-att-status="${staffId}"]`
      );
      const inEl = container.querySelector<HTMLInputElement>(
        `[data-att-in="${staffId}"]`
      );
      const outEl = container.querySelector<HTMLInputElement>(
        `[data-att-out="${staffId}"]`
      );
      const remEl = container.querySelector<HTMLInputElement>(
        `[data-att-remarks="${staffId}"]`
      );

      const status = (statusSel?.value || "Present") as StaffAttendanceStatus;
      const confirmed = await ctx.confirmAction({
        title: "Save Attendance",
        message: `Record ${stf.fullName} as "${status}" on ${selectedDate}?`,
        confirmLabel: "Confirm",
      });
      if (!confirmed) return;

      upsertAttendance(
        staffId,
        selectedDate,
        status,
        inEl?.value || "",
        outEl?.value || "",
        remEl?.value.trim() || ""
      );
      ctx.refreshAll();
      ctx.showToast(`Attendance saved for ${stf.fullName} (${status}).`);
      return;
    }

    // Save All Attendance for Selected Date
    if (target.closest("#attSaveAllBtn")) {
      const activeStaff = ctx.state.staffMembers.filter(
        (s) => s.accountStatus === "Active"
      );
      if (activeStaff.length === 0) return;

      const confirmed = await ctx.confirmAction({
        title: "Save Daily Attendance",
        message: `Save attendance records for all ${activeStaff.length} active staff member(s) on ${selectedDate}?`,
        confirmLabel: "Save All",
      });
      if (!confirmed) return;

      activeStaff.forEach((stf) => {
        const statusSel = container.querySelector<HTMLSelectElement>(
          `[data-att-status="${stf.id}"]`
        );
        const inEl = container.querySelector<HTMLInputElement>(
          `[data-att-in="${stf.id}"]`
        );
        const outEl = container.querySelector<HTMLInputElement>(
          `[data-att-out="${stf.id}"]`
        );
        const remEl = container.querySelector<HTMLInputElement>(
          `[data-att-remarks="${stf.id}"]`
        );
        upsertAttendance(
          stf.id,
          selectedDate,
          (statusSel?.value || "Present") as StaffAttendanceStatus,
          inEl?.value || "",
          outEl?.value || "",
          remEl?.value.trim() || ""
        );
      });
      ctx.refreshAll();
      ctx.showToast(`Attendance saved for ${activeStaff.length} staff member(s).`);
      return;
    }

    // Print Salary Report
    if (target.closest("#salPrintBtn")) {
      const map = new Map(ctx.state.staffMembers.map((s) => [s.id, s]));
      const rows = (ctx.state.staffSalaryRecords || [])
        .map((r) => {
          const stf = map.get(r.staffMemberId);
          return `<tr>
            <td>${escapeHtml(stf?.fullName || r.staffMemberId)}</td>
            <td>${escapeHtml(r.salaryPeriod)} (${escapeHtml(r.periodLabel)})</td>
            <td>${formatPeso(r.salaryRate, true)}</td>
            <td>${formatPeso(r.totalEarned, true)}</td>
            <td>${formatPeso(r.amountPaid, true)}</td>
            <td>${formatPeso(r.remainingBalance, true)}</td>
            <td>${escapeHtml(r.lastPaymentDate || "—")}</td>
            <td>${escapeHtml(r.status)}</td>
          </tr>`;
        })
        .join("");
      ctx.printHtml(`
        <div class="print-box">
          <div class="print-header">
            <h2>JM MAKER SPORTSWEAR &mdash; STAFF SALARY REPORT</h2>
            <p>Generated: ${new Date().toLocaleString()}</p>
          </div>
          <table class="print-table">
            <thead>
              <tr><th>Staff</th><th>Period</th><th>Rate</th><th>Earned</th><th>Paid</th><th>Remaining</th><th>Last Paid</th><th>Status</th></tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="8">No salary records.</td></tr>'}</tbody>
          </table>
        </div>
      `);
      return;
    }

    // Print Attendance Report
    if (target.closest("#attPrintBtn")) {
      const map = new Map(ctx.state.staffMembers.map((s) => [s.id, s]));
      const rows = (ctx.state.staffAttendance || [])
        .map((a) => {
          const stf = map.get(a.staffMemberId);
          return `<tr>
            <td>${escapeHtml(a.attendanceDate)}</td>
            <td>${escapeHtml(stf?.fullName || a.staffMemberId)}</td>
            <td>${escapeHtml(stf?.positionTitle || "—")}</td>
            <td>${escapeHtml(a.status)}</td>
            <td>${escapeHtml(a.timeIn || "—")} – ${escapeHtml(a.timeOut || "—")}</td>
            <td>${escapeHtml(a.remarks || "—")}</td>
          </tr>`;
        })
        .join("");
      ctx.printHtml(`
        <div class="print-box">
          <div class="print-header">
            <h2>JM MAKER SPORTSWEAR &mdash; STAFF ATTENDANCE REPORT</h2>
            <p>Generated: ${new Date().toLocaleString()}</p>
          </div>
          <table class="print-table">
            <thead>
              <tr><th>Date</th><th>Staff Name</th><th>Position</th><th>Status</th><th>Time In / Out</th><th>Remarks</th></tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="6">No attendance records.</td></tr>'}</tbody>
          </table>
        </div>
      `);
    }
  });

  // ---------------- Submit Events ----------------
  container?.addEventListener("submit", async (e) => {
    const form = e.target as HTMLFormElement;

    // 1. Add / Edit Staff Modal Submit
    if (form.id === "staffModalForm") {
      e.preventDefault();
      if (isSubmittingStaff) return;

      const fullName =
        (document.getElementById("stfModalName") as HTMLInputElement | null)?.value.trim() ||
        "";
      const positionTitle =
        (document.getElementById("stfModalPosition") as HTMLInputElement | null)?.value.trim() ||
        "";
      const mobileRaw =
        (document.getElementById("stfModalMobile") as HTMLInputElement | null)?.value.trim() ||
        "";
      const shiftSchedule =
        (document.getElementById("stfModalShift") as HTMLInputElement | null)?.value.trim() ||
        "Mon–Sat 8:00 AM – 5:00 PM";
      const salaryRate = Math.max(
        0,
        roundCurrency(
          Number(
            (document.getElementById("stfModalSalaryRate") as HTMLInputElement | null)
              ?.value || "0"
          )
        )
      );
      const salaryPeriod = (
        (document.getElementById("stfModalSalaryPeriod") as HTMLSelectElement | null)
          ?.value || "Daily"
      ) as StaffSalaryPeriod;
      const accountStatus = (
        (document.getElementById("stfModalStatus") as HTMLSelectElement | null)
          ?.value || "Active"
      ) as "Active" | "Inactive";

      if (!fullName || !positionTitle) {
        ctx.showToast("Please enter staff full name and position.");
        return;
      }

      const phoneCheck = validatePhMobileNumber(mobileRaw, true);
      if (!phoneCheck.valid) {
        modalMobileError = phoneCheck.error || PH_MOBILE_ERROR_MESSAGE;
        render();
        ctx.showToast(modalMobileError);
        return;
      }
      modalMobileError = "";

      isSubmittingStaff = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: editingStaffId ? "Update Staff Member" : "Register Staff Member",
          message: editingStaffId
            ? `Save changes for "${fullName}" (${positionTitle})?`
            : `Register "${fullName}" (${positionTitle}) in Staff Monitoring?`,
          confirmLabel: "Confirm",
        });
        if (!confirmed) return;

        if (editingStaffId) {
          const existing = ctx.state.staffMembers.find(
            (s) => s.id === editingStaffId
          );
          if (existing) {
            existing.fullName = fullName;
            existing.positionTitle = positionTitle;
            existing.contactNumber = phoneCheck.normalized;
            existing.shiftSchedule = shiftSchedule;
            existing.salaryRate = salaryRate;
            existing.salaryPeriod = salaryPeriod;
            existing.accountStatus = accountStatus;
          }
          staffModalOpen = false;
          editingStaffId = null;
          ctx.refreshAll();
          ctx.showToast(`Updated staff member "${fullName}".`);
          return;
        }

        const code = generateNextStaffCode(ctx.state.staffMembers);
        const newStaff: StaffMember = {
          id: code,
          staffCode: code,
          fullName,
          contactNumber: phoneCheck.normalized,
          positionTitle,
          roleLevel: "staff",
          availabilityStatus: "On Duty",
          accountStatus,
          shiftSchedule,
          salaryRate,
          salaryPeriod,
          permissions: {
            canManagePOS: false,
            canManageOrders: false,
            canManageInventory: false,
            canVerifyPayments: false,
            canViewReports: false,
          },
          createdAt: getTodayIsoDate(),
        };

        ctx.state.staffMembers.push(newStaff);
        staffModalOpen = false;
        editingStaffId = null;
        ctx.refreshAll();
        ctx.showToast(`Registered "${fullName}" (${code}).`);
      } finally {
        isSubmittingStaff = false;
      }
      return;
    }

    // 2. Add / Edit Salary Record Modal Submit
    if (form.id === "salaryRecordForm") {
      e.preventDefault();
      if (isSubmittingSalaryRecord) return;
      if (!ctx.state.staffSalaryRecords) ctx.state.staffSalaryRecords = [];

      const staffId =
        editingSalaryRecordId
          ? ctx.state.staffSalaryRecords.find(
              (r) => r.id === editingSalaryRecordId
            )?.staffMemberId || ""
          : (document.getElementById("salStaffSelect") as HTMLSelectElement | null)
              ?.value || "";
      const period = (
        (document.getElementById("salPeriodSelect") as HTMLSelectElement | null)
          ?.value || "Daily"
      ) as StaffSalaryPeriod;
      const periodLabel =
        (document.getElementById("salPeriodLabelInput") as HTMLInputElement | null)
          ?.value.trim() || defaultPeriodLabel(period);
      const salaryRate = Math.max(
        0,
        roundCurrency(
          Number(
            (document.getElementById("salRateInput") as HTMLInputElement | null)
              ?.value || "0"
          )
        )
      );
      const unitsWorked = Math.max(
        0.5,
        Number(
          (document.getElementById("salUnitsInput") as HTMLInputElement | null)
            ?.value || "1"
        ) || 1
      );
      const totalEarned = Math.max(
        0,
        roundCurrency(
          Number(
            (document.getElementById("salTotalEarnedInput") as HTMLInputElement | null)
              ?.value || "0"
          )
        )
      );
      const notes =
        (document.getElementById("salNotesInput") as HTMLInputElement | null)?.value.trim() ||
        "";

      const stf = ctx.state.staffMembers.find((s) => s.id === staffId);
      if (!stf) {
        ctx.showToast("Please select a valid staff member.");
        return;
      }
      if (totalEarned <= 0) {
        ctx.showToast("Total salary earned must be greater than \u20B10.");
        return;
      }

      isSubmittingSalaryRecord = true;
      try {
        if (editingSalaryRecordId) {
          const existing = ctx.state.staffSalaryRecords.find(
            (r) => r.id === editingSalaryRecordId
          );
          if (!existing) return;
          if (totalEarned < existing.amountPaid) {
            ctx.showToast(
              `Total salary earned cannot be lower than already recorded payments (${formatPeso(
                existing.amountPaid,
                true
              )}).`
            );
            return;
          }

          const ok = await ctx.confirmAction({
            title: "Update Salary Record",
            message: `Save updated ${period} salary (${formatPeso(
              totalEarned,
              true
            )}) for ${stf.fullName}?`,
            confirmLabel: "Confirm",
          });
          if (!ok) return;

          const prevEarned = existing.totalEarned;
          existing.salaryRate = salaryRate;
          existing.salaryPeriod = period;
          existing.periodLabel = periodLabel;
          existing.unitsWorked = unitsWorked;
          existing.totalEarned = totalEarned;
          existing.notes = notes;
          existing.updatedAt = formatLogbookDateNow();
          recalcSalaryRecordFromPayments(existing);

          stf.salaryRate = salaryRate;
          stf.salaryPeriod = period;

          appendAuditLog(
            ctx.state,
            "Staff Salary",
            `Updated salary record ${existing.id} for ${stf.fullName} (${formatPeso(
              prevEarned,
              true
            )} -> ${formatPeso(totalEarned, true)}).`,
            {
              actionType: "staff_admin",
              staffMemberId: stf.id,
              recordAffected: existing.id,
              previousValue: formatPeso(prevEarned, true),
              updatedValue: formatPeso(totalEarned, true),
            }
          );

          salaryModalOpen = false;
          editingSalaryRecordId = null;
          ctx.refreshAll();
          ctx.showToast(`Salary record updated for ${stf.fullName}.`);
          return;
        }

        const ok = await ctx.confirmAction({
          title: "Add Salary Record",
          message: `Create ${period} salary record of ${formatPeso(
            totalEarned,
            true
          )} for ${stf.fullName} (${periodLabel})?`,
          confirmLabel: "Confirm",
        });
        if (!ok) return;

        const newRec: StaffSalaryRecord = {
          id: generateNextSalaryRecordId(ctx.state.staffSalaryRecords),
          staffMemberId: stf.id,
          salaryRate,
          salaryPeriod: period,
          periodLabel,
          unitsWorked,
          totalEarned,
          amountPaid: 0,
          remainingBalance: totalEarned,
          status: "Unpaid",
          notes,
          updatedAt: formatLogbookDateNow(),
        };
        ctx.state.staffSalaryRecords.unshift(newRec);
        stf.salaryRate = salaryRate;
        stf.salaryPeriod = period;

        appendAuditLog(
          ctx.state,
          "Staff Salary",
          `Created ${period} salary record ${newRec.id} for ${stf.fullName} (${formatPeso(
            totalEarned,
            true
          )}).`,
          {
            actionType: "staff_admin",
            staffMemberId: stf.id,
            recordAffected: newRec.id,
          }
        );

        salaryModalOpen = false;
        preselectedSalaryStaffId = "";
        ctx.refreshAll();
        ctx.showToast(`Salary record added for ${stf.fullName}.`);
      } finally {
        isSubmittingSalaryRecord = false;
      }
      return;
    }

    // 3. Record Salary Payment Modal Submit (Atomic RPC + Double-Submit Lock)
    if (form.id === "salaryPaymentForm") {
      e.preventDefault();
      if (isSubmittingSalaryPayment || !paySalaryRecordId) return;
      const rec = (ctx.state.staffSalaryRecords || []).find(
        (r) => r.id === paySalaryRecordId
      );
      if (!rec) return;

      const stf = ctx.state.staffMembers.find((s) => s.id === rec.staffMemberId);
      const amount = roundCurrency(
        Number(
          (document.getElementById("salPayAmountInput") as HTMLInputElement | null)
            ?.value || "0"
        )
      );
      const paymentDate =
        (document.getElementById("salPayDateInput") as HTMLInputElement | null)
          ?.value || getTodayIsoDate();
      const paymentMethod = (
        (document.getElementById("salPayMethodSelect") as HTMLSelectElement | null)
          ?.value || "Cash"
      ) as PaymentMethod;
      const notes =
        (document.getElementById("salPayNotesInput") as HTMLInputElement | null)?.value.trim() ||
        "";

      if (amount <= 0) {
        ctx.showToast("Payment amount must be greater than \u20B10.");
        return;
      }
      if (amount > rec.remainingBalance) {
        ctx.showToast(
          `Payment cannot exceed remaining salary balance (${formatPeso(
            rec.remainingBalance,
            true
          )}).`
        );
        return;
      }

      isSubmittingSalaryPayment = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: "Confirm Salary Payment",
          message: `Are you sure you want to record a ${paymentMethod} salary payment of ${formatPeso(
            amount,
            true
          )} for ${stf?.fullName || rec.staffMemberId} (${rec.salaryPeriod} — ${
            rec.periodLabel
          })?`,
          confirmLabel: "Confirm",
        });
        if (!confirmed) return;

        let paymentCode = generateNextSalaryPaymentId(
          ctx.state.staffSalaryPayments || []
        );

        // Execute atomic PostgreSQL RPC with FOR UPDATE lock when synced with Supabase
        if (isSupabaseConfigured() && isUuid(rec.dbId)) {
          const rpcRes = await recordStaffSalaryPaymentInSupabase({
            salaryRecordId: rec.dbId,
            amount,
            paymentDate,
            paymentMethod,
            notes,
          });
          if (!rpcRes.success || !rpcRes.data) {
            ctx.showToast(
              rpcRes.error ||
                "Server safeguard rejected this salary payment. Please refresh and try again."
            );
            return;
          }
          paymentCode = rpcRes.data.paymentCode;
        }

        if (!ctx.state.staffSalaryPayments) ctx.state.staffSalaryPayments = [];
        const nextPaid = roundCurrency(rec.amountPaid + amount);
        const remainingAfter = computeRemainingSalary(rec.totalEarned, nextPaid);

        const payment: StaffSalaryPayment = {
          id: paymentCode,
          salaryRecordId: rec.id,
          staffMemberId: rec.staffMemberId,
          salaryPeriod: rec.salaryPeriod,
          periodLabel: rec.periodLabel,
          amountPaid: amount,
          remainingAfter,
          paymentDate,
          paymentMethod,
          notes,
          recordedAt: formatLogbookDateNow(),
        };

        ctx.state.staffSalaryPayments.unshift(payment);
        rec.lastPaymentDate = paymentDate;
        rec.updatedAt = formatLogbookDateNow();
        recalcSalaryRecordFromPayments(rec);

        appendAuditLog(
          ctx.state,
          "Staff Salary",
          `Recorded ${paymentMethod} salary payment ${payment.id} of ${formatPeso(
            amount,
            true
          )} for ${stf?.fullName || rec.staffMemberId}. Status: ${rec.status}.`,
          {
            actionType: "payment",
            staffMemberId: rec.staffMemberId,
            recordAffected: rec.id,
            updatedValue: `Paid ${formatPeso(rec.amountPaid, true)} / Remaining ${formatPeso(
              rec.remainingBalance,
              true
            )} (${rec.status})`,
          }
        );

        paySalaryRecordId = null;
        ctx.refreshAll();
        ctx.showToast(
          `Recorded ${formatPeso(amount, true)} salary payment (${rec.status}).`
        );
      } finally {
        isSubmittingSalaryPayment = false;
      }
    }
  });

  return { render };
}
