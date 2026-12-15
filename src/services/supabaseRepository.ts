// ============================================================================
// JM MAKER SPORTSWEAR — SUPABASE POSTGRESQL REPOSITORY & REALTIME SYNC
// Bridges the normalized Supabase PostgreSQL schema with the dashboard and
// buyer portal while preserving fast optimistic UX and strict RLS security.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import { createEmptySystemState } from "../store/systemStore";
import { getTodayIsoDate } from "../utils/formatters";
import type {
  AuditLogRow,
  CustomerRow,
  CustomOrderRow,
  InventoryItemRow,
  InventoryItemSizeRow,
  InventoryMovementRow,
  NotificationRow,
  OrderFulfillmentChecklistRow,
  OrderSizeItemRow,
  OwnerProfileRow,
  OwnerVerificationMethodRow,
  PaymentProofSubmissionRow,
  PaymentVerificationLinkRow,
  SalesLogbookRow,
  StaffAttendanceRow,
  StaffMemberRow,
  StaffOvertimeRecordRow,
  StaffSalaryPaymentRow,
  StaffSalaryRecordRow,
} from "../types/database.types";
import type {
  InventoryItem,
  InventoryMovementType,
  OwnerAvatarConfig,
  OwnerVerificationMethod,
  PaymentProofSubmission,
  PaymentVerificationLink,
  StockCondition,
  SystemState,
} from "../types/system.types";
import { logError, logWarn } from "../utils/logger";
import type { ResolvedVerificationLink } from "./paymentLinkService";
import type { ServiceResult } from "./paymentProofService";
import type { TokenizedSubmissionPayload } from "./paymentValidation";
import {
  isUuid,
  mapAuditLogRowToDomain,
  mapBreakdownToSizeInserts,
  mapCustomerRowToDomain,
  mapInventoryMovementRowToDomain,
  mapInventoryRowToDomain,
  mapNotificationRowToDomain,
  mapOrderRowToDomain,
  mapOwnerProfileToAvatarConfig,
  mapPaymentLinkRowToDomain,
  mapPaymentProofRowToDomain,
  mapSalesLogbookRowToDomain,
  mapStaffAttendanceRowToDomain,
  mapStaffMemberRowToDomain,
  mapStaffOvertimeRowToDomain,
  mapStaffSalaryPaymentRowToDomain,
  mapStaffSalaryRecordRowToDomain,
  mapVerificationMethodRowToDomain,
} from "./supabaseMappers";

export interface HydratedOwnerBundle {
  state: SystemState;
  profile: OwnerProfileRow | null;
  avatarConfig: OwnerAvatarConfig | null;
  storeOwnerId: string;
}

// Shared Store Workspace ID cache (all authorized admin accounts share one canonical workspace)
let cachedStoreWorkspaceOwnerId: string | null = null;
let lastLocalSyncCompletedAt = 0;
let activeLocalSyncCount = 0;
const fullyHydratedOwnerIds = new Set<string>();

export function hasCompletedSupabaseHydration(ownerId: string): boolean {
  return fullyHydratedOwnerIds.has(ownerId);
}

export function clearCachedStoreWorkspaceOwnerId(): void {
  cachedStoreWorkspaceOwnerId = null;
}

export async function resolveStoreWorkspaceOwnerId(
  fallbackOwnerId: string
): Promise<string> {
  if (cachedStoreWorkspaceOwnerId) return cachedStoreWorkspaceOwnerId;
  if (!supabase || !fallbackOwnerId) return fallbackOwnerId;
  try {
    const { data, error } = await supabase.rpc("get_store_workspace_owner_id");
    if (!error && typeof data === "string" && isUuid(data)) {
      cachedStoreWorkspaceOwnerId = data;
      return data;
    }
  } catch (err) {
    logWarn("SupabaseRepo", "Falling back to personal ownerId for workspace.", err);
  }
  return fallbackOwnerId;
}

/**
 * Loads the complete shared JM Maker store workspace from Supabase PostgreSQL
 * while loading personal profile/theme/avatar preferences for `personalOwnerId`.
 */
export async function fetchFullSystemStateFromSupabase(
  personalOwnerId: string
): Promise<HydratedOwnerBundle | null> {
  if (!supabase || !personalOwnerId) return null;

  await syncQueue;

  const storeOwnerId = await resolveStoreWorkspaceOwnerId(personalOwnerId);

  const [
    profileRes,
    customersRes,
    staffRes,
    ordersRes,
    sizesRes,
    checklistsRes,
    inventoryRes,
    invSizesRes,
    movementsRes,
    attendanceRes,
    overtimeRes,
    salaryRecsRes,
    salaryPaysRes,
    linksRes,
    proofsRes,
    logbookRes,
    notifsRes,
    auditsRes,
  ] = await Promise.all([
    supabase
      .from("owner_profiles")
      .select("*")
      .eq("id", personalOwnerId)
      .maybeSingle(),
    supabase
      .from("customers")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("staff_members")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: true }),
    supabase
      .from("custom_orders")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("order_size_items")
      .select("*")
      .eq("owner_id", storeOwnerId),
    supabase
      .from("order_fulfillment_checklists")
      .select("*")
      .eq("owner_id", storeOwnerId),
    supabase
      .from("inventory_items")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("inventory_item_sizes")
      .select("*")
      .eq("owner_id", storeOwnerId),
    supabase
      .from("inventory_movements")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false })
      .limit(200),
    supabase
      .from("staff_attendance_records")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("attendance_date", { ascending: false })
      .limit(500),
    supabase
      .from("staff_overtime_records")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("overtime_date", { ascending: false })
      .limit(500),
    supabase
      .from("staff_salary_records")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("updated_at", { ascending: false }),
    supabase
      .from("staff_salary_payments")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("payment_date", { ascending: false })
      .limit(500),
    supabase
      .from("payment_verification_links")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("payment_proof_submissions")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("submitted_at", { ascending: false }),
    supabase
      .from("sales_transactions")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("recorded_at", { ascending: false }),
    supabase
      .from("notifications")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(300),
  ]);

  const hydrationErrors = [
    { tableName: "owner_profiles", error: profileRes.error },
    { tableName: "customers", error: customersRes.error },
    { tableName: "staff_members", error: staffRes.error },
    { tableName: "custom_orders", error: ordersRes.error },
    { tableName: "order_size_items", error: sizesRes.error },
    { tableName: "order_fulfillment_checklists", error: checklistsRes.error },
    { tableName: "inventory_items", error: inventoryRes.error },
    { tableName: "inventory_item_sizes", error: invSizesRes.error },
    { tableName: "inventory_movements", error: movementsRes.error },
    { tableName: "staff_attendance_records", error: attendanceRes.error },
    { tableName: "staff_overtime_records", error: overtimeRes.error },
    { tableName: "staff_salary_records", error: salaryRecsRes.error },
    { tableName: "staff_salary_payments", error: salaryPaysRes.error },
    { tableName: "payment_verification_links", error: linksRes.error },
    { tableName: "payment_proof_submissions", error: proofsRes.error },
    { tableName: "sales_transactions", error: logbookRes.error },
    { tableName: "notifications", error: notifsRes.error },
    { tableName: "audit_logs", error: auditsRes.error },
  ].filter((result) => Boolean(result.error));

  for (const { tableName, error } of hydrationErrors) {
    logError("SupabaseRepo", `Failed loading ${tableName} during hydration.`, error);
  }

  if (hydrationErrors.length > 0) {
    logWarn(
      "SupabaseRepo",
      "Refusing to hydrate partial state; Supabase sync remains disabled until a complete read succeeds."
    );
    return null;
  }

  const profile = (profileRes.data as OwnerProfileRow | null) || null;
  const customerRows = (customersRes.data || []) as CustomerRow[];
  const staffRows = (staffRes.data || []) as StaffMemberRow[];
  const attendanceRows = (attendanceRes.data || []) as StaffAttendanceRow[];
  const overtimeRows = (overtimeRes.data || []) as StaffOvertimeRecordRow[];
  const salaryRecordRows = (salaryRecsRes.data || []) as StaffSalaryRecordRow[];
  const salaryPaymentRows = (salaryPaysRes.data || []) as StaffSalaryPaymentRow[];
  const orderRows = (ordersRes.data || []) as CustomOrderRow[];
  const sizeRows = (sizesRes.data || []) as OrderSizeItemRow[];
  const checklistRows = (checklistsRes.data || []) as OrderFulfillmentChecklistRow[];
  const inventoryRows = (inventoryRes.data || []) as InventoryItemRow[];
  const invSizeRows = (invSizesRes.data || []) as InventoryItemSizeRow[];
  const movementRows = (movementsRes.data || []) as InventoryMovementRow[];
  const linkRows = (linksRes.data || []) as PaymentVerificationLinkRow[];
  const proofRows = (proofsRes.data || []) as PaymentProofSubmissionRow[];
  const logbookRows = (logbookRes.data || []) as SalesLogbookRow[];
  const notifRows = (notifsRes.data || []) as NotificationRow[];
  const auditRows = (auditsRes.data || []) as AuditLogRow[];

  const customerUuidToCode = new Map<string, string>();
  const customers = customerRows.map((row) => {
    customerUuidToCode.set(row.id, row.customer_code);
    return mapCustomerRowToDomain(row);
  });

  const staffUuidToCode = new Map<string, string>();
  const staffMembers = staffRows.map((row) => {
    staffUuidToCode.set(row.id, row.staff_code);
    return mapStaffMemberRowToDomain(row);
  });

  const sizesByOrderId = new Map<string, OrderSizeItemRow[]>();
  for (const s of sizeRows) {
    const arr = sizesByOrderId.get(s.order_id) || [];
    arr.push(s);
    sizesByOrderId.set(s.order_id, arr);
  }

  const checklistByOrderId = new Map<string, OrderFulfillmentChecklistRow>();
  for (const c of checklistRows) {
    checklistByOrderId.set(c.order_id, c);
  }

  const orderUuidToCode = new Map<string, string>();
  const orders = orderRows.map((row) => {
    orderUuidToCode.set(row.id, row.order_code);
    return mapOrderRowToDomain(
      row,
      sizesByOrderId.get(row.id) || [],
      checklistByOrderId.get(row.id),
      staffUuidToCode,
      customerUuidToCode
    );
  });

  const invSizesByItemId = new Map<string, InventoryItemSizeRow[]>();
  for (const s of invSizeRows) {
    const arr = invSizesByItemId.get(s.inventory_item_id) || [];
    arr.push(s);
    invSizesByItemId.set(s.inventory_item_id, arr);
  }

  const invUuidToSku = new Map<string, string>();
  const inventory = inventoryRows.map((row) => {
    invUuidToSku.set(row.id, row.sku_code);
    return mapInventoryRowToDomain(
      row,
      orderUuidToCode,
      invSizesByItemId.get(row.id)
    );
  });

  const inventoryMovements = movementRows.map((row) =>
    mapInventoryMovementRowToDomain(row, invUuidToSku, orderUuidToCode)
  );

  const linkIdToToken = new Map<string, string>();
  for (const l of linkRows) {
    linkIdToToken.set(l.id, l.token);
  }

  const latestSubByLinkId = new Map<string, string>();
  for (const p of proofRows) {
    if (!latestSubByLinkId.has(p.verification_link_id)) {
      latestSubByLinkId.set(p.verification_link_id, p.id);
    }
  }

  const paymentVerificationLinks = linkRows.map((row) =>
    mapPaymentLinkRowToDomain(row, latestSubByLinkId.get(row.id))
  );
  const paymentProofSubmissions = proofRows.map((row) =>
    mapPaymentProofRowToDomain(row, linkIdToToken)
  );
  const salesLogbook = logbookRows.map((row) =>
    mapSalesLogbookRowToDomain(row, invUuidToSku, customerUuidToCode)
  );
  const notifications = notifRows.map((row) => {
    lastSyncedNotifReadState.set(row.id, Boolean(row.is_read));
    return mapNotificationRowToDomain(row, orderUuidToCode);
  });
  const auditLogs = auditRows.map((row) =>
    mapAuditLogRowToDomain(row, staffUuidToCode, orderUuidToCode)
  );

  const staffAttendance = attendanceRows.map((row) =>
    mapStaffAttendanceRowToDomain(row, staffUuidToCode)
  );

  const salaryUuidToCode = new Map<string, string>();
  const staffSalaryRecords = salaryRecordRows.map((row) => {
    salaryUuidToCode.set(row.id, row.record_code);
    return mapStaffSalaryRecordRowToDomain(row, staffUuidToCode);
  });

  const staffOvertimeRecords = overtimeRows.map((row) =>
    mapStaffOvertimeRowToDomain(row, staffUuidToCode, salaryUuidToCode)
  );

  const staffSalaryPayments = salaryPaymentRows.map((row) =>
    mapStaffSalaryPaymentRowToDomain(row, staffUuidToCode, salaryUuidToCode)
  );

  const empty = createEmptySystemState();
  const state: SystemState = {
    ...empty,
    customers,
    selectedOrderId: orders[0]?.id || "",
    orders,
    inventory,
    inventoryMovements,
    staffMembers,
    staffAttendance,
    staffOvertimeRecords,
    staffSalaryRecords,
    staffSalaryPayments,
    storePaymentLink: profile?.store_payment_link || "",
    storePaymentLinkLabel:
      profile?.store_payment_link_label ||
      "Official JM Maker Customer Payment Link",
    paymentVerificationLinks,
    paymentProofSubmissions,
    salesLogbook,
    notifications,
    auditLogs,
    lastBackupTime: profile?.last_backup_at
      ? new Date(profile.last_backup_at).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })
      : "Not yet backed up",
  };

  fullyHydratedOwnerIds.add(personalOwnerId);
  return {
    state,
    profile,
    avatarConfig: profile ? mapOwnerProfileToAvatarConfig(profile) : null,
    storeOwnerId,
  };
}

// Serialized sync queue + trailing debounce so rapid UI edits coalesce cleanly
let syncQueue: Promise<void> = Promise.resolve();
let debounceSyncTimer: number | undefined;
let pendingSyncArgs: { ownerId: string; state: SystemState } | null = null;
const lastSyncedNotifReadState = new Map<string, boolean>();

/**
 * Persists the current in-memory SystemState cleanly to all normalized
 * Supabase PostgreSQL tables while respecting FK dependency ordering.
 */
export function queueSupabaseStateSync(
  ownerId: string,
  state: SystemState
): Promise<void> {
  if (!isSupabaseConfigured() || !ownerId) return Promise.resolve();
  syncQueue = syncQueue
    .then(() => syncSystemStateToSupabase(ownerId, state))
    .catch((err) => {
      logError("SupabaseSync", "Background sync encountered an error.", err);
    });
  return syncQueue;
}

/**
 * Debounces background Supabase sync calls (default 350ms) so bursts of edits
 * coalesce into a single ordered sync pass without stalling the UI.
 */
export function scheduleSupabaseStateSync(
  ownerId: string,
  state: SystemState,
  delayMs = 350
): void {
  if (!isSupabaseConfigured() || !ownerId) return;
  pendingSyncArgs = { ownerId, state };
  if (debounceSyncTimer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(debounceSyncTimer);
  }
  if (typeof window === "undefined") {
    void queueSupabaseStateSync(ownerId, state);
    pendingSyncArgs = null;
    return;
  }
  debounceSyncTimer = window.setTimeout(() => {
    debounceSyncTimer = undefined;
    const args = pendingSyncArgs;
    pendingSyncArgs = null;
    if (args) {
      void queueSupabaseStateSync(args.ownerId, args.state);
    }
  }, delayMs);
}

/** Immediately flushes any pending debounced sync (e.g., before Sign Out). */
export function flushSupabaseStateSync(
  ownerId?: string,
  state?: SystemState
): Promise<void> {
  if (debounceSyncTimer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(debounceSyncTimer);
    debounceSyncTimer = undefined;
  }
  const args = pendingSyncArgs || (ownerId && state ? { ownerId, state } : null);
  pendingSyncArgs = null;
  if (!args) return syncQueue;
  return queueSupabaseStateSync(args.ownerId, args.state);
}

function parseDisplayDateToIso(display?: string): string | null {
  if (!display) return null;
  const cleaned = display.replace(/\s*\u2022\s*/g, " ").trim();
  const parsed = new Date(cleaned);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function syncSystemStateToSupabase(
  personalOwnerId: string,
  state: SystemState
): Promise<void> {
  if (!supabase || !personalOwnerId) return;
  if (!fullyHydratedOwnerIds.has(personalOwnerId)) {
    logWarn(
      "SupabaseSync",
      "Skipped state sync because this owner has not completed a full Supabase hydration."
    );
    return;
  }

  activeLocalSyncCount += 1;
  try {
    const ownerId = await resolveStoreWorkspaceOwnerId(personalOwnerId);
    const todayIso = getTodayIsoDate();

    await syncSystemStateToSupabaseInner(ownerId, personalOwnerId, todayIso, state);
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

async function syncSystemStateToSupabaseInner(
  ownerId: string,
  personalOwnerId: string,
  todayIso: string,
  state: SystemState
): Promise<void> {
  if (!supabase || !ownerId) return;

  // 0a. Upsert customers directory first so custom_orders and sales_transactions can reference UUIDs
  const customerCodeToUuid = new Map<string, string>();
  if ((state.customers || []).length > 0) {
    const custPayloads = state.customers.map((c) => ({
      owner_id: ownerId,
      customer_code: c.customerCode || c.id,
      full_name: c.fullName,
      contact_number: c.contactNumber || "",
      email: c.email || "",
      organization: c.organization || "",
      notes: c.notes || "",
    }));
    const { data: upsertedCusts, error: custErr } = await supabase
      .from("customers")
      .upsert(custPayloads, { onConflict: "owner_id,customer_code" })
      .select("id, customer_code");

    if (custErr) {
      logWarn("SupabaseSync", "Failed syncing customers.", custErr);
    } else {
      for (const row of upsertedCusts || []) {
        customerCodeToUuid.set(row.customer_code, row.id);
      }
      state.customers.forEach((c) => {
        const uid = customerCodeToUuid.get(c.customerCode || c.id);
        if (uid) c.dbId = uid;
      });
    }
  }

  // 0b. Upsert staff_members first so custom_orders, staff_tasks, and audit_logs can reference UUIDs
  const staffCodeToUuid = new Map<string, string>();
  let staffSyncFailed = false;
  if (state.staffMembers.length > 0) {
    // Preserve existing auth_user_id links so Owner sync never wipes Staff Portal accounts!
    const existingStaffAuthByCode = new Map<string, string>();
    const { data: existingAuthRows } = await supabase
      .from("staff_members")
      .select("staff_code, auth_user_id")
      .eq("owner_id", ownerId);
    for (const r of existingAuthRows || []) {
      if (r.staff_code && r.auth_user_id) {
        existingStaffAuthByCode.set(r.staff_code, r.auth_user_id);
      }
    }

    const staffPayloads = state.staffMembers.map((s) => {
      const preservedAuthId = isUuid(s.authUserId)
        ? s.authUserId
        : existingStaffAuthByCode.get(s.staffCode || s.id) || null;
      if (preservedAuthId && !s.authUserId) {
        s.authUserId = preservedAuthId;
      }
      return {
        owner_id: ownerId,
        auth_user_id: preservedAuthId,
        staff_code: s.staffCode || s.id,
        full_name: s.fullName,
        age:
          typeof s.age === "number" && Number.isFinite(s.age) && s.age >= 13 && s.age <= 120
            ? Math.floor(s.age)
            : null,
        address: s.address || "",
        registered_date:
          s.registeredDate && /^\d{4}-\d{2}-\d{2}$/.test(s.registeredDate)
            ? s.registeredDate
            : todayIso,
        email: s.email?.trim() ? s.email.trim().toLowerCase() : null,
        contact_number: s.contactNumber || "",
        position_title: s.positionTitle,
        role_level: s.roleLevel,
        availability_status: s.availabilityStatus,
        account_status: s.accountStatus,
        shift_schedule: s.shiftSchedule || "Mon–Sat 8:00 AM – 5:00 PM",
        salary_rate: Math.max(0, Number(s.salaryRate) || 0),
        salary_period: s.salaryPeriod || "Daily",
        pay_basis: s.payBasis || "Daily Rate",
        perm_pos: Boolean(s.permissions.canManagePOS),
        perm_orders: Boolean(s.permissions.canManageOrders),
        perm_inventory: Boolean(s.permissions.canManageInventory),
        perm_payments: Boolean(s.permissions.canVerifyPayments),
        perm_discounts: Boolean(s.permissions.canApplyDiscounts ?? true),
        perm_reports: Boolean(s.permissions.canViewReports),
        last_login_at: parseDisplayDateToIso(s.lastLoginAt),
      };
    });

    let { data: upsertedStaff, error: staffErr } = await supabase
      .from("staff_members")
      .upsert(staffPayloads, { onConflict: "owner_id,staff_code" })
      .select("id, staff_code");

    if (
      staffErr &&
      /age|address|registered_date|pay_basis|salary_rate|salary_period|perm_discounts|column/i.test(
        staffErr.message || ""
      )
    ) {
      const legacyPayloads = staffPayloads.map(
        ({
          age: _age,
          address: _addr,
          registered_date: _rd,
          pay_basis: _pb,
          salary_rate: _sr,
          salary_period: _sp,
          perm_discounts: _pd,
          ...rest
        }) => rest
      );
      const retry = await supabase
        .from("staff_members")
        .upsert(legacyPayloads, { onConflict: "owner_id,staff_code" })
        .select("id, staff_code");
      upsertedStaff = retry.data;
      staffErr = retry.error;
    }

    if (staffErr) {
      staffSyncFailed = true;
      logWarn("SupabaseSync", "Failed syncing staff_members.", staffErr);
    } else {
      for (const row of upsertedStaff || []) {
        staffCodeToUuid.set(row.staff_code, row.id);
      }
      state.staffMembers.forEach((s) => {
        const uid = staffCodeToUuid.get(s.staffCode || s.id);
        if (uid) s.dbId = uid;
      });
    }
  }

  // Reconcile removed staff only after a successful read and upsert.
  if (!staffSyncFailed && fullyHydratedOwnerIds.has(personalOwnerId)) {
    const activeStaffCodes = new Set(
      state.staffMembers.map((s) => s.staffCode || s.id)
    );
    const { data: existingStaffRows, error: existingStaffErr } = await supabase
      .from("staff_members")
      .select("id, staff_code")
      .eq("owner_id", ownerId);
    if (existingStaffErr) {
      logWarn("SupabaseSync", "Could not read staff_members for reconciliation.", existingStaffErr);
    } else {
      const staffIdsToDelete = (existingStaffRows || [])
        .filter((r) => !activeStaffCodes.has(r.staff_code))
        .map((r) => r.id);
      if (staffIdsToDelete.length > 0) {
        const { error: deleteStaffErr } = await supabase
          .from("staff_members")
          .delete()
          .in("id", staffIdsToDelete);
        if (deleteStaffErr) {
          logWarn("SupabaseSync", "Failed reconciling removed staff records.", deleteStaffErr);
        }
      }
    }
  }

  // 0c. Sync staff_attendance_records (Migrations 006 & 014)
  const attendanceKeyToUuid = new Map<string, string>();
  (state.staffAttendance || []).forEach((att) => {
    if (isUuid(att.dbId)) {
      attendanceKeyToUuid.set(att.id, att.dbId);
      attendanceKeyToUuid.set(att.dbId, att.dbId);
    }
  });
  if ((state.staffAttendance || []).length > 0) {
    const attPayloads = state.staffAttendance
      .map((att) => {
        const sUuid = staffCodeToUuid.get(att.staffMemberId);
        if (!sUuid) return null;
        return {
          owner_id: ownerId,
          staff_member_id: sUuid,
          attendance_date: att.attendanceDate,
          status: att.status,
          time_in: att.timeIn || "",
          time_out: att.timeOut || "",
          remarks: att.remarks || "",
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (attPayloads.length > 0) {
      const { data: savedAttendance, error: attErr } = await supabase
        .from("staff_attendance_records")
        .upsert(attPayloads, {
          onConflict: "owner_id,staff_member_id,attendance_date",
        })
        .select("id,staff_member_id,attendance_date");
      if (attErr) {
        logWarn("SupabaseSync", "staff_attendance_records sync skipped/failed.", attErr);
      } else {
        const attendanceIdBySource = new Map(
          (savedAttendance || []).map((row) => [
            `${row.staff_member_id}:${row.attendance_date}`,
            row.id,
          ])
        );
        state.staffAttendance.forEach((attendance) => {
          const staffUuid = staffCodeToUuid.get(attendance.staffMemberId);
          const attendanceUuid = staffUuid
            ? attendanceIdBySource.get(`${staffUuid}:${attendance.attendanceDate}`)
            : undefined;
          if (attendanceUuid) {
            attendance.dbId = attendanceUuid;
            attendanceKeyToUuid.set(attendance.id, attendanceUuid);
            attendanceKeyToUuid.set(attendanceUuid, attendanceUuid);
          }
        });
      }
    }
  }

  // 0d. Sync staff_salary_records, staff_overtime_records & staff_salary_payments (Migrations 007 & 010)
  const salaryCodeToUuid = new Map<string, string>();
  if ((state.staffSalaryRecords || []).length > 0) {
    const salPayloads = state.staffSalaryRecords
      .map((rec) => {
        const sUuid = staffCodeToUuid.get(rec.staffMemberId);
        if (!sUuid) return null;
        return {
          owner_id: ownerId,
          staff_member_id: sUuid,
          record_code: rec.id,
          salary_rate: Math.max(0, Number(rec.salaryRate) || 0),
          salary_period: rec.salaryPeriod || "Daily",
          pay_basis: rec.payBasis || "Daily Rate",
          period_start: rec.periodStart || null,
          period_end: rec.periodEnd || null,
          attribution_month:
            rec.attributionMonth ||
            (rec.periodEnd ? rec.periodEnd.slice(0, 7) : todayIso.slice(0, 7)),
          period_label: rec.periodLabel || "",
          units_worked: Math.max(0.5, Number(rec.unitsWorked) || 1),
          present_days: Math.max(0, Number(rec.presentDays) || 0),
          absent_days: Math.max(0, Math.floor(Number(rec.absentDays) || 0)),
          regular_salary: Math.max(0, Number(rec.regularSalary) || 0),
          overtime_hours: Math.max(0, Number(rec.overtimeHours) || 0),
          overtime_pay: Math.max(0, Number(rec.overtimePay) || 0),
          adjustments: Number(rec.adjustments) || 0,
          allow_paid_absence: Boolean(rec.allowPaidAbsence),
          is_finalized: Boolean(rec.isFinalized),
          edit_history: (rec.editHistory || []) as unknown as import("../types/database.types").Json,
          total_earned: Math.max(0, Number(rec.totalEarned) || 0),
          amount_paid: Math.max(0, Number(rec.amountPaid) || 0),
          daily_paid: Math.max(0, Number(rec.dailyPaid) || 0),
          overtime_paid: Math.max(0, Number(rec.overtimePaid) || 0),
          remaining_balance: Math.max(0, Number(rec.remainingBalance) || 0),
          status: rec.status || "Unpaid",
          last_payment_date: rec.lastPaymentDate || null,
          notes: rec.notes || "",
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (salPayloads.length > 0) {
      const { data: upsertedSal, error: salErr } = await supabase
        .from("staff_salary_records")
        .upsert(salPayloads, { onConflict: "owner_id,record_code" })
        .select("id, record_code");

      if (salErr) {
        logWarn(
          "SupabaseSync",
          "staff_salary_records sync skipped/failed.",
          salErr
        );
      } else {
        for (const row of upsertedSal || []) {
          salaryCodeToUuid.set(row.record_code, row.id);
        }
        state.staffSalaryRecords.forEach((r) => {
          const uid = salaryCodeToUuid.get(r.id);
          if (uid) r.dbId = uid;
        });
      }
    }
  }

  // 0e. Sync staff_overtime_records (Migration 010)
  const overtimeKeyToUuid = new Map<string, string>();
  (state.staffOvertimeRecords || []).forEach((ot) => {
    if (isUuid(ot.dbId)) {
      overtimeKeyToUuid.set(ot.id, ot.dbId);
      overtimeKeyToUuid.set(ot.dbId, ot.dbId);
    }
  });
  if ((state.staffOvertimeRecords || []).length > 0) {
    const otPayloads = state.staffOvertimeRecords
      .map((ot) => {
        const sUuid = staffCodeToUuid.get(ot.staffMemberId);
        if (!sUuid) return null;
        return {
          owner_id: ownerId,
          staff_member_id: sUuid,
          attendance_id: isUuid(ot.attendanceId) ? ot.attendanceId : null,
          salary_record_id: ot.salaryRecordId
            ? salaryCodeToUuid.get(ot.salaryRecordId) || null
            : null,
          overtime_code: ot.id,
          overtime_date: ot.overtimeDate,
          overtime_hours: Math.max(0.25, Math.min(16, Number(ot.overtimeHours) || 1)),
          hourly_rate: 100,
          overtime_pay: Math.max(0, Number(ot.overtimePay) || 0),
          approval_status: ot.approvalStatus || "Pending",
          approved_by_id: ot.approvalStatus === "Approved" ? personalOwnerId : null,
          approved_at:
            ot.approvalStatus === "Approved"
              ? parseDisplayDateToIso(ot.approvedAt) || new Date().toISOString()
              : null,
          reason: ot.reason || "",
          edit_history: (ot.editHistory || []) as unknown as import("../types/database.types").Json,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (otPayloads.length > 0) {
      const { data: upsertedOt, error: otErr } = await supabase
        .from("staff_overtime_records")
        .upsert(otPayloads, { onConflict: "owner_id,overtime_code" })
        .select("id, overtime_code");

      if (otErr) {
        logWarn("SupabaseSync", "staff_overtime_records sync skipped/failed.", otErr);
      } else {
        const otMap = new Map((upsertedOt || []).map((r) => [r.overtime_code, r.id]));
        state.staffOvertimeRecords.forEach((o) => {
          const uid = otMap.get(o.id);
          if (uid) {
            o.dbId = uid;
            overtimeKeyToUuid.set(o.id, uid);
            overtimeKeyToUuid.set(uid, uid);
          }
        });
      }
    }
  }

  if ((state.staffSalaryPayments || []).length > 0 && salaryCodeToUuid.size > 0) {
    const salPayHistoryPayloads = state.staffSalaryPayments
      .map((p) => {
        const sUuid = staffCodeToUuid.get(p.staffMemberId);
        const rUuid = salaryCodeToUuid.get(p.salaryRecordId);
        if (!sUuid || !rUuid) return null;
        const attendanceUuid = p.attendanceRecordId
          ? isUuid(p.attendanceRecordId)
            ? p.attendanceRecordId
            : attendanceKeyToUuid.get(p.attendanceRecordId) || null
          : null;
        const overtimeUuid = p.overtimeRecordId
          ? isUuid(p.overtimeRecordId)
            ? p.overtimeRecordId
            : overtimeKeyToUuid.get(p.overtimeRecordId) || null
          : null;
        return {
          owner_id: ownerId,
          salary_record_id: rUuid,
          staff_member_id: sUuid,
          payment_code: p.id,
          salary_period: p.salaryPeriod || "Daily",
          period_label: p.periodLabel || "",
          amount_paid: Math.max(0.01, Number(p.amountPaid) || 0.01),
          remaining_after: Math.max(0, Number(p.remainingAfter) || 0),
          payment_date: p.paymentDate || todayIso,
          payment_method: p.paymentMethod || "Cash",
          notes: p.notes || "",
          reference_note: p.referenceNote || p.notes || "",
          payment_category: p.paymentCategory || "Salary",
          attendance_record_id: attendanceUuid,
          overtime_record_id: overtimeUuid,
          idempotency_key: p.idempotencyKey || null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (salPayHistoryPayloads.length > 0) {
      const { error: spErr } = await supabase
        .from("staff_salary_payments")
        .upsert(salPayHistoryPayloads, { onConflict: "owner_id,payment_code" });
      if (spErr) {
        logWarn(
          "SupabaseSync",
          "staff_salary_payments sync skipped/failed.",
          spErr
        );
      }
    }
  }

  // 1. Upsert custom_orders and capture authoritative UUIDs by order_code
  const orderCodeToUuid = new Map<string, string>();
  if (state.orders.length > 0) {
    const orderPayloads = state.orders.map((o) => ({
      owner_id: ownerId,
      customer_id: o.customerId
        ? customerCodeToUuid.get(o.customerId) || null
        : null,
      order_code: o.id,
      client_name: o.clientName,
      team_name: o.teamName || "",
      client_contact: o.clientContact || "",
      sublimation_type: o.sublimationType,
      design_details: o.designDetails || "",
      colorway: o.colorway || "Standard Colorway",
      printing_option: o.printingOption || "Full Sublimation",
      order_notes: o.orderNotes || "",
      unit_price: Math.max(1, Number(o.unitPrice) || 800),
      total_qty: Math.max(0, Number(o.totalQty) || 0),
      order_source: (o.orderSource === "online" ? "online" : "walk_in") as
        | "online"
        | "walk_in",
      order_subtotal:
        o.orderSubtotal !== undefined && Number(o.orderSubtotal) > 0
          ? Number(o.orderSubtotal)
          : Math.max(0, Number(o.totalAmount) || 0) +
            Math.max(0, Number(o.discountAmount) || 0),
      discount_percentage: Math.max(
        0,
        Math.min(100, Number(o.discountPercentage) || 0)
      ),
      discount_amount: Math.max(0, Number(o.discountAmount) || 0),
      discount_authorized_by_name: o.discountAuthorizedByName || "",
      initial_payment: Math.max(0, Number(o.initialPayment) || 0),
      total_amount: Math.max(0, Number(o.totalAmount) || 0),
      amount_paid: Math.min(
        Math.max(0, Number(o.totalAmount) || 0),
        Math.max(0, Number(o.amountPaid) || 0)
      ),
      fabric_base_color: o.fabricBaseColor || "",
      font_color: o.fontColor || "",
      jersey_number_color: o.jerseyNumberColor || "",
      additional_color_design: o.additionalColorDesign || "",
      suggested_design_changes: o.suggestedDesignChanges || "",
      suggested_design_changes_note: o.suggestedDesignChangesNote || "",
      stage: o.stage,
      specs_verified: Boolean(o.specsVerified),
      fulfillment_edit_history: (o.fulfillmentEditHistory || []) as unknown as import("../types/database.types").Json,
      assigned_staff_id: o.assignedStaffId
        ? staffCodeToUuid.get(o.assignedStaffId) || null
        : null,
      jersey_template_url: o.jerseyTemplateImage || null,
      jersey_template_name: o.jerseyTemplateName || null,
      order_date: o.createdAt || todayIso,
      fulfilled_at:
        o.stage === "Released"
          ? parseDisplayDateToIso(o.fulfilledAt) || new Date().toISOString()
          : null,
    }));

    let { data: upsertedOrders, error: ordersErr } = await supabase
      .from("custom_orders")
      .upsert(orderPayloads, { onConflict: "owner_id,order_code" })
      .select("id, order_code");

    if (
      ordersErr &&
      /fulfillment_edit_history|team_name|order_source|discount_percentage|fabric_base_color|column/i.test(
        ordersErr.message || ""
      )
    ) {
      const legacyOrders = orderPayloads.map(
        ({
          fulfillment_edit_history: _feh,
          team_name: _tn,
          order_source: _os,
          order_subtotal: _osub,
          discount_percentage: _dp,
          discount_authorized_by_name: _dabn,
          initial_payment: _ip,
          fabric_base_color: _fbc,
          font_color: _fc,
          jersey_number_color: _jnc,
          additional_color_design: _acd,
          suggested_design_changes: _sdc,
          suggested_design_changes_note: _sdcn,
          ...rest
        }) => rest
      );
      const retry = await supabase
        .from("custom_orders")
        .upsert(legacyOrders, { onConflict: "owner_id,order_code" })
        .select("id, order_code");
      upsertedOrders = retry.data;
      ordersErr = retry.error;
    }

    if (ordersErr) {
      logError("SupabaseSync", "Failed syncing custom_orders; continuing remaining table sync.", ordersErr);
    } else {
      for (const row of upsertedOrders || []) {
        orderCodeToUuid.set(row.order_code, row.id);
      }
    }

    // 2. Sync normalized 1:N order_size_items & 1:1 order_fulfillment_checklists
    const sizeUpserts: Array<{
      order_id: string;
      owner_id: string;
      size_code: string;
      quantity: number;
      surcharge_per_piece: number;
    }> = [];
    const activeSizesByOrderUuid = new Map<string, Set<string>>();

    const checklistUpserts: Array<{
      order_id: string;
      owner_id: string;
      order_reviewed: boolean;
      design_prepared: boolean;
      items_produced: boolean;
      quantities_verified: boolean;
      quality_checked: boolean;
    }> = [];

    for (const order of state.orders) {
      const orderUuid = orderCodeToUuid.get(order.id);
      if (!orderUuid) continue;
      order.dbId = orderUuid;

      const mappedSizes = mapBreakdownToSizeInserts(orderUuid, ownerId, order.sizes);
      sizeUpserts.push(...mappedSizes);
      activeSizesByOrderUuid.set(
        orderUuid,
        new Set(mappedSizes.map((s) => s.size_code))
      );

      const chk = order.fulfillmentChecklist;
      checklistUpserts.push({
        order_id: orderUuid,
        owner_id: ownerId,
        order_reviewed: Boolean(chk?.orderReviewed),
        design_prepared: Boolean(chk?.designPrepared),
        items_produced: Boolean(chk?.itemsProduced),
        quantities_verified: Boolean(chk?.quantitiesVerified),
        quality_checked: Boolean(chk?.qualityChecked),
      });
    }

    if (sizeUpserts.length > 0) {
      const { error: sizeErr } = await supabase
        .from("order_size_items")
        .upsert(sizeUpserts, { onConflict: "order_id,size_code" });
      if (sizeErr) logWarn("SupabaseSync", "Failed syncing order_size_items.", sizeErr);

      const syncedOrderUuids = Array.from(activeSizesByOrderUuid.keys());
      if (syncedOrderUuids.length > 0) {
        const { data: existingSizeRows } = await supabase
          .from("order_size_items")
          .select("id, order_id, size_code")
          .eq("owner_id", ownerId)
          .in("order_id", syncedOrderUuids);
        const staleSizeIds = (existingSizeRows || [])
          .filter((r) => !activeSizesByOrderUuid.get(r.order_id)?.has(r.size_code))
          .map((r) => r.id);
        if (staleSizeIds.length > 0) {
          await supabase.from("order_size_items").delete().in("id", staleSizeIds);
        }
      }
    }

    if (checklistUpserts.length > 0) {
      const { error: chkErr } = await supabase
        .from("order_fulfillment_checklists")
        .upsert(checklistUpserts, { onConflict: "order_id" });
      if (chkErr) {
        logWarn("SupabaseSync", "Failed syncing order_fulfillment_checklists.", chkErr);
      }
    }
  }

  // 3. Sync inventory_items (and delete Completed Custom staging rows removed on release/cancel)
  const skuToUuid = new Map<string, string>();
  const validInventoryPayloads = state.inventory
    .map((item) => {
      const linkedOrderUuid =
        item.category === "Completed Custom" && item.linkedOrderId
          ? orderCodeToUuid.get(item.linkedOrderId) || null
          : null;
      if (item.category === "Completed Custom" && !linkedOrderUuid) return null;

      const normalizedStatus: StockCondition =
        item.status === "Available" ? "In Stock" : item.status;

      return {
        owner_id: ownerId,
        sku_code: item.id,
        item_name: item.itemName,
        category: item.category,
        product_description: item.description || "",
        product_subcategory: item.productSubcategory || "Stock Jersey",
        size_info: item.sizeInfo || "Assorted",
        color_info: item.colorInfo || "Standard",
        linked_order_id: linkedOrderUuid,
        qty: Math.max(0, Number(item.qty) || 0),
        unit_price: Math.max(0, Number(item.unitPrice) || 0),
        low_stock_threshold: Math.max(0, Number(item.lowStockThreshold) || 10),
        status: normalizedStatus,
        image_url: item.imageUrl || null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  let inventorySyncFailed =
    validInventoryPayloads.length !== state.inventory.length;
  if (inventorySyncFailed) {
    logWarn(
      "SupabaseSync",
      "Skipping Completed Custom reconciliation because some inventory records could not be prepared."
    );
  }
  if (validInventoryPayloads.length > 0) {
    const { data: upsertedInv, error: invErr } = await supabase
      .from("inventory_items")
      .upsert(validInventoryPayloads, { onConflict: "owner_id,sku_code" })
      .select("id, sku_code");

    if (invErr) {
      inventorySyncFailed = true;
      logWarn("SupabaseSync", "Failed syncing inventory_items.", invErr);
    } else {
      for (const row of upsertedInv || []) {
        skuToUuid.set(row.sku_code, row.id);
      }
      state.inventory.forEach((item) => {
        const uid = skuToUuid.get(item.id);
        if (uid) item.dbId = uid;
      });
    }
  }

  // Reconcile removed "Completed Custom" staging rows ONLY when the upsert above succeeded cleanly.
  // Never auto-delete "Stock Apparel" (Finished Goods) rows during background sync — Finished Goods
  // deletions are strictly handled via explicit awaited deleteInventoryItemInSupabase() actions.
  if (!inventorySyncFailed && fullyHydratedOwnerIds.has(personalOwnerId)) {
    const activeCompletedCustomSkus = new Set(
      validInventoryPayloads
        .filter((i) => i.category === "Completed Custom")
        .map((i) => i.sku_code)
    );
    const { data: existingCompletedRows, error: existingCompletedErr } = await supabase
      .from("inventory_items")
      .select("id, sku_code")
      .eq("owner_id", ownerId)
      .eq("category", "Completed Custom");

    if (existingCompletedErr) {
      logWarn(
        "SupabaseSync",
        "Could not read Completed Custom inventory for reconciliation.",
        existingCompletedErr
      );
    } else {
      const invIdsToDelete = (existingCompletedRows || [])
        .filter((r) => !activeCompletedCustomSkus.has(r.sku_code))
        .map((r) => r.id);

      if (invIdsToDelete.length > 0) {
        const { error: deleteInvErr } = await supabase
          .from("inventory_items")
          .delete()
          .in("id", invIdsToDelete);
        if (deleteInvErr) {
          logWarn(
            "SupabaseSync",
            "Failed reconciling removed Completed Custom inventory.",
            deleteInvErr
          );
        }
      }
    }
  }

  // 3b. Sync append-only inventory_movements
  const unsyncedMovements = (state.inventoryMovements || []).filter(
    (m) => !isUuid(m.dbId)
  );
  if (unsyncedMovements.length > 0) {
    const movPayloads = unsyncedMovements.map((m) => ({
      owner_id: ownerId,
      inventory_item_id: m.inventoryItemId
        ? skuToUuid.get(m.inventoryItemId) || null
        : null,
      related_order_id: m.relatedOrderId
        ? orderCodeToUuid.get(m.relatedOrderId) || null
        : null,
      movement_code: m.movementCode || m.id,
      item_name: m.itemName,
      movement_type: m.movementType,
      qty_change: m.qtyChange,
      previous_qty: Math.max(0, m.previousQty),
      new_qty: Math.max(0, m.newQty),
      reference_code: m.referenceCode || "",
      reason: m.reason || "",
      actor_name: m.actorName || "JM Maker Owner/Manager",
    }));
    const { data: syncedMovs, error: movErr } = await supabase
      .from("inventory_movements")
      .upsert(movPayloads, {
        onConflict: "owner_id,movement_code",
        ignoreDuplicates: true,
      })
      .select("id, movement_code");
    if (movErr) {
      logWarn("SupabaseSync", "Failed syncing inventory_movements.", movErr);
    } else if (syncedMovs) {
      const codeMap = new Map(syncedMovs.map((r) => [r.movement_code, r.id]));
      unsyncedMovements.forEach((m) => {
        const uid = codeMap.get(m.movementCode || m.id);
        if (uid) m.dbId = uid;
      });
    }
  }

  // 4. Sync payment_verification_links
  const tokenToLinkUuid = new Map<string, string>();
  if (state.paymentVerificationLinks.length > 0) {
    const approvedTokens = new Set(
      (state.paymentProofSubmissions || [])
        .filter((s) => s.status === "Approved" && s.linkToken)
        .map((s) => s.linkToken as string)
    );
    const buildLinkPayloads = (allowVerifiedStatus: boolean) =>
      state.paymentVerificationLinks.map((lnk) => {
        const expMs = Date.parse(lnk.expiresAt || "");
        const rawCreatedIso =
          lnk.createdAtIso || parseDisplayDateToIso(lnk.createdAt) || "";
        const createdMs = Date.parse(rawCreatedIso);
        let safeCreatedAt: string;
        if (Number.isFinite(expMs)) {
          if (Number.isFinite(createdMs) && createdMs < expMs) {
            safeCreatedAt = new Date(createdMs).toISOString();
          } else {
            safeCreatedAt = new Date(expMs - 72 * 60 * 60 * 1000).toISOString();
          }
        } else {
          safeCreatedAt = Number.isFinite(createdMs)
            ? new Date(createdMs).toISOString()
            : new Date().toISOString();
        }
        // Protect confirmed links from ever being downgraded to Active/Revoked by background sync
        const effectiveStatus: PaymentVerificationLinkRow["status"] =
          lnk.status === "Revoked"
            ? "Revoked"
            : lnk.status === "Verified" || approvedTokens.has(lnk.token)
            ? allowVerifiedStatus
              ? "Verified"
              : "Submitted"
            : lnk.status;
        return {
          owner_id: ownerId,
          order_id: orderCodeToUuid.get(lnk.orderId) || null,
          token: lnk.token,
          order_code: lnk.orderId,
          order_label: lnk.orderLabel,
          buyer_name: lnk.buyerName,
          expected_amount: Math.max(0.01, Number(lnk.expectedAmount) || 1),
          status: effectiveStatus,
          created_at: safeCreatedAt,
          expires_at: lnk.expiresAt,
        };
      });

    let { data: upsertedLinks, error: linkErr } = await supabase
      .from("payment_verification_links")
      .upsert(buildLinkPayloads(true), { onConflict: "token" })
      .select("id, token");

    // Graceful compatibility if DB constraint has not yet been updated to include 'Verified'
    if (linkErr && (linkErr.code === "23514" || /status/i.test(linkErr.message || ""))) {
      const retry = await supabase
        .from("payment_verification_links")
        .upsert(buildLinkPayloads(false), { onConflict: "token" })
        .select("id, token");
      upsertedLinks = retry.data;
      linkErr = retry.error;
    }

    if (linkErr) {
      logWarn("SupabaseSync", "Failed syncing payment_verification_links.", linkErr);
    } else {
      for (const row of upsertedLinks || []) {
        tokenToLinkUuid.set(row.token, row.id);
      }
      state.paymentVerificationLinks.forEach((lnk) => {
        const uid = tokenToLinkUuid.get(lnk.token);
        if (uid) lnk.id = uid;
      });
    }
  }

  // 5. Sync payment_proof_submissions (owner status updates)
  const subCodeToUuid = new Map<string, string>();
  if (state.paymentProofSubmissions.length > 0) {
    const proofPayloads = state.paymentProofSubmissions
      .map((sub) => {
        const linkUuid = sub.linkToken
          ? tokenToLinkUuid.get(sub.linkToken)
          : undefined;
        if (!linkUuid) return null;
        return {
          owner_id: ownerId,
          verification_link_id: linkUuid,
          order_id: orderCodeToUuid.get(sub.orderId) || null,
          submission_code: sub.submissionCode,
          order_code: sub.orderId,
          order_label: sub.orderLabel,
          buyer_name: sub.buyerName,
          buyer_email: sub.buyerEmail || "",
          payment_method: sub.paymentMethod,
          reference_number: sub.referenceNumber,
          amount: Math.max(0.01, Number(sub.amount) || 1),
          payment_date: sub.paymentDate || todayIso,
          proof_image_url: sub.proofImageDataUrl,
          proof_file_name: sub.proofFileName || "receipt.png",
          proof_mime_type: (sub.proofMimeType as "image/jpeg" | "image/png" | "image/webp") || "image/png",
          proof_file_size_bytes: Math.min(
            5242880,
            Math.max(1, Number(sub.proofFileSizeBytes) || 1024)
          ),
          buyer_notes: sub.buyerNotes || "",
          status: sub.status,
          rejection_reason: sub.status === "Rejected" ? sub.rejectionReason || "Rejected by owner" : null,
          verified_by_id: sub.status !== "Pending Verification" ? personalOwnerId : null,
          verified_by_name: sub.verifiedBy || null,
          verified_at:
            sub.status !== "Pending Verification"
              ? parseDisplayDateToIso(sub.verifiedAt) || new Date().toISOString()
              : null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (proofPayloads.length > 0) {
      const { data: upsertedProofs, error: proofErr } = await supabase
        .from("payment_proof_submissions")
        .upsert(proofPayloads, { onConflict: "owner_id,submission_code" })
        .select("id, submission_code");

      if (proofErr) {
        logWarn("SupabaseSync", "Failed syncing payment_proof_submissions.", proofErr);
      } else {
        for (const row of upsertedProofs || []) {
          subCodeToUuid.set(row.submission_code, row.id);
        }
      }
    }
  }

  // 6. Sync sales_transactions
  if (state.salesLogbook.length > 0) {
    const logPayloads = state.salesLogbook.map((entry) => {
      const cleanedCode = entry.orderId.replace(/^#/, "");
      const linkedOrderUuid =
        entry.paymentType !== "Walk-In Stock Sale"
          ? orderCodeToUuid.get(cleanedCode) || null
          : null;
      const linkedInvUuid = entry.productId
        ? skuToUuid.get(entry.productId) || null
        : null;

      // Match optional payment proof code from remarks (e.g., PAY-2026-0001)
      const codeMatch = entry.remarks.match(/PAY-\d{4}-\d{4}/);
      const linkedProofUuid = codeMatch
        ? subCodeToUuid.get(codeMatch[0]) || null
        : null;

      return {
        owner_id: ownerId,
        order_id: linkedOrderUuid,
        customer_id: entry.customerId
          ? customerCodeToUuid.get(entry.customerId) || null
          : null,
        inventory_item_id: linkedInvUuid,
        payment_proof_id: linkedProofUuid,
        log_no: entry.logNo,
        or_number: entry.orNumber,
        order_reference: entry.orderId,
        transaction_date: entry.isoDate || todayIso,
        client_name: entry.clientName,
        particulars: entry.particulars,
        qty: Math.max(1, Number(entry.qty) || 1),
        unit_price: Math.max(0, Number(entry.unitPrice) || 0),
        payment_type: entry.paymentType,
        payment_method: entry.paymentMethod || "Cash",
        sales_category:
          entry.salesCategory ||
          (entry.paymentType === "Walk-In Stock Sale" ||
          entry.orderId === "STOCK" ||
          Boolean(entry.productId)
            ? "finished_goods"
            : "custom_orders"),
        is_verified: entry.isVerified !== false,
        verified_at:
          parseDisplayDateToIso(entry.verifiedAt) || new Date().toISOString(),
        reference_number: entry.referenceNumber || null,
        payment_proof_image_url: entry.paymentProofImage || null,
        amount_paid: Math.max(0, Number(entry.amountPaid) || 0),
        balance_remaining: Math.max(0, Number(entry.balanceRemaining) || 0),
        remarks: entry.remarks || "",
      };
    });

    let { error: logErr } = await supabase
      .from("sales_transactions")
      .upsert(logPayloads, { onConflict: "owner_id,log_no" });
    if (
      logErr &&
      /sales_category|is_verified|verified_at|column/i.test(logErr.message || "")
    ) {
      const legacyLogs = logPayloads.map(
        ({
          sales_category: _sc,
          is_verified: _iv,
          verified_at: _va,
          ...rest
        }) => rest
      );
      const retry = await supabase
        .from("sales_transactions")
        .upsert(legacyLogs, { onConflict: "owner_id,log_no" });
      logErr = retry.error;
    }
    if (logErr) logWarn("SupabaseSync", "Failed syncing sales_transactions.", logErr);
  }

  // 7. Sync notifications in batched queries (eliminates N+1 per-row HTTP round-trips)
  const changedToReadIds: string[] = [];
  const changedToUnreadIds: string[] = [];
  const newNotifs: typeof state.notifications = [];

  for (const notif of state.notifications) {
    if (isUuid(notif.id)) {
      const prevRead = lastSyncedNotifReadState.get(notif.id);
      if (prevRead !== notif.read) {
        if (notif.read) changedToReadIds.push(notif.id);
        else changedToUnreadIds.push(notif.id);
      }
    } else {
      newNotifs.push(notif);
    }
  }

  if (changedToReadIds.length > 0) {
    const { error: readErr } = await supabase
      .from("notifications")
      .update({ is_read: true })
      .in("id", changedToReadIds)
      .eq("owner_id", ownerId);
    if (!readErr) {
      changedToReadIds.forEach((id) => lastSyncedNotifReadState.set(id, true));
    }
  }

  if (changedToUnreadIds.length > 0) {
    const { error: unreadErr } = await supabase
      .from("notifications")
      .update({ is_read: false })
      .in("id", changedToUnreadIds)
      .eq("owner_id", ownerId);
    if (!unreadErr) {
      changedToUnreadIds.forEach((id) => lastSyncedNotifReadState.set(id, false));
    }
  }

  if (newNotifs.length > 0) {
    const validCategories = [
      "Orders & Payments",
      "Fulfillment",
      "Inventory",
      "Store",
    ] as const;
    const { data: insertedNotifs } = await supabase
      .from("notifications")
      .insert(
        newNotifs.map((notif) => ({
          owner_id: ownerId,
          linked_order_id: notif.linkedOrderId
            ? orderCodeToUuid.get(notif.linkedOrderId) || null
            : null,
          linked_inventory_item_id: null,
          linked_payment_proof_id: null,
          title: notif.title,
          message: notif.message,
          category: validCategories.includes(notif.category as "Orders & Payments")
            ? (notif.category as
                | "Orders & Payments"
                | "Fulfillment"
                | "Inventory"
                | "Store")
            : "Store",
          severity: notif.severity,
          is_read: notif.read,
          target_page: notif.targetPage,
        }))
      )
      .select("id");

    if (insertedNotifs) {
      insertedNotifs.forEach((row, idx) => {
        if (newNotifs[idx] && row.id) {
          newNotifs[idx].id = row.id;
          lastSyncedNotifReadState.set(row.id, Boolean(newNotifs[idx].read));
        }
      });
    }
  }

  // 8. Append new audit_logs (strictly immutable append-only with actor attribution)
  const newAudits = state.auditLogs.filter((a) => !isUuid(a.id));
  if (newAudits.length > 0) {
    const { data: insertedAudits } = await supabase
      .from("audit_logs")
      .insert(
        newAudits.map((a) => ({
          owner_id: ownerId,
          related_order_id: a.relatedOrderId
            ? orderCodeToUuid.get(a.relatedOrderId) || null
            : null,
          staff_member_id: a.staffMemberId
            ? staffCodeToUuid.get(a.staffMemberId) || null
            : null,
          actor_name: a.actorName || "JM Maker Owner/Manager",
          actor_role: a.actorRole || "owner_manager",
          action_type: a.actionType || "system",
          module: a.module,
          record_affected: a.recordAffected || "",
          previous_value: a.previousValue || null,
          updated_value: a.updatedValue || null,
          action: a.action,
        }))
      )
      .select("id");

    if (insertedAudits) {
      insertedAudits.forEach((row, idx) => {
        if (newAudits[idx]) newAudits[idx].id = row.id;
      });
    }
  }
}

/**
 * Directly inserts or updates a Finished Goods product in Supabase PostgreSQL
 * and awaits authoritative database confirmation before returning.
 * Prevents duplicate rows on edit (updates by `id` when `dbId` exists) and
 * persists associated stock movement and audit log entries.
 */
export async function saveInventoryItemToSupabase(params: {
  personalOwnerId: string;
  item: InventoryItem;
  movement?: {
    movementCode: string;
    movementType: InventoryMovementType;
    qtyChange: number;
    previousQty: number;
    newQty: number;
    referenceCode: string;
    reason: string;
    actorName: string;
  };
  audit?: {
    action: string;
    recordAffected: string;
    previousValue: string;
    updatedValue: string;
    actorName: string;
  };
}): Promise<
  ServiceResult<{
    id: string;
    skuCode: string;
    item: InventoryItem;
    movementDbId?: string;
    auditDbId?: string;
  }>
> {
  if (!supabase || !params.personalOwnerId) {
    return {
      success: false,
      error: "Supabase database is not configured or your session is missing.",
    };
  }

  const { data: sessData } = await supabase.auth.getSession();
  if (!sessData.session?.user) {
    return {
      success: false,
      error: "Your owner session has expired. Please sign in again to save products.",
    };
  }

  activeLocalSyncCount += 1;
  try {
    const storeOwnerId = await resolveStoreWorkspaceOwnerId(
      params.personalOwnerId
    );
    const { item } = params;
    const normalizedStatus: StockCondition =
      item.status === "Available" ? "In Stock" : item.status;

    const payload = {
      owner_id: storeOwnerId,
      sku_code: item.id,
      item_name: item.itemName.trim(),
      category: item.category,
      product_description: (item.description || "").trim(),
      product_subcategory: (item.productSubcategory || "Stock Jersey").trim(),
      size_info: (item.sizeInfo || "Assorted").trim(),
      color_info: (item.colorInfo || "Standard").trim(),
      linked_order_id: null,
      qty: Math.max(0, Math.floor(Number(item.qty) || 0)),
      unit_price: Math.max(0, Number(item.unitPrice) || 0),
      low_stock_threshold: Math.max(0, Math.floor(Number(item.lowStockThreshold) || 10)),
      status: normalizedStatus,
      image_url: item.imageUrl || null,
    };

    let savedRow: InventoryItemRow | null = null;
    let dbError: { message?: string; code?: string } | null = null;

    if (isUuid(item.dbId)) {
      const { data, error } = await supabase
        .from("inventory_items")
        .update(payload)
        .eq("id", item.dbId)
        .eq("owner_id", storeOwnerId)
        .select("*")
        .maybeSingle();
      savedRow = (data as InventoryItemRow | null) || null;
      dbError = error;

      // Fallback to upsert by (owner_id, sku_code) only if row UUID was not matched
      if (!savedRow && !dbError) {
        const fallback = await supabase
          .from("inventory_items")
          .upsert(payload, { onConflict: "owner_id,sku_code" })
          .select("*")
          .single();
        savedRow = (fallback.data as InventoryItemRow | null) || null;
        dbError = fallback.error;
      }
    } else {
      const { data, error } = await supabase
        .from("inventory_items")
        .upsert(payload, { onConflict: "owner_id,sku_code" })
        .select("*")
        .single();
      savedRow = (data as InventoryItemRow | null) || null;
      dbError = error;
    }

    if (dbError || !savedRow) {
      logError("SupabaseInventory", "Failed to save inventory item.", dbError);
      const rawMsg = dbError?.message || "";
      const friendly = /row-level security|permission denied|42501/i.test(rawMsg)
        ? "Permission denied saving product to Supabase (RLS policy check failed). Verify your owner account permissions."
        : rawMsg || "Failed to save product to Supabase database. Please try again.";
      return { success: false, error: friendly };
    }

    const mappedItem = mapInventoryRowToDomain(savedRow, new Map());

    let movementDbId: string | undefined;
    if (params.movement) {
      const { data: movRow, error: movErr } = await supabase
        .from("inventory_movements")
        .upsert(
          {
            owner_id: storeOwnerId,
            inventory_item_id: savedRow.id,
            related_order_id: null,
            movement_code: params.movement.movementCode,
            item_name: mappedItem.itemName,
            movement_type: params.movement.movementType,
            qty_change: params.movement.qtyChange,
            previous_qty: Math.max(0, params.movement.previousQty),
            new_qty: Math.max(0, params.movement.newQty),
            reference_code: params.movement.referenceCode || savedRow.sku_code,
            reason: params.movement.reason || "",
            actor_name: params.movement.actorName || "JM Maker Owner/Manager",
          },
          { onConflict: "owner_id,movement_code", ignoreDuplicates: true }
        )
        .select("id")
        .maybeSingle();
      if (movErr) {
        logWarn("SupabaseInventory", "Saved product, but movement log sync warned.", movErr);
      } else if (movRow?.id) {
        movementDbId = movRow.id;
      }
    }

    let auditDbId: string | undefined;
    if (params.audit) {
      const { data: audRow, error: audErr } = await supabase
        .from("audit_logs")
        .insert({
          owner_id: storeOwnerId,
          related_order_id: null,
          staff_member_id: null,
          actor_name: params.audit.actorName || "JM Maker Owner/Manager",
          actor_role: "owner_manager",
          action_type: "inventory_update",
          module: "Inventory",
          record_affected: params.audit.recordAffected,
          previous_value: params.audit.previousValue,
          updated_value: params.audit.updatedValue,
          action: params.audit.action,
        })
        .select("id")
        .maybeSingle();
      if (audErr) {
        logWarn("SupabaseInventory", "Saved product, but audit log insert warned.", audErr);
      } else if (audRow?.id) {
        auditDbId = audRow.id;
      }
    }

    return {
      success: true,
      data: {
        id: savedRow.id,
        skuCode: savedRow.sku_code,
        item: mappedItem,
        movementDbId,
        auditDbId,
      },
    };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

/**
 * Directly deletes a Finished Goods product from Supabase PostgreSQL and
 * awaits confirmation before removing it from the UI.
 */
export async function deleteInventoryItemInSupabase(params: {
  personalOwnerId: string;
  item: InventoryItem;
  actorName?: string;
}): Promise<ServiceResult<{ auditDbId?: string }>> {
  if (!supabase || !params.personalOwnerId) {
    return {
      success: false,
      error: "Supabase database is not configured or your session is missing.",
    };
  }

  const { data: sessData } = await supabase.auth.getSession();
  if (!sessData.session?.user) {
    return {
      success: false,
      error: "Your owner session has expired. Please sign in again to delete products.",
    };
  }

  activeLocalSyncCount += 1;
  try {
    const storeOwnerId = await resolveStoreWorkspaceOwnerId(
      params.personalOwnerId
    );
    const query = supabase
      .from("inventory_items")
      .delete()
      .eq("owner_id", storeOwnerId);

    const { error } = isUuid(params.item.dbId)
      ? await query.eq("id", params.item.dbId)
      : await query.eq("sku_code", params.item.id);

    if (error) {
      logError("SupabaseInventory", "Failed deleting inventory item.", error);
      return {
        success: false,
        error: error.message || "Unable to delete product from database.",
      };
    }

    const { data: audRow } = await supabase
      .from("audit_logs")
      .insert({
        owner_id: storeOwnerId,
        related_order_id: null,
        staff_member_id: null,
        actor_name: params.actorName || "JM Maker Owner/Manager",
        actor_role: "owner_manager",
        action_type: "inventory_update",
        module: "Inventory",
        record_affected: params.item.itemName,
        previous_value: `${params.item.qty} pcs`,
        updated_value: "Removed",
        action: `Deleted finished product ${params.item.itemName}.`,
      })
      .select("id")
      .maybeSingle();

    return { success: true, data: { auditDbId: audRow?.id } };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

/**
 * Directly retrieves Finished Goods & Completed Custom inventory items from
 * Supabase PostgreSQL for the shared store workspace.
 */
export async function fetchInventoryItemsFromSupabase(
  personalOwnerId: string
): Promise<ServiceResult<InventoryItem[]>> {
  if (!supabase || !personalOwnerId) {
    return {
      success: false,
      error: "Supabase database is not configured or session is missing.",
    };
  }

  const storeOwnerId = await resolveStoreWorkspaceOwnerId(personalOwnerId);
  const [invRes, invSizesRes, ordRes] = await Promise.all([
    supabase
      .from("inventory_items")
      .select("*")
      .eq("owner_id", storeOwnerId)
      .order("created_at", { ascending: false }),
    supabase
      .from("inventory_item_sizes")
      .select("*")
      .eq("owner_id", storeOwnerId),
    supabase
      .from("custom_orders")
      .select("id, order_code")
      .eq("owner_id", storeOwnerId),
  ]);

  if (invRes.error) {
    logError("SupabaseInventory", "Failed retrieving inventory items.", invRes.error);
    return {
      success: false,
      error: invRes.error.message || "Unable to retrieve Finished Goods from database.",
    };
  }

  const orderUuidToCode = new Map<string, string>();
  for (const row of (ordRes.data || []) as Array<{ id: string; order_code: string }>) {
    orderUuidToCode.set(row.id, row.order_code);
  }

  const invSizesByItemId = new Map<string, InventoryItemSizeRow[]>();
  for (const s of (invSizesRes.data || []) as InventoryItemSizeRow[]) {
    const arr = invSizesByItemId.get(s.inventory_item_id) || [];
    arr.push(s);
    invSizesByItemId.set(s.inventory_item_id, arr);
  }

  const items = ((invRes.data || []) as InventoryItemRow[]).map((row) =>
    mapInventoryRowToDomain(row, orderUuidToCode, invSizesByItemId.get(row.id))
  );
  return { success: true, data: items };
}

/**
 * Atomically restocks or sets per-size stock counts for a Finished Goods item
 * via Migration 018 RPC `restock_inventory_item_by_size`.
 */
export async function restockInventoryItemBySizeInSupabase(params: {
  inventoryItemId: string;
  sizeQuantities: Record<string, number>;
  mode?: "add" | "set";
  unitPrice?: number | null;
  lowStockThreshold?: number | null;
  reason?: string;
  idempotencyKey?: string;
}): Promise<
  ServiceResult<{
    itemId: string;
    previousQty: number;
    newQty: number;
    delta: number;
    sizeInfo: string;
    sizeBreakdown: Record<string, number>;
    status: StockCondition;
    movementCode?: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  activeLocalSyncCount += 1;
  try {
    const { data, error } = await supabase.rpc(
      "restock_inventory_item_by_size",
      {
        p_inventory_item_id: params.inventoryItemId,
        p_size_quantities: params.sizeQuantities,
        p_mode: params.mode || "add",
        p_unit_price:
          typeof params.unitPrice === "number" ? params.unitPrice : null,
        p_low_stock_threshold:
          typeof params.lowStockThreshold === "number"
            ? params.lowStockThreshold
            : null,
        p_reason: params.reason || "",
        p_idempotency_key: params.idempotencyKey || null,
      }
    );

    if (error || !data || typeof data !== "object") {
      logError("SupabaseInventory", "restock_inventory_item_by_size failed.", error);
      return {
        success: false,
        error: error?.message || "Failed to restock product by size.",
      };
    }

    const res = data as Record<string, unknown>;
    if (!res.success) {
      return {
        success: false,
        error: String(res.error || "Unable to update per-size stock."),
      };
    }

    const rawBreakdown =
      res.sizeBreakdown && typeof res.sizeBreakdown === "object"
        ? (res.sizeBreakdown as Record<string, unknown>)
        : {};
    const sizeBreakdown: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawBreakdown)) {
      const q = Math.max(0, Math.floor(Number(v) || 0));
      if (q > 0) sizeBreakdown[k.toUpperCase()] = q;
    }

    return {
      success: true,
      data: {
        itemId: String(res.itemId || params.inventoryItemId),
        previousQty: Number(res.previousQty) || 0,
        newQty: Number(res.newQty) || 0,
        delta: Number(res.delta) || 0,
        sizeInfo: String(res.sizeInfo || "Assorted"),
        sizeBreakdown,
        status: (res.status as StockCondition) || "In Stock",
        movementCode:
          typeof res.movementCode === "string" ? res.movementCode : undefined,
      },
    };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

/** Updates owner profile preferences (avatar config, theme, backup time) in Supabase. */
export async function updateOwnerProfileInSupabase(
  ownerId: string,
  patch: Partial<{
    themePreference: "light" | "dark";
    avatarConfig: OwnerAvatarConfig;
    lastBackupAt: string;
    storePaymentLink: string;
    storePaymentLinkLabel: string;
    mobileNumber: string;
    preferred2faMethod: "gmail" | "mobile";
    twoFactorEnabled: boolean;
  }>
): Promise<void> {
  if (!supabase || !ownerId) return;

  const updatePayload: Partial<OwnerProfileRow> = {};
  if (patch.themePreference) {
    updatePayload.theme_preference = patch.themePreference;
  }
  if (patch.lastBackupAt) {
    updatePayload.last_backup_at = patch.lastBackupAt;
  }
  if (typeof patch.storePaymentLink === "string") {
    updatePayload.store_payment_link = patch.storePaymentLink || null;
  }
  if (typeof patch.storePaymentLinkLabel === "string") {
    updatePayload.store_payment_link_label = patch.storePaymentLinkLabel;
  }
  if (typeof patch.mobileNumber === "string") {
    updatePayload.mobile_number = patch.mobileNumber || null;
  }
  if (patch.preferred2faMethod) {
    updatePayload.preferred_2fa_method = patch.preferred2faMethod;
  }
  if (typeof patch.twoFactorEnabled === "boolean") {
    updatePayload.two_factor_enabled = patch.twoFactorEnabled;
  }
  if (patch.avatarConfig) {
    updatePayload.avatar_mode = patch.avatarConfig.mode;
    updatePayload.avatar_url = patch.avatarConfig.uploadedDataUrl || null;
    updatePayload.avatar_bg_color = patch.avatarConfig.bgColor;
    if (patch.avatarConfig.skinColor) {
      updatePayload.avatar_skin_color = patch.avatarConfig.skinColor;
    }
    if (patch.avatarConfig.hairStyle) {
      updatePayload.avatar_hair_style = patch.avatarConfig.hairStyle;
    }
    if (patch.avatarConfig.hairColor) {
      updatePayload.avatar_hair_color = patch.avatarConfig.hairColor;
    }
    if (patch.avatarConfig.jerseyColor) {
      updatePayload.avatar_jersey_color = patch.avatarConfig.jerseyColor;
    }
    if (patch.avatarConfig.accessory) {
      updatePayload.avatar_accessory = patch.avatarConfig.accessory;
    }
  }

  if (Object.keys(updatePayload).length === 0) return;
  const { error } = await supabase
    .from("owner_profiles")
    .update(updatePayload)
    .eq("id", ownerId);

  if (error) {
    logWarn("SupabaseProfile", "Could not persist owner profile update.", error);
  }
}

/** Resets all store records for the authenticated owner inside PostgreSQL. */
export async function resetOwnerDataInSupabase(): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase.rpc("reset_owner_store_data");
  if (error) {
    logError("SupabaseRepo", "Failed to reset owner store data.", error);
    return false;
  }
  return true;
}

// ============================================================================
// TOKEN-GATED BUYER PORTAL RPC CALLS (NO LOGIN REQUIRED — USES `anon` ROLE)
// ============================================================================

export async function resolveVerificationLinkFromSupabase(
  token: string | null
): Promise<ResolvedVerificationLink> {
  if (!supabase) {
    return {
      valid: false,
      reason: "not_found",
      message: "Supabase client is not configured.",
    };
  }

  const { data, error } = await supabase.rpc(
    "resolve_payment_verification_link",
    { p_token: (token || "").trim() }
  );

  if (error || !data || typeof data !== "object") {
    logError("BuyerRPC", "Failed to resolve payment verification link.", error);
    return {
      valid: false,
      reason: "not_found",
      message: "Unable to verify payment link right now. Please try again.",
    };
  }

  const res = data as unknown as {
    valid: boolean;
    reason?: ResolvedVerificationLink["reason"];
    message?: string;
    link?: PaymentVerificationLink;
    latestSubmission?: PaymentProofSubmission | null;
    storePaymentLink?: string | null;
    storePaymentLinkLabel?: string | null;
  };

  return {
    valid: Boolean(res.valid),
    reason: res.reason,
    message: res.message,
    link: res.link,
    latestSubmission: res.latestSubmission || undefined,
    storePaymentLink: res.storePaymentLink || "",
    storePaymentLinkLabel:
      res.storePaymentLinkLabel || "Official JM Maker Customer Payment Link",
  };
}

export async function submitTokenizedProofToSupabase(
  payload: TokenizedSubmissionPayload
): Promise<ServiceResult<PaymentProofSubmission>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }

  const { data, error } = await supabase.rpc("submit_tokenized_payment_proof", {
    p_token: payload.token.trim(),
    p_reference_number: payload.referenceNumber,
    p_proof_image_url: payload.proofImageDataUrl,
    p_proof_file_name: payload.proofFileName,
    p_proof_mime_type: payload.proofMimeType,
    p_proof_file_size_bytes: payload.proofFileSizeBytes,
    p_buyer_notes: payload.buyerNotes || "",
  });

  if (error || !data || typeof data !== "object") {
    logError("BuyerRPC", "Failed submitting payment proof.", error);
    return {
      success: false,
      error: "Unable to submit payment proof right now. Please try again.",
    };
  }

  const parsed = data as unknown as {
    success: boolean;
    data?: PaymentProofSubmission;
    error?: string;
  };

  return parsed;
}

// ============================================================================
// OWNER/MANAGER TRANSACTIONAL RPC WRAPPERS (authenticated role)
// ============================================================================

export async function approvePaymentProofInSupabase(
  submissionId: string
): Promise<
  ServiceResult<{
    submissionId: string;
    submissionCode: string;
    orderId?: string;
    orderCode?: string;
    amount: number;
    newAmountPaid?: number;
    remainingBalance?: number;
    paymentStatus?: string;
    linkStatus?: string;
    logNo?: string;
    orNumber?: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  activeLocalSyncCount += 1;
  try {
    const { data, error } = await supabase.rpc("approve_payment_proof", {
      p_submission_id: submissionId,
    });
    if (error || !data || typeof data !== "object") {
      logError("OwnerRPC", "Failed approving payment proof.", error);
      return { success: false, error: error?.message || "Approval failed." };
    }
    const res = data as unknown as {
      success: boolean;
      submissionId?: string;
      submissionCode?: string;
      orderId?: string;
      orderCode?: string;
      amount?: number;
      newAmountPaid?: number;
      remainingBalance?: number;
      paymentStatus?: string;
      linkStatus?: string;
      logNo?: string;
      orNumber?: string;
      code?: string;
      conflictingLogNo?: string;
      error?: string;
    };
    return res.success && res.submissionId && res.submissionCode
      ? {
          success: true,
          data: {
            submissionId: res.submissionId,
            submissionCode: res.submissionCode,
            orderId: res.orderId,
            orderCode: res.orderCode,
            amount: Number(res.amount) || 0,
            newAmountPaid:
              typeof res.newAmountPaid === "number"
                ? res.newAmountPaid
                : undefined,
            remainingBalance:
              typeof res.remainingBalance === "number"
                ? res.remainingBalance
                : undefined,
            paymentStatus: res.paymentStatus,
            linkStatus: res.linkStatus,
            logNo: res.logNo,
            orNumber: res.orNumber,
          },
        }
      : {
          success: false,
          error: res.error || "Unable to approve payment proof.",
          code: res.code,
          conflictingLogNo: res.conflictingLogNo,
        };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

export async function recordOrderPaymentInSupabase(params: {
  orderId: string;
  amount: number;
  paymentMethod: string;
  referenceNumber?: string | null;
  paymentDate?: string;
  remarks?: string;
}): Promise<
  ServiceResult<{
    orderId: string;
    orderCode: string;
    amountPaid: number;
    remainingBalance: number;
    paymentStatus: string;
    logNo: string;
    orNumber?: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("record_order_payment", {
    p_order_id: params.orderId,
    p_amount: params.amount,
    p_payment_method: params.paymentMethod || "Cash",
    p_reference_number: params.referenceNumber || null,
    p_payment_date: params.paymentDate || getTodayIsoDate(),
    p_remarks: params.remarks || "",
  });
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed recording custom order payment.", error);
    return {
      success: false,
      error: error?.message || "Unable to record payment.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    orderId?: string;
    orderCode?: string;
    newAmountPaid?: number;
    amountPaid?: number;
    remainingBalance?: number;
    paymentStatus?: string;
    logNo?: string;
    orNumber?: string;
    error?: string;
  };
  return res.success && res.logNo
    ? {
        success: true,
        data: {
          orderId: res.orderId || params.orderId,
          orderCode: res.orderCode || "",
          amountPaid: Number(res.newAmountPaid ?? res.amountPaid) || 0,
          remainingBalance: Number(res.remainingBalance) || 0,
          paymentStatus: res.paymentStatus || "Partially Paid",
          logNo: res.logNo,
          orNumber: res.orNumber,
        },
      }
    : { success: false, error: res.error || "Unable to record payment." };
}

export async function rejectPaymentProofInSupabase(
  submissionId: string,
  reason: string
): Promise<ServiceResult<{ submissionId: string; submissionCode: string }>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("reject_payment_proof", {
    p_submission_id: submissionId,
    p_reason: reason,
  });
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed rejecting payment proof.", error);
    return { success: false, error: error?.message || "Rejection failed." };
  }
  const res = data as unknown as {
    success: boolean;
    submissionId?: string;
    submissionCode?: string;
    error?: string;
  };
  return res.success && res.submissionId && res.submissionCode
    ? {
        success: true,
        data: {
          submissionId: res.submissionId,
          submissionCode: res.submissionCode,
        },
      }
    : { success: false, error: res.error || "Unable to reject payment proof." };
}

/**
 * Owner-only EXPLICIT revocation of an already-confirmed payment proof.
 * Atomically reverses order amount_paid, removes the corresponding verified
 * sales_transactions row, marks the proof Rejected with owner revocation reason,
 * and marks the associated payment link Revoked.
 */
export async function revokePaymentConfirmationInSupabase(
  submissionId: string,
  reason: string
): Promise<
  ServiceResult<{
    submissionId: string;
    submissionCode: string;
    orderId?: string;
    orderCode?: string;
    newAmountPaid?: number;
    remainingBalance?: number;
    paymentStatus?: string;
    removedLogNo?: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  activeLocalSyncCount += 1;
  try {
    const { data, error } = await supabase.rpc(
      "revoke_payment_proof_confirmation",
      {
        p_submission_id: submissionId,
        p_reason: reason,
      }
    );
    if (error || !data || typeof data !== "object") {
      logError("OwnerRPC", "Failed revoking payment confirmation.", error);
      return {
        success: false,
        error: error?.message || "Unable to revoke payment confirmation.",
      };
    }
    const res = data as unknown as {
      success: boolean;
      submissionId?: string;
      submissionCode?: string;
      orderId?: string;
      orderCode?: string;
      newAmountPaid?: number;
      remainingBalance?: number;
      paymentStatus?: string;
      removedLogNo?: string;
      error?: string;
    };
    return res.success && res.submissionId && res.submissionCode
      ? {
          success: true,
          data: {
            submissionId: res.submissionId,
            submissionCode: res.submissionCode,
            orderId: res.orderId,
            orderCode: res.orderCode,
            newAmountPaid:
              typeof res.newAmountPaid === "number"
                ? res.newAmountPaid
                : undefined,
            remainingBalance:
              typeof res.remainingBalance === "number"
                ? res.remainingBalance
                : undefined,
            paymentStatus: res.paymentStatus,
            removedLogNo: res.removedLogNo,
          },
        }
      : {
          success: false,
          error: res.error || "Unable to revoke payment confirmation.",
        };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

/**
 * Owner-only EXPLICIT revocation of an unverified payment link.
 * Refuses to revoke already-verified links.
 */
export async function revokePaymentVerificationLinkInSupabase(
  linkId: string
): Promise<ServiceResult<{ linkId: string }>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  activeLocalSyncCount += 1;
  try {
    const { data, error } = await supabase.rpc(
      "revoke_payment_verification_link",
      { p_link_id: linkId }
    );
    if (error || !data || typeof data !== "object") {
      logError("OwnerRPC", "Failed revoking payment link.", error);
      return {
        success: false,
        error: error?.message || "Unable to revoke payment verification link.",
      };
    }
    const res = data as unknown as {
      success: boolean;
      linkId?: string;
      error?: string;
    };
    return res.success
      ? { success: true, data: { linkId: res.linkId || linkId } }
      : {
          success: false,
          error: res.error || "Unable to revoke payment verification link.",
        };
  } finally {
    activeLocalSyncCount = Math.max(0, activeLocalSyncCount - 1);
    lastLocalSyncCompletedAt = Date.now();
  }
}

export async function recordWalkInStockSaleInSupabase(params: {
  inventoryItemId: string;
  clientName: string;
  qty: number;
  paymentMethod?: string;
  referenceNumber?: string | null;
  paymentProofImageUrl?: string | null;
  sizeCode?: string | null;
  discountPercentage?: number;
  customerId?: string | null;
}): Promise<
  ServiceResult<{
    entryId: string;
    logNo: string;
    orNumber?: string;
    totalAmount: number;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("record_walk_in_stock_sale", {
    p_inventory_item_id: params.inventoryItemId,
    p_client_name: params.clientName,
    p_qty: params.qty,
    p_payment_method: params.paymentMethod || "Cash",
    p_reference_number: params.referenceNumber || null,
    p_payment_proof_image_url: params.paymentProofImageUrl || null,
    p_size_code: params.sizeCode || null,
    p_discount_percentage: Math.max(0, Number(params.discountPercentage) || 0),
    p_customer_id: params.customerId || null,
  });
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed recording walk-in stock sale.", error);
    return { success: false, error: error?.message || "Stock sale failed." };
  }
  const res = data as unknown as {
    success: boolean;
    entryId?: string;
    logNo?: string;
    orNumber?: string;
    totalAmount?: number;
    error?: string;
  };
  return res.success && res.entryId && res.logNo
    ? {
        success: true,
        data: {
          entryId: res.entryId,
          logNo: res.logNo,
          orNumber: res.orNumber,
          totalAmount: Number(res.totalAmount) || 0,
        },
      }
    : { success: false, error: res.error || "Unable to record stock sale." };
}

export async function approveStaffOvertimeInSupabase(params: {
  overtimeId: string;
  approvalStatus: "Pending" | "Approved" | "Rejected";
  note?: string;
}): Promise<
  ServiceResult<{
    overtimeId: string;
    overtimeCode: string;
    approvalStatus: string;
    overtimePay: number;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("approve_staff_overtime", {
    p_overtime_id: params.overtimeId,
    p_approval_status: params.approvalStatus,
    p_note: params.note || "",
  });
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed updating staff overtime status.", error);
    return {
      success: false,
      error: error?.message || "Unable to update overtime status.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    overtimeId?: string;
    overtimeCode?: string;
    approvalStatus?: string;
    overtimePay?: number;
    error?: string;
  };
  return res.success && res.overtimeId && res.overtimeCode
    ? {
        success: true,
        data: {
          overtimeId: res.overtimeId,
          overtimeCode: res.overtimeCode,
          approvalStatus: res.approvalStatus || params.approvalStatus,
          overtimePay: Number(res.overtimePay) || 0,
        },
      }
    : {
        success: false,
        error: res.error || "Unable to update overtime status.",
      };
}

export async function calculateAndSaveWeeklyPayrollInSupabase(params: {
  staffMemberId: string;
  periodStart: string;
  periodEnd: string;
  adjustments?: number;
  allowPaidAbsence?: boolean;
  notes?: string;
  finalize?: boolean;
}): Promise<
  ServiceResult<{
    recordId: string;
    recordCode: string;
    regularSalary: number;
    overtimeHours: number;
    overtimePay: number;
    adjustments: number;
    totalEarned: number;
    remainingBalance: number;
    status: string;
    attributionMonth: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "calculate_and_save_weekly_payroll",
    {
      p_staff_member_id: params.staffMemberId,
      p_period_start: params.periodStart,
      p_period_end: params.periodEnd,
      p_adjustments: params.adjustments ?? 0,
      p_allow_paid_absence: Boolean(params.allowPaidAbsence),
      p_notes: params.notes || "",
      p_finalize: Boolean(params.finalize),
    }
  );
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed calculating weekly payroll.", error);
    return {
      success: false,
      error: error?.message || "Unable to calculate weekly payroll.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    recordId?: string;
    recordCode?: string;
    regularSalary?: number;
    overtimeHours?: number;
    overtimePay?: number;
    adjustments?: number;
    totalEarned?: number;
    remainingBalance?: number;
    status?: string;
    attributionMonth?: string;
    error?: string;
  };
  return res.success && res.recordId && res.recordCode
    ? {
        success: true,
        data: {
          recordId: res.recordId,
          recordCode: res.recordCode,
          regularSalary: Number(res.regularSalary) || 0,
          overtimeHours: Number(res.overtimeHours) || 0,
          overtimePay: Number(res.overtimePay) || 0,
          adjustments: Number(res.adjustments) || 0,
          totalEarned: Number(res.totalEarned) || 0,
          remainingBalance: Number(res.remainingBalance) || 0,
          status: res.status || "Unpaid",
          attributionMonth:
            res.attributionMonth || params.periodEnd.slice(0, 7),
        },
      }
    : {
        success: false,
        error: res.error || "Unable to calculate weekly payroll.",
      };
}

export async function recordStaffSalaryPaymentInSupabase(params: {
  salaryRecordId: string;
  amount: number;
  paymentDate?: string;
  paymentMethod?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<
  ServiceResult<{
    paymentCode: string;
    amountPaid: number;
    remainingBalance: number;
    status: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("record_staff_salary_payment_v2", {
    p_salary_record_id: params.salaryRecordId,
    p_amount: params.amount,
    p_payment_date: params.paymentDate || getTodayIsoDate(),
    p_payment_method: params.paymentMethod || "Cash",
    p_notes: params.notes || "",
    p_idempotency_key: params.idempotencyKey || null,
  });
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed recording staff salary payment.", error);
    return {
      success: false,
      error: error?.message || "Unable to record staff salary payment.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    paymentCode?: string;
    amountPaid?: number;
    remainingBalance?: number;
    status?: string;
    error?: string;
  };
  return res.success && res.paymentCode
    ? {
        success: true,
        data: {
          paymentCode: res.paymentCode,
          amountPaid: Number(res.amountPaid) || 0,
          remainingBalance: Number(res.remainingBalance) || 0,
          status: res.status || "Partially Paid",
        },
      }
    : {
        success: false,
        error: res.error || "Unable to record staff salary payment.",
      };
}

export async function recordStaffSalaryPaymentCategoryInSupabase(params: {
  salaryRecordId: string;
  paymentCategory: "Daily Rate" | "Overtime";
  expectedAmount: number;
  attendanceRecordId?: string;
  overtimeRecordId?: string;
  paymentDate?: string;
  paymentMethod?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<
  ServiceResult<{
    paymentCode: string;
    paymentAmount: number;
    totalAmountPaid: number;
    remainingBalance: number;
    status: string;
    duplicate: boolean;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "record_staff_component_payment",
    {
      p_salary_record_id: params.salaryRecordId,
      p_payment_category: params.paymentCategory,
      p_attendance_record_id: params.attendanceRecordId || null,
      p_overtime_record_id: params.overtimeRecordId || null,
      p_expected_amount: params.expectedAmount,
      p_payment_date: params.paymentDate || getTodayIsoDate(),
      p_payment_method: params.paymentMethod || "Cash",
      p_notes: params.notes || "",
      p_idempotency_key: params.idempotencyKey || null,
    }
  );
  if (error || !data || typeof data !== "object") {
    logError("OwnerRPC", "Failed recording categorized staff payment.", error);
    return {
      success: false,
      error: error?.message || "Unable to record staff payment.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    duplicate?: boolean;
    paymentCode?: string;
    paymentAmount?: number;
    totalAmountPaid?: number;
    remainingBalance?: number;
    status?: string;
    error?: string;
  };
  return res.success && res.paymentCode
    ? {
        success: true,
        data: {
          paymentCode: res.paymentCode,
          paymentAmount: Number(res.paymentAmount) || 0,
          totalAmountPaid: Number(res.totalAmountPaid) || 0,
          remainingBalance: Number(res.remainingBalance) || 0,
          status: res.status || "Partially Paid",
          duplicate: Boolean(res.duplicate),
        },
      }
    : {
        success: false,
        error: res.error || "Unable to record staff payment.",
      };
}

// ============================================================================
// OWNER MULTI-CONTACT VERIFICATION METHODS (MAX 3 EMAILS + MAX 3 PHONES)
// ============================================================================

export async function fetchOwnerVerificationMethodsFromSupabase(
  ownerId: string
): Promise<ServiceResult<OwnerVerificationMethod[]>> {
  if (!supabase || !ownerId) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase
    .from("owner_verification_methods")
    .select("*")
    .eq("owner_id", ownerId)
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: true });

  if (error) {
    logWarn("VerificationMethods", "Failed fetching verification methods.", error);
    return { success: false, error: error.message };
  }

  return {
    success: true,
    data: ((data || []) as OwnerVerificationMethodRow[]).map(
      mapVerificationMethodRowToDomain
    ),
  };
}

export async function addOwnerVerificationMethodInSupabase(params: {
  methodType: "email" | "phone";
  contactValue: string;
  label?: string;
}): Promise<ServiceResult<{ id: string; contactValue: string; isVerified: boolean }>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("add_owner_verification_method", {
    p_method_type: params.methodType,
    p_contact_value: params.contactValue,
    p_label: params.label || "",
  });
  if (error || !data || typeof data !== "object") {
    logError("VerificationMethods", "Failed adding verification method.", error);
    return {
      success: false,
      error: error?.message || "Unable to add verification method.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    id?: string;
    contactValue?: string;
    isVerified?: boolean;
    method?: {
      id?: string;
      contactValue?: string;
      isVerified?: boolean;
    };
    error?: string;
  };
  const resolvedId = res.method?.id || res.id;
  return res.success && resolvedId
    ? {
        success: true,
        data: {
          id: resolvedId,
          contactValue:
            res.method?.contactValue || res.contactValue || params.contactValue,
          isVerified: Boolean(res.method?.isVerified ?? res.isVerified),
        },
      }
    : {
        success: false,
        error: res.error || "Unable to add verification method.",
      };
}

export async function updateOwnerVerificationMethodInSupabase(params: {
  methodId: string;
  contactValue: string;
  label?: string;
}): Promise<ServiceResult<{ id: string; contactValue: string; isVerified: boolean }>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("update_owner_verification_method", {
    p_method_id: params.methodId,
    p_contact_value: params.contactValue,
    p_label: params.label || "",
  });
  if (error || !data || typeof data !== "object") {
    logError("VerificationMethods", "Failed updating verification method.", error);
    return {
      success: false,
      error: error?.message || "Unable to update verification method.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    id?: string;
    contactValue?: string;
    isVerified?: boolean;
    method?: {
      id?: string;
      contactValue?: string;
      isVerified?: boolean;
    };
    error?: string;
  };
  const resolvedId = res.method?.id || res.id;
  return res.success && resolvedId
    ? {
        success: true,
        data: {
          id: resolvedId,
          contactValue:
            res.method?.contactValue || res.contactValue || params.contactValue,
          isVerified: Boolean(res.method?.isVerified ?? res.isVerified),
        },
      }
    : {
        success: false,
        error: res.error || "Unable to update verification method.",
      };
}

export async function removeOwnerVerificationMethodInSupabase(
  ownerId: string,
  methodId: string
): Promise<ServiceResult<boolean>> {
  if (!supabase || !ownerId) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { error } = await supabase
    .from("owner_verification_methods")
    .delete()
    .eq("id", methodId)
    .eq("owner_id", ownerId);
  if (error) {
    return {
      success: false,
      error: error.message || "Unable to remove verification method.",
    };
  }
  return { success: true, data: true };
}

export async function initiateVerificationMethodChallengeInSupabase(
  methodId: string
): Promise<
  ServiceResult<{
    methodId: string;
    methodType: "email" | "phone";
    contactValue: string;
    expiresAt: string;
    cooldownSeconds: number;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "initiate_verification_method_challenge",
    { p_method_id: methodId }
  );
  if (error || !data || typeof data !== "object") {
    logError("VerificationMethods", "Failed initiating verification challenge.", error);
    return {
      success: false,
      error: error?.message || "Unable to start verification challenge.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    methodId?: string;
    methodType?: "email" | "phone";
    contactValue?: string;
    expiresAt?: string;
    cooldownSeconds?: number;
    error?: string;
  };
  return res.success && res.methodId
    ? {
        success: true,
        data: {
          methodId: res.methodId,
          methodType: res.methodType || "email",
          contactValue: res.contactValue || "",
          expiresAt: res.expiresAt || "",
          cooldownSeconds: Number(res.cooldownSeconds) || 30,
        },
      }
    : {
        success: false,
        error: res.error || "Unable to start verification challenge.",
      };
}

export async function confirmVerificationMethodChallengeInSupabase(
  methodId: string,
  code: string
): Promise<ServiceResult<{ methodId: string; isVerified: boolean }>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "confirm_verification_method_challenge",
    { p_method_id: methodId, p_code: code.trim() }
  );
  if (error || !data || typeof data !== "object") {
    logError("VerificationMethods", "Failed confirming verification code.", error);
    return {
      success: false,
      error: error?.message || "Unable to confirm verification code.",
    };
  }
  const res = data as unknown as {
    success: boolean;
    methodId?: string;
    verifiedAt?: string;
    alreadyVerified?: boolean;
    error?: string;
  };
  return res.success
    ? {
        success: true,
        data: { methodId: res.methodId || methodId, isVerified: true },
      }
    : {
        success: false,
        error: res.error || "Invalid or expired verification code.",
      };
}

export async function markOwnerAuthEmailVerifiedInSupabase(
  methodId: string
): Promise<ServiceResult<boolean>> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc("mark_owner_auth_email_verified", {
    p_method_id: methodId,
  });
  if (error || !data || typeof data !== "object") {
    return { success: false, error: error?.message || "Sync failed." };
  }
  const res = data as unknown as { success: boolean; error?: string };
  return res.success
    ? { success: true, data: true }
    : { success: false, error: res.error || "Unable to mark email verified." };
}

/**
 * Subscribes to live PostgreSQL changes (debounced) so buyer proof submissions,
 * order payment status changes, logbook updates, and multi-device edits appear
 * immediately across all modules without flooding database reads.
 */
export function subscribeToRealtimeStoreChanges(
  storeOwnerId: string,
  onRemoteUpdate: () => void
): () => void {
  if (!supabase || !storeOwnerId) return () => {};

  let realtimeTimer: number | undefined;
  const triggerDebounced = (): void => {
    // Ignore our own recent write echoes so local typing is never disrupted
    if (
      activeLocalSyncCount > 0 ||
      pendingSyncArgs !== null ||
      Date.now() - lastLocalSyncCompletedAt < 1400
    ) {
      return;
    }
    if (realtimeTimer !== undefined && typeof window !== "undefined") {
      window.clearTimeout(realtimeTimer);
    }
    if (typeof window === "undefined") {
      onRemoteUpdate();
      return;
    }
    realtimeTimer = window.setTimeout(() => {
      realtimeTimer = undefined;
      if (activeLocalSyncCount > 0 || pendingSyncArgs !== null) return;
      onRemoteUpdate();
    }, 450);
  };

  const sharedTables = [
    "customers",
    "custom_orders",
    "order_size_items",
    "order_fulfillment_checklists",
    "inventory_items",
    "inventory_item_sizes",
    "inventory_movements",
    "payment_verification_links",
    "payment_proof_submissions",
    "sales_transactions",
    "staff_members",
    "staff_attendance_records",
    "staff_overtime_records",
    "staff_salary_records",
    "staff_salary_payments",
    "notifications",
  ];

  let channel = supabase.channel(`jm-store-${storeOwnerId}`);
  for (const table of sharedTables) {
    channel = channel.on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table,
        filter: `owner_id=eq.${storeOwnerId}`,
      },
      triggerDebounced
    );
  }
  channel.subscribe();

  return () => {
    if (realtimeTimer !== undefined && typeof window !== "undefined") {
      window.clearTimeout(realtimeTimer);
    }
    void supabase?.removeChannel(channel);
  };
}

/**
 * Retrieves the Owner-configured authorized discount percentages from Supabase.
 */
export async function getAuthorizedDiscountPercentagesFromSupabase(): Promise<
  number[]
> {
  const fallback = [0, 5, 10, 15, 20];
  if (!supabase) return fallback;
  const { data, error } = await supabase.rpc(
    "get_authorized_discount_percentages"
  );
  if (error || !data || typeof data !== "object" || Array.isArray(data)) {
    return fallback;
  }
  const raw = (data as { percentages?: unknown }).percentages;
  if (!Array.isArray(raw) || raw.length === 0) return fallback;
  const clean = Array.from(
    new Set(
      raw
        .map((v) => Math.round(Number(v)))
        .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100)
    )
  ).sort((a, b) => a - b);
  if (!clean.includes(0)) clean.unshift(0);
  return clean;
}

/**
 * Owner-only: saves updated authorized discount percentages in Supabase.
 */
export async function updateAuthorizedDiscountPercentagesInSupabase(
  percentages: number[]
): Promise<{ success: boolean; percentages?: number[]; error?: string }> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "update_authorized_discount_percentages",
    { p_percentages: percentages }
  );
  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to save authorized discount options.",
    };
  }
  const res = data as Record<string, unknown>;
  if (!res.success) {
    return {
      success: false,
      error: String(res.error || "Unable to update authorized discounts."),
    };
  }
  const next = Array.isArray(res.percentages)
    ? res.percentages.map((n) => Math.round(Number(n)))
    : percentages;
  return { success: true, percentages: next };
}

/**
 * Applies an Owner-authorized discount percentage atomically to a custom order.
 */
export async function applyAuthorizedOrderDiscountInSupabase(
  orderDbId: string,
  discountPercentage: number
): Promise<
  ServiceResult<{
    discountPercentage: number;
    discountAmount: number;
    totalAmount: number;
    remainingBalance: number;
    paymentStatus: string;
  }>
> {
  if (!supabase) {
    return { success: false, error: "Supabase client is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "apply_authorized_order_discount",
    {
      p_order_id: orderDbId,
      p_discount_percentage: Math.max(0, Number(discountPercentage) || 0),
    }
  );
  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to apply authorized discount.",
    };
  }
  const res = data as Record<string, unknown>;
  if (!res.success) {
    return {
      success: false,
      error: String(res.error || "Unable to apply authorized discount."),
    };
  }
  return {
    success: true,
    data: {
      discountPercentage: Number(res.discountPercentage) || 0,
      discountAmount: Number(res.discountAmount) || 0,
      totalAmount: Number(res.totalAmount) || 0,
      remainingBalance: Number(res.remainingBalance) || 0,
      paymentStatus: String(res.paymentStatus || "Unpaid"),
    },
  };
}
