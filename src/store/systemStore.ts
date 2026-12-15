// ============================================================================
// JM MAKER SPORTSWEAR — CENTRAL FRONTEND SYSTEM STORE
// Manages local state initialization, persistence, order selection, logbook
// entries, notifications, audit logs, and custom-order inventory sync.
// ============================================================================

import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  LEGACY_STORAGE_KEYS,
  STORAGE_KEY,
} from "../config/constants";
import type {
  AuditActionType,
  CustomerRecord,
  CustomOrder,
  FulfillmentChecklist,
  InventoryItem,
  InventoryMovementEntry,
  InventoryMovementType,
  LogbookPaymentType,
  OrderPaymentStatus,
  OwnerNotification,
  PaymentMethod,
  SalesCategory,
  SalesLogbookEntry,
  StaffAttendanceRecord,
  StaffMember,
  StaffOvertimeRecord,
  StaffPayBasis,
  StaffSalaryPayment,
  StaffSalaryRecord,
  StockCondition,
  SystemState,
} from "../types/system.types";
import {
  computeOrderPaymentStatus,
  computeOvertimePay,
  computeRemainingBalance,
  computeRemainingSalary,
  computeSalaryStatus,
  computeStockStatus,
  getSalaryRecordAttributionMonth,
  inferSalesCategory,
  OVERTIME_HOURLY_RATE,
  roundCurrency,
} from "../utils/calculations";
import {
  formatLogbookDateNow,
  formatPeso,
  formatTimeNow,
  getTodayIsoDate,
  inferIsoDateFromDisplay,
} from "../utils/formatters";
import { logError } from "../utils/logger";

/** Creates a blank 4-step fulfillment checklist for a new custom order. */
export function createEmptyFulfillmentChecklist(): FulfillmentChecklist {
  return {
    orderReviewed: false,
    designPrepared: false,
    itemsProduced: false,
    quantitiesVerified: false,
    qualityChecked: false,
  };
}

/** Ensures a CustomOrder always has an initialized fulfillmentChecklist object. */
export function getOrderChecklist(order: CustomOrder): FulfillmentChecklist {
  if (!order.fulfillmentChecklist) {
    order.fulfillmentChecklist = createEmptyFulfillmentChecklist();
  }
  return order.fulfillmentChecklist;
}

/**
 * Clean, empty initial state — zero preloaded demo customers, orders,
 * inventory items, transactions, notifications, or fake logs.
 */
export function createEmptySystemState(): SystemState {
  return {
    customers: [],
    selectedOrderId: "",
    baseMonthlyRevenue: 0,
    lastBackupTime: "Not yet backed up",
    historicalMonthlySales: [],
    storePaymentLink: "",
    storePaymentLinkLabel: "Official JM Maker Customer Payment Link",
    paymentVerificationLinks: [],
    paymentProofSubmissions: [],
    staffMembers: [],
    staffAttendance: [],
    staffOvertimeRecords: [],
    staffSalaryRecords: [],
    staffSalaryPayments: [],
    orders: [],
    inventory: [],
    inventoryMovements: [],
    salesLogbook: [],
    notifications: [],
    auditLogs: [],
  };
}

/** Loads and normalizes the current system state from localStorage. */
export function loadSystemState(): SystemState {
  try {
    // Clear legacy storage keys that previously contained preloaded demo records
    LEGACY_STORAGE_KEYS.forEach((oldKey) => {
      if (localStorage.getItem(oldKey) !== null) {
        localStorage.removeItem(oldKey);
      }
    });

    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const fresh = createEmptySystemState();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
      return fresh;
    }

    const parsed = JSON.parse(raw) as Partial<SystemState>;
    const empty = createEmptySystemState();

    const inventory: InventoryItem[] = Array.isArray(parsed.inventory)
      ? parsed.inventory.map((item) => {
          const safeQty = Math.max(0, Number(item.qty) || 0);
          const threshold =
            Number(item.lowStockThreshold) || DEFAULT_LOW_STOCK_THRESHOLD;
          const unitPrice = Math.max(0, Number(item.unitPrice) || 0);
          const status: StockCondition =
            item.category === "Completed Custom"
              ? "Pending Release"
              : computeStockStatus(safeQty, threshold);
          return {
            ...item,
            qty: safeQty,
            unitPrice,
            lowStockThreshold: threshold,
            status,
          };
        })
      : [];

    const orders: CustomOrder[] = Array.isArray(parsed.orders)
      ? parsed.orders.map((o) => {
          const safeTotal = Math.max(0, roundCurrency(o.totalAmount));
          const safePaid = Math.min(safeTotal, Math.max(0, roundCurrency(o.amountPaid)));
          return {
            ...o,
            totalAmount: safeTotal,
            amountPaid: safePaid,
            remainingBalance: computeRemainingBalance(safeTotal, safePaid),
            paymentStatus: computeOrderPaymentStatus(safeTotal, safePaid),
            fulfillmentChecklist:
              o.fulfillmentChecklist || createEmptyFulfillmentChecklist(),
          };
        })
      : [];

    const salesLogbook: SalesLogbookEntry[] = Array.isArray(parsed.salesLogbook)
      ? parsed.salesLogbook.map((e) => {
          const qty = Math.max(1, Number(e.qty) || 1);
          const isoDate = e.isoDate || inferIsoDateFromDisplay(e.dateTime);
          const unitPrice =
            typeof e.unitPrice === "number" && e.unitPrice > 0
              ? e.unitPrice
              : Math.round((Number(e.amountPaid) || 0) / qty);
          const normalizedEntry: SalesLogbookEntry = {
            ...e,
            qty,
            isoDate,
            unitPrice,
            paymentMethod: e.paymentMethod || "Cash",
            isVerified: e.isVerified !== false,
          };
          normalizedEntry.salesCategory = inferSalesCategory(normalizedEntry);
          return normalizedEntry;
        })
      : [];

    const selectedOrderId =
      parsed.selectedOrderId &&
      orders.some((o) => o.id === parsed.selectedOrderId)
        ? parsed.selectedOrderId
        : orders[0]?.id || "";

    const staffMembers: StaffMember[] = Array.isArray(parsed.staffMembers)
      ? parsed.staffMembers.map((s) => {
          const validAge =
            typeof s.age === "number" && Number.isFinite(s.age) && s.age >= 15 && s.age <= 100
              ? Math.floor(s.age)
              : null;
          const payBasis: StaffPayBasis =
            s.payBasis === "Fixed Weekly" || s.payBasis === "Hourly Rate"
              ? s.payBasis
              : s.salaryPeriod === "Weekly"
                ? "Fixed Weekly"
                : "Daily Rate";
          return {
            ...s,
            age: validAge,
            address: typeof s.address === "string" ? s.address : "",
            registeredDate:
              typeof s.registeredDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.registeredDate)
                ? s.registeredDate
                : getTodayIsoDate(),
            contactNumber: s.contactNumber || "",
            roleLevel: s.roleLevel || "staff",
            availabilityStatus: s.availabilityStatus || "On Duty",
            accountStatus: s.accountStatus || "Active",
            shiftSchedule: s.shiftSchedule || "Mon–Sat 8:00 AM – 5:00 PM",
            salaryRate: Math.max(0, roundCurrency(s.salaryRate ?? 0)),
            salaryPeriod:
              s.salaryPeriod === "Weekly" || s.salaryPeriod === "Monthly"
                ? s.salaryPeriod
                : "Daily",
            payBasis,
            permissions: {
              canManagePOS: Boolean(s.permissions?.canManagePOS ?? false),
              canManageOrders: Boolean(s.permissions?.canManageOrders ?? false),
              canManageInventory: Boolean(s.permissions?.canManageInventory ?? false),
              canVerifyPayments: Boolean(s.permissions?.canVerifyPayments ?? false),
              canViewReports: Boolean(s.permissions?.canViewReports ?? false),
            },
          };
        })
      : [];

    const staffAttendance: StaffAttendanceRecord[] = Array.isArray(
      parsed.staffAttendance
    )
      ? parsed.staffAttendance.map((att) => ({
          ...att,
          attendanceDate: att.attendanceDate || getTodayIsoDate(),
          status: att.status || "Present",
          timeIn: att.timeIn || "",
          timeOut: att.timeOut || "",
          remarks: att.remarks || "",
          updatedAt: att.updatedAt || formatTimeNow(),
        }))
      : [];

    const staffOvertimeRecords: StaffOvertimeRecord[] = Array.isArray(
      parsed.staffOvertimeRecords
    )
      ? parsed.staffOvertimeRecords.map((ot) => {
          const hrs = Math.max(0.25, Math.min(16, roundCurrency(ot.overtimeHours || 1)));
          return {
            ...ot,
            overtimeDate: ot.overtimeDate || getTodayIsoDate(),
            overtimeHours: hrs,
            hourlyRate: OVERTIME_HOURLY_RATE,
            overtimePay: computeOvertimePay(hrs),
            approvalStatus:
              ot.approvalStatus === "Approved" || ot.approvalStatus === "Rejected"
                ? ot.approvalStatus
                : "Pending",
            reason: ot.reason || "",
            editHistory: Array.isArray(ot.editHistory) ? ot.editHistory : [],
            updatedAt: ot.updatedAt || formatLogbookDateNow(),
          };
        })
      : [];

    const staffSalaryPayments: StaffSalaryPayment[] = Array.isArray(
      parsed.staffSalaryPayments
    )
      ? parsed.staffSalaryPayments.map((p) => ({
          ...p,
          salaryPeriod:
            p.salaryPeriod === "Weekly" || p.salaryPeriod === "Monthly"
              ? p.salaryPeriod
              : "Daily",
          periodLabel: p.periodLabel || p.paymentDate || getTodayIsoDate(),
          amountPaid: Math.max(0, roundCurrency(p.amountPaid)),
          remainingAfter: Math.max(0, roundCurrency(p.remainingAfter)),
          paymentDate: p.paymentDate || getTodayIsoDate(),
          paymentMethod: p.paymentMethod || "Cash",
          notes: p.notes || "",
          referenceNote: p.referenceNote || p.notes || "",
          idempotencyKey: p.idempotencyKey || undefined,
          recordedAt: p.recordedAt || formatLogbookDateNow(),
        }))
      : [];

    const staffSalaryRecords: StaffSalaryRecord[] = Array.isArray(
      parsed.staffSalaryRecords
    )
      ? parsed.staffSalaryRecords.map((rec) => {
          const totalEarned = Math.max(0, roundCurrency(rec.totalEarned));
          const amountPaid = Math.max(0, roundCurrency(rec.amountPaid));
          const remainingBalance = computeRemainingSalary(totalEarned, amountPaid);
          const overtimeHours = Math.max(0, roundCurrency(rec.overtimeHours ?? 0));
          const overtimePay =
            rec.overtimePay !== undefined
              ? Math.max(0, roundCurrency(rec.overtimePay))
              : computeOvertimePay(overtimeHours);
          const adjustments = roundCurrency(rec.adjustments ?? 0);
          const regularSalary =
            rec.regularSalary !== undefined
              ? Math.max(0, roundCurrency(rec.regularSalary))
              : Math.max(0, roundCurrency(totalEarned - overtimePay - adjustments));
          const payBasis: StaffPayBasis =
            rec.payBasis === "Fixed Weekly" || rec.payBasis === "Hourly Rate"
              ? rec.payBasis
              : "Daily Rate";
          const normalizedRec: StaffSalaryRecord = {
            ...rec,
            salaryRate: Math.max(0, roundCurrency(rec.salaryRate)),
            salaryPeriod:
              rec.salaryPeriod === "Weekly" || rec.salaryPeriod === "Monthly"
                ? rec.salaryPeriod
                : "Daily",
            payBasis,
            periodStart: rec.periodStart || undefined,
            periodEnd: rec.periodEnd || undefined,
            periodLabel: rec.periodLabel || getTodayIsoDate(),
            unitsWorked: Math.max(0, Number(rec.unitsWorked) || 1),
            presentDays: Math.max(0, roundCurrency(rec.presentDays ?? 0)),
            absentDays: Math.max(0, Math.floor(Number(rec.absentDays) || 0)),
            regularSalary,
            overtimeHours,
            overtimePay,
            adjustments,
            allowPaidAbsence: Boolean(rec.allowPaidAbsence),
            isFinalized: Boolean(rec.isFinalized || computeSalaryStatus(totalEarned, amountPaid) === "Paid"),
            editHistory: Array.isArray(rec.editHistory) ? rec.editHistory : [],
            totalEarned,
            amountPaid,
            remainingBalance,
            status: computeSalaryStatus(totalEarned, amountPaid),
            updatedAt: rec.updatedAt || formatLogbookDateNow(),
          };
          normalizedRec.attributionMonth = getSalaryRecordAttributionMonth(normalizedRec);
          return normalizedRec;
        })
      : [];

    const customers: CustomerRecord[] = Array.isArray(parsed.customers)
      ? parsed.customers.map((c) => ({
          ...c,
          customerCode: c.customerCode || c.id,
          contactNumber: c.contactNumber || "",
          email: c.email || "",
          organization: c.organization || "",
          notes: c.notes || "",
        }))
      : [];

    const inventoryMovements: InventoryMovementEntry[] = Array.isArray(
      parsed.inventoryMovements
    )
      ? parsed.inventoryMovements.map((m) => ({
          ...m,
          movementCode: m.movementCode || m.id,
          actorName: m.actorName || "JM Maker Owner/Manager",
          isoDate: m.isoDate || getTodayIsoDate(),
        }))
      : [];

    return {
      ...empty,
      customers,
      selectedOrderId,
      orders,
      inventory,
      inventoryMovements,
      salesLogbook,
      staffMembers,
      staffAttendance,
      staffOvertimeRecords,
      staffSalaryRecords,
      staffSalaryPayments,
      storePaymentLink:
        typeof parsed.storePaymentLink === "string"
          ? parsed.storePaymentLink
          : "",
      storePaymentLinkLabel:
        typeof parsed.storePaymentLinkLabel === "string" &&
        parsed.storePaymentLinkLabel.trim()
          ? parsed.storePaymentLinkLabel
          : "Official JM Maker Customer Payment Link",
      paymentVerificationLinks: Array.isArray(parsed.paymentVerificationLinks)
        ? parsed.paymentVerificationLinks
        : [],
      paymentProofSubmissions: Array.isArray(parsed.paymentProofSubmissions)
        ? parsed.paymentProofSubmissions
        : [],
      historicalMonthlySales: [],
      notifications: Array.isArray(parsed.notifications)
        ? parsed.notifications
        : [],
      baseMonthlyRevenue: 0,
      lastBackupTime: parsed.lastBackupTime || "Not yet backed up",
      auditLogs: Array.isArray(parsed.auditLogs)
        ? parsed.auditLogs.map((a) => ({
            ...a,
            actorName: a.actorName || "JM Maker Owner/Manager",
            actorRole: a.actorRole || "owner_manager",
            actionType: a.actionType || inferAuditActionType(a.module, a.action),
          }))
        : [],
    };
  } catch (err) {
    logError(
      "SystemStore",
      "Failed to parse stored system state; falling back to clean empty state.",
      err
    );
    return createEmptySystemState();
  }
}

/** Saves the current SystemState snapshot into localStorage. */
export function saveSystemState(state: SystemState): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

/** Clears all local records and restores the clean empty initial state. */
export function resetSystemState(): SystemState {
  const empty = createEmptySystemState();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(empty));
  return empty;
}

/** Returns the currently selected custom order, or null if no orders exist. */
export function getSelectedOrder(state: SystemState): CustomOrder | null {
  if (!state.orders || state.orders.length === 0) return null;
  return (
    state.orders.find((o) => o.id === state.selectedOrderId) ||
    state.orders[0] ||
    null
  );
}

function readActiveActorFromSession(): {
  actorName: string;
  actorRole: string;
  staffMemberId?: string;
} {
  try {
    const raw =
      (typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("jm_owner_session")) ||
      (typeof localStorage !== "undefined" &&
        localStorage.getItem("jm_owner_session"));
    if (raw) {
      const parsed = JSON.parse(raw) as {
        ownerName?: string;
        role?: string;
        staffMemberId?: string;
      };
      if (parsed?.ownerName) {
        return {
          actorName: parsed.ownerName,
          actorRole: parsed.role || "owner_manager",
          staffMemberId: parsed.staffMemberId,
        };
      }
    }
  } catch {
    // Fallback to default Owner/Manager label
  }
  return { actorName: "JM Maker Owner/Manager", actorRole: "owner_manager" };
}

function inferAuditActionType(
  moduleName: string,
  action: string
): AuditActionType {
  const m = moduleName.toLowerCase();
  const a = action.toLowerCase();
  if (a.includes("signed in") || a.includes("logged in")) return "login";
  if (a.includes("signed out") || a.includes("logged out")) return "logout";
  if (a.includes("selling price") || a.includes("price of")) return "price_change";
  if (m.includes("inventory")) return "inventory_update";
  if (m.includes("security") || m.includes("session")) return "security";
  if (m.includes("staff")) return "staff_admin";
  if (m.includes("payment") || m.includes("checkout") || m.includes("sales")) {
    return "payment";
  }
  if (m.includes("backup") || a.includes("backup") || a.includes("restored")) {
    return "backup";
  }
  if (m.includes("order") || m.includes("fulfillment")) return "order_update";
  return "system";
}

/** Appends a timestamped, actor-attributed record to the immutable audit trail. */
export function appendAuditLog(
  state: SystemState,
  moduleName: string,
  action: string,
  meta?: {
    actionType?: AuditActionType;
    actorName?: string;
    actorRole?: string;
    staffMemberId?: string;
    relatedOrderId?: string;
    recordAffected?: string;
    previousValue?: string;
    updatedValue?: string;
  }
): void {
  const activeActor = readActiveActorFromSession();
  state.auditLogs.unshift({
    id: `LOG-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    timestamp: formatTimeNow(),
    module: moduleName,
    action,
    recordAffected: meta?.recordAffected || "",
    previousValue: meta?.previousValue,
    updatedValue: meta?.updatedValue,
    actorName: meta?.actorName || activeActor.actorName,
    actorRole: meta?.actorRole || activeActor.actorRole,
    staffMemberId: meta?.staffMemberId || activeActor.staffMemberId,
    actionType: meta?.actionType || inferAuditActionType(moduleName, action),
    relatedOrderId: meta?.relatedOrderId,
  });
}

/** Appends a numbered transaction record to the consolidated Sales Logbook. */
export function appendLogbookEntry(
  state: SystemState,
  entry: Omit<SalesLogbookEntry, "logNo" | "dateTime" | "orNumber" | "isoDate"> & {
    isoDate?: string;
    logNo?: string;
    orNumber?: string;
  }
): SalesLogbookEntry {
  const nextNum = state.salesLogbook.length + 1;
  const padded = String(nextNum).padStart(3, "0");
  const year = new Date().getFullYear();
  const inferredCategory: SalesCategory =
    entry.salesCategory ||
    (entry.paymentType === "Walk-In Stock Sale" ||
    entry.orderId === "STOCK" ||
    Boolean(entry.productId)
      ? "finished_goods"
      : "custom_orders");
  const fullEntry: SalesLogbookEntry = {
    ...entry,
    logNo: entry.logNo || `TXN-${year}-${padded}`,
    dateTime: formatLogbookDateNow(),
    isoDate: entry.isoDate || getTodayIsoDate(),
    orNumber: entry.orNumber || `INV-${entry.orderId.replace("#", "")}-${padded}`,
    salesCategory: inferredCategory,
    isVerified: entry.isVerified !== false,
    verifiedAt: entry.verifiedAt || formatLogbookDateNow(),
  };
  state.salesLogbook.unshift(fullEntry);
  return fullEntry;
}

/** Keeps an order's cached remainingBalance and paymentStatus fields synchronized. */
export function syncOrderFinancialState(order: CustomOrder): void {
  const safeTotal = Math.max(0, roundCurrency(order.totalAmount));
  const safePaid = Math.min(safeTotal, Math.max(0, roundCurrency(order.amountPaid)));
  order.totalAmount = safeTotal;
  order.amountPaid = safePaid;
  order.remainingBalance = computeRemainingBalance(safeTotal, safePaid);
  order.paymentStatus = computeOrderPaymentStatus(safeTotal, safePaid);
}

/**
 * Adds an unread alert to the Owner/Manager Notifications feed with smart
 * deduplication so repeated stock or status checks do not spam duplicate alerts.
 */
export function pushNotification(
  state: SystemState,
  notif: Omit<OwnerNotification, "id" | "timestamp" | "read">
): void {
  const existingUnread = state.notifications.find(
    (n) =>
      !n.read &&
      n.category === notif.category &&
      n.title === notif.title &&
      (n.linkedOrderId || "") === (notif.linkedOrderId || "")
  );
  if (existingUnread) {
    existingUnread.message = notif.message;
    existingUnread.severity = notif.severity;
    existingUnread.timestamp = formatTimeNow();
    return;
  }

  state.notifications.unshift({
    id: `NOTIF-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: formatTimeNow(),
    read: false,
    ...notif,
  });
}

/** Generates the next sequential customer code (e.g., CUST-001). */
export function generateNextCustomerCode(existing: CustomerRecord[]): string {
  const used = new Set(
    existing
      .map((c) => Number.parseInt(c.customerCode.replace(/\D/g, ""), 10))
      .filter((n) => !Number.isNaN(n))
  );
  let next = used.size > 0 ? Math.max(...used) + 1 : 1;
  while (used.has(next)) next += 1;
  return `CUST-${String(next).padStart(3, "0")}`;
}

/**
 * Finds an existing customer by ID or case-insensitive name, or registers a
 * new customer record automatically so orders and payments remain linked.
 */
export function findOrCreateCustomer(
  state: SystemState,
  input: {
    customerId?: string;
    fullName: string;
    contactNumber?: string;
    email?: string;
    organization?: string;
  }
): CustomerRecord | null {
  const cleanName = input.fullName.trim();
  if (cleanName.length < 2) return null;
  if (!Array.isArray(state.customers)) state.customers = [];
  const cleanContact = (input.contactNumber || "").trim();
  const cleanOrg = (input.organization || "").trim();

  if (input.customerId) {
    const byId = state.customers.find((c) => c.id === input.customerId);
    if (byId) {
      // Reuse existing customer relationship when editing an order if name matches or updates same contact
      const sameName =
        byId.fullName.trim().toLowerCase() === cleanName.toLowerCase();
      const sameContact =
        Boolean(cleanContact) &&
        byId.contactNumber.trim() === cleanContact;
      if (sameName || sameContact) {
        byId.fullName = cleanName;
        if (cleanContact) byId.contactNumber = cleanContact;
        if (cleanOrg) byId.organization = cleanOrg;
        return byId;
      }
    }
  }

  const byName = state.customers.find(
    (c) => c.fullName.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (byName) {
    if (cleanContact) byName.contactNumber = cleanContact;
    if (cleanOrg) byName.organization = cleanOrg;
    return byName;
  }

  const customerCode = generateNextCustomerCode(state.customers);
  const created: CustomerRecord = {
    id: customerCode,
    customerCode,
    fullName: cleanName,
    contactNumber: cleanContact,
    email: (input.email || "").trim(),
    organization: cleanOrg,
    notes: "",
    createdAt: formatTimeNow(),
  };
  state.customers.unshift(created);
  return created;
}

/** Appends a stock movement entry to Finished Goods Inventory Movement History. */
export function recordInventoryMovement(
  state: SystemState,
  input: {
    inventoryItemId?: string;
    relatedOrderId?: string;
    itemName: string;
    movementType: InventoryMovementType;
    qtyChange: number;
    previousQty: number;
    newQty: number;
    referenceCode?: string;
    reason?: string;
  }
): InventoryMovementEntry {
  if (!Array.isArray(state.inventoryMovements)) {
    state.inventoryMovements = [];
  }
  const activeActor = readActiveActorFromSession();
  const year = new Date().getFullYear();
  const nextSeq = state.inventoryMovements.length + 1;
  const movementCode = `MOV-${year}-${String(nextSeq).padStart(4, "0")}`;
  const entry: InventoryMovementEntry = {
    id: movementCode,
    movementCode,
    inventoryItemId: input.inventoryItemId,
    relatedOrderId: input.relatedOrderId,
    itemName: input.itemName,
    movementType: input.movementType,
    qtyChange: input.qtyChange,
    previousQty: Math.max(0, input.previousQty),
    newQty: Math.max(0, input.newQty),
    referenceCode: input.referenceCode || "",
    reason: input.reason || "",
    actorName: activeActor.actorName,
    timestamp: formatLogbookDateNow(),
    isoDate: getTodayIsoDate(),
  };
  state.inventoryMovements.unshift(entry);
  return entry;
}

/** Normalizes a payment reference number for duplicate checks. */
export function normalizePaymentRef(raw?: string): string {
  return (raw || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9-_]/g, "")
    .toUpperCase();
}

/** Returns true if a non-empty payment reference number already exists in the ledger. */
export function hasDuplicatePaymentReference(
  state: SystemState,
  referenceNumber?: string
): boolean {
  const norm = normalizePaymentRef(referenceNumber);
  if (!norm) return false;
  return (state.salesLogbook || []).some(
    (entry) => normalizePaymentRef(entry.referenceNumber) === norm
  );
}

/**
 * Records a manual order payment (downpayment, partial installment, balance
 * settlement, or full payment) with strict balance, GCash reference, and
 * duplicate reference validation.
 */
export function recordManualOrderPayment(
  state: SystemState,
  input: {
    orderId: string;
    amount: number;
    paymentMethod: PaymentMethod;
    referenceNumber?: string;
    paymentDate?: string;
    remarks?: string;
    sizeCode?: string;
    logNo?: string;
    orNumber?: string;
  }
): {
  success: boolean;
  error?: string;
  entry?: SalesLogbookEntry;
  paymentStatus?: OrderPaymentStatus;
} {
  const order = state.orders.find((o) => o.id === input.orderId);
  if (!order) {
    return { success: false, error: "Custom order not found." };
  }
  if (order.stage === "Cancelled") {
    return {
      success: false,
      error: "Cannot record a payment for a cancelled order.",
    };
  }

  const prevPaid = Math.max(0, Number(order.amountPaid) || 0);
  const remaining = Math.max(0, order.totalAmount - prevPaid);
  if (remaining <= 0) {
    return { success: false, error: "This order is already Fully Paid." };
  }

  const amount = Math.round((Number(input.amount) || 0) * 100) / 100;
  if (amount <= 0) {
    return {
      success: false,
      error: "Payment amount must be greater than \u20B10.",
    };
  }
  if (amount > remaining) {
    return {
      success: false,
      error: `Payment amount (${formatPeso(
        amount,
        true
      )}) exceeds the remaining balance (${formatPeso(remaining, true)}).`,
    };
  }

  const normRef = normalizePaymentRef(input.referenceNumber);
  if (input.paymentMethod === "GCash" && normRef.length < 4) {
    return {
      success: false,
      error:
        "GCash reference number is required (at least 4 characters) when recording GCash payments.",
    };
  }
  if (normRef && normRef.length < 4) {
    return {
      success: false,
      error: "Payment reference number must be at least 4 characters.",
    };
  }
  if (normRef && hasDuplicatePaymentReference(state, normRef)) {
    return {
      success: false,
      error: `Duplicate payment reference number "${normRef}" has already been recorded.`,
    };
  }

  const newPaid = Math.min(order.totalAmount, prevPaid + amount);
  const newBalance = Math.max(0, order.totalAmount - newPaid);
  const paymentType: LogbookPaymentType =
    newBalance === 0 && prevPaid === 0
      ? "Full Payment"
      : newBalance === 0
      ? "Balance Settlement"
      : prevPaid === 0
      ? "Downpayment"
      : "Partial Payment";

  const paymentStatus = computeOrderPaymentStatus(order.totalAmount, newPaid);
  order.amountPaid = newPaid;
  syncOrderFinancialState(order);

  const entry = appendLogbookEntry(state, {
    logNo: input.logNo,
    orNumber: input.orNumber,
    orderId: `#${order.id}`,
    customerId: order.customerId,
    clientName: order.clientName,
    particulars: `${order.sublimationType} (${paymentType})`,
    qty: Math.max(1, order.totalQty),
    unitPrice: order.unitPrice,
    paymentType,
    paymentMethod: input.paymentMethod,
    salesCategory: "custom_orders",
    isVerified: true,
    referenceNumber: normRef || undefined,
    amountPaid: amount,
    balanceRemaining: newBalance,
    isoDate: input.paymentDate || getTodayIsoDate(),
    remarks:
      (input.remarks || "").trim() ||
      `${paymentType} via ${input.paymentMethod}${
        normRef ? ` (Ref: ${normRef})` : ""
      }`,
  });

  appendAuditLog(
    state,
    "POS & Billing",
    `Recorded ${paymentType} of ${formatPeso(amount, true)} via ${
      input.paymentMethod
    }${normRef ? ` (Ref: ${normRef})` : ""} for Order #${order.id} (${
      order.clientName
    }).`,
    {
      actionType: "payment",
      relatedOrderId: order.id,
      recordAffected: `Order #${order.id}`,
      previousValue: `Paid: ${formatPeso(prevPaid, true)} | Bal: ${formatPeso(
        remaining,
        true
      )}`,
      updatedValue: `Paid: ${formatPeso(newPaid, true)} | Bal: ${formatPeso(
        newBalance,
        true
      )} (${paymentStatus})`,
    }
  );

  pushNotification(state, {
    title: `${paymentType} Recorded — Order #${order.id}`,
    message: `${order.clientName} paid ${formatPeso(amount, true)} via ${
      input.paymentMethod
    }. Status: ${paymentStatus}${
      newBalance > 0 ? ` (Bal: ${formatPeso(newBalance, true)})` : ""
    }.`,
    category: "Orders & Payments",
    severity: newBalance === 0 ? "success" : "info",
    targetPage: "pos-specs",
    linkedOrderId: order.id,
  });

  return { success: true, entry, paymentStatus };
}

/**
 * Records a verified Finished Goods stock sale (salesCategory = 'finished_goods'):
 * - Validates category selection, stock availability, payment method & duplicate ref
 * - Deducts Finished Goods inventory and recalculates stock condition
 * - Appends verified Sales Logbook row, Inventory Movement, Notification & Audit Log
 */
export function recordFinishedGoodsSale(
  state: SystemState,
  input: {
    inventoryItemId: string;
    clientName?: string;
    qty: number;
    paymentMethod: PaymentMethod;
    referenceNumber?: string;
    paymentDate?: string;
    remarks?: string;
    sizeCode?: string;
    discountPercentage?: number;
    logNo?: string;
    orNumber?: string;
  }
): {
  success: boolean;
  error?: string;
  entry?: SalesLogbookEntry;
  remainingQty?: number;
} {
  const item = (state.inventory || []).find(
    (i) => i.id === input.inventoryItemId && i.category === "Stock Apparel"
  );
  if (!item) {
    return { success: false, error: "Selected Finished Goods product not found." };
  }

  const qty = Math.floor(Number(input.qty) || 0);
  if (qty < 1) {
    return { success: false, error: "Quantity sold must be at least 1 pc." };
  }
  if (qty > item.qty) {
    return {
      success: false,
      error: `Insufficient stock for "${item.itemName}": only ${item.qty} pcs available.`,
    };
  }

  const method = input.paymentMethod || "Cash";
  const normRef =
    method === "Cash" ? "" : normalizePaymentRef(input.referenceNumber);
  if (method === "GCash" && normRef.length < 4) {
    return {
      success: false,
      error: "GCash reference number is required (at least 4 characters).",
    };
  }
  if (normRef && normRef.length < 4) {
    return {
      success: false,
      error: "Payment reference number must be at least 4 characters.",
    };
  }
  if (normRef && hasDuplicatePaymentReference(state, normRef)) {
    return {
      success: false,
      error: `Duplicate payment reference number "${normRef}" has already been recorded.`,
    };
  }

  const cleanSize = (input.sizeCode || "").trim().toUpperCase();
  if (
    cleanSize &&
    item.sizeBreakdown &&
    typeof item.sizeBreakdown[cleanSize] === "number" &&
    qty > item.sizeBreakdown[cleanSize]
  ) {
    return {
      success: false,
      error: `Insufficient stock for "${item.itemName}" size ${cleanSize}: only ${item.sizeBreakdown[cleanSize]} pcs available.`,
    };
  }

  const prevQty = item.qty;
  const newQty = prevQty - qty;
  const threshold = item.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
  const newStatus = computeStockStatus(newQty, threshold);
  const unitPrice = Math.max(0, roundCurrency(item.unitPrice || 0));
  const grossAmount = roundCurrency(qty * unitPrice);
  const discPct = Math.max(
    0,
    Math.min(100, Math.round(Number(input.discountPercentage || 0)))
  );
  const discountAmount = roundCurrency((grossAmount * discPct) / 100);
  const totalAmount = Math.max(0, roundCurrency(grossAmount - discountAmount));
  const buyerName = (input.clientName || "").trim() || "Walk-In Customer";

  item.qty = newQty;
  item.status = newStatus;
  if (
    cleanSize &&
    item.sizeBreakdown &&
    typeof item.sizeBreakdown[cleanSize] === "number"
  ) {
    const nextSizeQty = Math.max(0, item.sizeBreakdown[cleanSize] - qty);
    if (nextSizeQty > 0) {
      item.sizeBreakdown[cleanSize] = nextSizeQty;
    } else {
      delete item.sizeBreakdown[cleanSize];
    }
  }

  const entry = appendLogbookEntry(state, {
    logNo: input.logNo,
    orNumber: input.orNumber,
    orderId: "STOCK",
    productId: item.id,
    clientName: buyerName,
    particulars: `${item.itemName} (${cleanSize || item.sizeInfo || "Assorted"})`,
    qty,
    unitPrice,
    paymentType: "Walk-In Stock Sale",
    paymentMethod: method,
    salesCategory: "finished_goods",
    isVerified: true,
    referenceNumber: normRef || undefined,
    amountPaid: totalAmount,
    balanceRemaining: 0,
    isoDate: input.paymentDate || getTodayIsoDate(),
    remarks:
      (input.remarks || "").trim() ||
      `Finished Goods Sale via ${method} (${qty} pcs${
        cleanSize ? `, Size ${cleanSize}` : ""
      })`,
  });

  recordInventoryMovement(state, {
    inventoryItemId: item.id,
    itemName: item.itemName,
    movementType: "Walk-In Sale",
    qtyChange: -qty,
    previousQty: prevQty,
    newQty,
    referenceCode: entry.logNo,
    reason: `Finished goods sale to ${buyerName} (${method}${
      cleanSize ? `, Size ${cleanSize}` : ""
    })`,
  });

  if (newStatus === "Out of Stock" || newStatus === "Low Stock") {
    pushNotification(state, {
      title:
        newStatus === "Out of Stock"
          ? `Out of Stock — ${item.itemName}`
          : `Low Stock Alert — ${item.itemName}`,
      message: `${item.itemName} now has ${newQty} pcs left after finished goods sale (${entry.logNo}).`,
      category: "Inventory",
      severity: newStatus === "Out of Stock" ? "urgent" : "warning",
      targetPage: "inventory",
    });
  }

  appendAuditLog(
    state,
    "Finished Goods Sales",
    `Recorded Finished Goods sale ${entry.logNo}: ${item.itemName} × ${qty} pcs (${formatPeso(
      totalAmount,
      true
    )} via ${method}).`,
    {
      actionType: "payment",
      recordAffected: item.itemName,
      previousValue: `Stock: ${prevQty} pcs`,
      updatedValue: `Stock: ${newQty} pcs | Sold: ${qty} pcs (${formatPeso(
        totalAmount,
        true
      )})`,
    }
  );

  return { success: true, entry, remainingQty: newQty };
}

/**
 * Keeps Finished Goods "Completed Custom Orders Ready for Pickup" in sync
 * with a custom order's fulfillment stage and records stock movements.
 */
export function syncCustomOrderInventory(
  state: SystemState,
  order: CustomOrder
): void {
  const invId = `INV-C-${order.id}`;
  const existingIdx = state.inventory.findIndex((item) => item.id === invId);

  if (
    order.stage === "Quality Inspection" ||
    order.stage === "Ready for Release"
  ) {
    const itemData: InventoryItem = {
      id: invId,
      itemName: `${order.clientName} Custom Set`,
      category: "Completed Custom",
      productSubcategory: order.sublimationType,
      description: order.designDetails || order.printingOption,
      colorInfo: order.colorway,
      linkedOrderId: order.id,
      qty: order.totalQty,
      unitPrice: order.unitPrice,
      status: "Pending Release",
    };
    if (existingIdx >= 0) {
      state.inventory[existingIdx] = itemData;
    } else {
      state.inventory.push(itemData);
      recordInventoryMovement(state, {
        inventoryItemId: invId,
        relatedOrderId: order.id,
        itemName: itemData.itemName,
        movementType: "Custom Completed",
        qtyChange: order.totalQty,
        previousQty: 0,
        newQty: order.totalQty,
        referenceCode: `#${order.id}`,
        reason: `Completed custom batch staged for ${order.stage}`,
      });
    }
  } else if (existingIdx >= 0) {
    const prev = state.inventory[existingIdx];
    state.inventory.splice(existingIdx, 1);
    if (order.stage === "Released") {
      recordInventoryMovement(state, {
        inventoryItemId: invId,
        relatedOrderId: order.id,
        itemName: prev.itemName,
        movementType: "Order Released",
        qtyChange: -prev.qty,
        previousQty: prev.qty,
        newQty: 0,
        referenceCode: `#${order.id}`,
        reason: `Released completed custom order to ${order.clientName}`,
      });
    }
  }
}
