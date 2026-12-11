// ============================================================================
// JM MAKER SPORTSWEAR — STAFF MONITORING METRICS & PRINT REPORT BUILDER
// Pure computation helpers for per-staff task completion rates, activity
// counts, permission badges, and printable accountability reports.
// ============================================================================

import type {
  AuditActionType,
  AuditLogEntry,
  StaffMember,
  StaffPermissions,
} from "../../types/system.types";
import { escapeHtml } from "../../utils/dom";

export interface StaffPerformanceRow {
  staff: StaffMember;
  totalTasks: number;
  pendingTasks: number;
  inProgressTasks: number;
  completedTasks: number;
  completionRatePct: number;
  loggedActionsCount: number;
  lastActivityTime: string;
}

export function computeStaffPerformance(
  staffMembers: StaffMember[],
  auditLogs: AuditLogEntry[]
): StaffPerformanceRow[] {
  return staffMembers.map((staff) => {
    const actorLogs = auditLogs.filter(
      (a) =>
        a.staffMemberId === staff.id ||
        (a.actorName &&
          a.actorName.trim().toLowerCase() === staff.fullName.trim().toLowerCase())
    );

    return {
      staff,
      totalTasks: 0,
      pendingTasks: 0,
      inProgressTasks: 0,
      completedTasks: 0,
      completionRatePct: 0,
      loggedActionsCount: actorLogs.length,
      lastActivityTime: actorLogs[0]?.timestamp || staff.lastLoginAt || "No activity yet",
    };
  });
}

export function formatPermissionLabels(perms: StaffPermissions): string[] {
  const labels: string[] = [];
  if (perms.canManagePOS) labels.push("POS");
  if (perms.canManageOrders) labels.push("Orders");
  if (perms.canManageInventory) labels.push("Inventory");
  if (perms.canVerifyPayments) labels.push("Payments");
  if (perms.canViewReports) labels.push("Reports");
  return labels;
}

export function formatActionTypeLabel(type?: AuditActionType): string {
  switch (type) {
    case "login":
      return "User Login";
    case "logout":
      return "User Logout";
    case "order_update":
      return "Order Update";
    case "inventory_update":
      return "Inventory Update";
    case "price_change":
      return "Price Change";
    case "payment":
      return "Payment / Sales";
    case "backup":
      return "Backup & Restore";
    case "staff_admin":
      return "Staff & Access";
    case "security":
      return "Session & Security";
    default:
      return "System Activity";
  }
}

export function generateNextStaffCode(existing: StaffMember[]): string {
  const used = new Set(
    existing
      .map((s) => Number.parseInt(s.staffCode.replace(/\D/g, ""), 10))
      .filter((n) => !Number.isNaN(n))
  );
  let next = used.size > 0 ? Math.max(...used) + 1 : 1;
  while (used.has(next)) next += 1;
  return `STF-${String(next).padStart(3, "0")}`;
}

export function buildPrintableStaffMonitoringReportHtml(
  perfRows: StaffPerformanceRow[],
  auditLogs: AuditLogEntry[]
): string {
  const staffTableRows =
    perfRows.length > 0
      ? perfRows
          .map(
            (r) => `<tr>
              <td><strong>${escapeHtml(r.staff.staffCode)}</strong></td>
              <td>${escapeHtml(r.staff.fullName)}</td>
              <td>${escapeHtml(r.staff.positionTitle)} (${escapeHtml(r.staff.roleLevel)})</td>
              <td>${escapeHtml(r.staff.availabilityStatus)} / ${escapeHtml(r.staff.accountStatus)}</td>
              <td>${r.loggedActionsCount}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="5">No staff members registered yet.</td></tr>`;

  const logRows =
    auditLogs.length > 0
      ? auditLogs
          .slice(0, 30)
          .map((a) => {
            const diffText =
              a.previousValue || a.updatedValue
                ? `${a.previousValue || "—"} → ${a.updatedValue || "—"}`
                : "—";
            return `<tr>
              <td>${escapeHtml(a.timestamp)}</td>
              <td>${escapeHtml(a.actorName || "JM Maker Owner/Manager")}</td>
              <td>${escapeHtml(formatActionTypeLabel(a.actionType))}</td>
              <td>${escapeHtml(a.module)}${a.recordAffected ? ` (${escapeHtml(a.recordAffected)})` : ""}</td>
              <td>${escapeHtml(diffText)}</td>
              <td>${escapeHtml(a.action)}</td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="6">No audit trail activity recorded yet.</td></tr>`;

  return `
    <div class="print-box">
      <div class="print-header">
        <h2>JM MAKER SPORTSWEAR — STAFF MONITORING &amp; AUDIT TRAIL REPORT</h2>
        <p>Generated: ${new Date().toLocaleString()}</p>
      </div>
      <h3>1. Staff Directory &amp; Logged Activity</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Code</th>
            <th>Staff Member</th>
            <th>Position / Role</th>
            <th>Status</th>
            <th>Logged Actions</th>
          </tr>
        </thead>
        <tbody>${staffTableRows}</tbody>
      </table>
      <h3 style="margin-top:14px;">2. Immutable Activity &amp; Login Audit Trail (Latest 30)</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>User / Actor</th>
            <th>Event Type</th>
            <th>Module &amp; Record</th>
            <th>Previous → Updated</th>
            <th>Action Details</th>
          </tr>
        </thead>
        <tbody>${logRows}</tbody>
      </table>
    </div>
  `;
}
