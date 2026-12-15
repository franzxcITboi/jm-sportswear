// ============================================================================
// JM MAKER SPORTSWEAR — SUPABASE <-> DOMAIN MODEL MAPPERS
// Pure bidirectional transformations between normalized PostgreSQL tables and
// the frontend SystemState models (Orders, Sizes, Checklists, Inventory,
// Payments, Sales Logbook, Notifications, Audit Logs, and Owner Profile).
// ============================================================================

import {
  DEFAULT_LOGO_PATH,
  normalizeCustomSizeCode,
  sortSizeCodes,
  STANDARD_SIZES,
} from "../config/constants";
import { getTodayIsoDate, isoTimestampToLocalDate } from "../utils/formatters";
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
  AuditLogEntry,
  CustomerRecord,
  CustomOrder,
  FulfillmentChecklist,
  FulfillmentEditLog,
  InventoryItem,
  InventoryMovementEntry,
  NotificationCategory,
  OwnerAvatarConfig,
  OwnerNotification,
  OwnerVerificationMethod,
  PaymentProofSubmission,
  PaymentVerificationLink,
  PayrollChangeLogEntry,
  SalesCategory,
  SalesLogbookEntry,
  SizeBreakdown,
  StaffAttendanceRecord,
  StaffMember,
  StaffOvertimeRecord,
  StaffSalaryPayment,
  StaffSalaryRecord,
  StockCondition,
} from "../types/system.types";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value?: string | null): value is string {
  return Boolean(value && UUID_REGEX.test(value));
}

function formatDbTimestamp(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDbLogbookTimestamp(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const datePart = d.toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
  const timePart = d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${datePart} \u2022 ${timePart}`;
}

export function mapSizeRowsToBreakdown(rows: OrderSizeItemRow[]): SizeBreakdown {
  const sizes: SizeBreakdown = { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 };
  for (const row of rows) {
    const code = normalizeCustomSizeCode(row.size_code);
    if (code) {
      sizes[code] = Math.max(0, Math.floor(Number(row.quantity) || 0));
    }
  }
  return sizes;
}

export function mapBreakdownToSizeInserts(
  orderUuid: string,
  ownerId: string,
  sizes: SizeBreakdown
): Array<{
  order_id: string;
  owner_id: string;
  size_code: string;
  quantity: number;
  surcharge_per_piece: number;
}> {
  const keys = sortSizeCodes([
    ...STANDARD_SIZES,
    ...Object.keys(sizes || {}),
  ]);
  return keys
    .map((rawKey) => normalizeCustomSizeCode(rawKey))
    .filter((code) => /^[A-Z0-9][A-Z0-9_-]{0,15}$/.test(code))
    .map((code) => ({
      order_id: orderUuid,
      owner_id: ownerId,
      size_code: code,
      quantity: Math.max(0, Math.floor(Number(sizes?.[code]) || 0)),
      surcharge_per_piece: 0,
    }));
}

export function mapChecklistRowToDomain(
  row?: OrderFulfillmentChecklistRow | null
): FulfillmentChecklist {
  return {
    orderReviewed: Boolean(row?.order_reviewed),
    designPrepared: Boolean(row?.design_prepared),
    itemsProduced: Boolean(row?.items_produced),
    quantitiesVerified: Boolean(row?.quantities_verified),
    qualityChecked: Boolean(row?.quality_checked),
  };
}

export function mapCustomerRowToDomain(row: CustomerRow): CustomerRecord {
  return {
    id: row.customer_code,
    dbId: row.id,
    customerCode: row.customer_code,
    fullName: row.full_name,
    contactNumber: row.contact_number || "",
    email: row.email || "",
    organization: row.organization || "",
    notes: row.notes || "",
    createdAt: formatDbTimestamp(row.created_at),
  };
}

export function mapOrderRowToDomain(
  row: CustomOrderRow,
  sizeRows: OrderSizeItemRow[],
  checklistRow?: OrderFulfillmentChecklistRow | null,
  staffUuidToCode?: Map<string, string>,
  customerUuidToCode?: Map<string, string>
): CustomOrder {
  return {
    id: row.order_code,
    dbId: row.id,
    customerId:
      row.customer_id && customerUuidToCode
        ? customerUuidToCode.get(row.customer_id)
        : undefined,
    clientName: row.client_name,
    teamName: row.team_name || "",
    clientContact: row.client_contact || "",
    sublimationType: row.sublimation_type,
    designDetails: row.design_details || "",
    colorway: row.colorway,
    printingOption: row.printing_option,
    orderNotes: row.order_notes || "",
    unitPrice: Number(row.unit_price),
    sizes: mapSizeRowsToBreakdown(sizeRows),
    totalQty: Number(row.total_qty),
    orderSource: row.order_source === "online" ? "online" : "walk_in",
    orderSubtotal:
      row.order_subtotal !== undefined && Number(row.order_subtotal) > 0
        ? Number(row.order_subtotal)
        : Number(row.total_amount) + (Number(row.discount_amount) || 0),
    discountPercentage: Math.max(0, Number(row.discount_percentage) || 0),
    discountAmount: Number(row.discount_amount) || 0,
    discountAuthorizedBy: row.discount_authorized_by || undefined,
    discountAuthorizedByName: row.discount_authorized_by_name || undefined,
    initialPayment: Math.max(0, Number(row.initial_payment) || 0),
    totalAmount: Number(row.total_amount),
    amountPaid: Number(row.amount_paid),
    remainingBalance:
      typeof row.remaining_balance === "number"
        ? Number(row.remaining_balance)
        : Math.max(0, Number(row.total_amount) - Number(row.amount_paid)),
    paymentStatus:
      row.payment_status ||
      (Number(row.amount_paid) <= 0
        ? "Unpaid"
        : Number(row.total_amount) > 0 && Number(row.amount_paid) >= Number(row.total_amount)
        ? "Fully Paid"
        : "Partially Paid"),
    fabricBaseColor: row.fabric_base_color || undefined,
    fontColor: row.font_color || undefined,
    jerseyNumberColor: row.jersey_number_color || undefined,
    additionalColorDesign: row.additional_color_design || undefined,
    suggestedDesignChanges: row.suggested_design_changes || undefined,
    suggestedDesignChangesNote: row.suggested_design_changes_note || undefined,
    stage: row.stage,
    specsVerified: Boolean(row.specs_verified),
    fulfillmentChecklist: mapChecklistRowToDomain(checklistRow),
    fulfillmentEditHistory: Array.isArray(row.fulfillment_edit_history)
      ? (row.fulfillment_edit_history as unknown as FulfillmentEditLog[])
      : [],
    assignedStaffId:
      row.assigned_staff_id && staffUuidToCode
        ? staffUuidToCode.get(row.assigned_staff_id)
        : undefined,
    fulfilledAt: row.fulfilled_at
      ? formatDbLogbookTimestamp(row.fulfilled_at)
      : undefined,
    createdAt: row.order_date,
    jerseyTemplateImage: row.jersey_template_url || undefined,
    jerseyTemplateName: row.jersey_template_name || undefined,
  };
}

export function mapInventoryRowToDomain(
  row: InventoryItemRow,
  orderUuidToCode: Map<string, string>,
  sizeRows?: InventoryItemSizeRow[]
): InventoryItem {
  const sizeBreakdown: Record<string, number> = {};
  if (Array.isArray(sizeRows)) {
    for (const s of sizeRows) {
      const code = String(s.size_code || "").trim().toUpperCase();
      const q = Math.max(0, Math.floor(Number(s.qty) || 0));
      if (code && q > 0) {
        sizeBreakdown[code] = q;
      }
    }
  }
  return {
    id: row.sku_code,
    dbId: row.id,
    itemName: row.item_name,
    category: row.category,
    productSubcategory: row.product_subcategory || "Stock Jersey",
    description: row.product_description || "",
    sizeInfo: row.size_info || "Assorted",
    colorInfo: row.color_info || "Standard",
    linkedOrderId: row.linked_order_id
      ? orderUuidToCode.get(row.linked_order_id)
      : undefined,
    qty: Number(row.qty),
    unitPrice: Number(row.unit_price),
    imageUrl: row.image_url || undefined,
    lowStockThreshold: Number(row.low_stock_threshold),
    sizeBreakdown: Object.keys(sizeBreakdown).length > 0 ? sizeBreakdown : undefined,
    status: row.status as StockCondition,
  };
}

export function mapInventoryMovementRowToDomain(
  row: InventoryMovementRow,
  invUuidToSku?: Map<string, string>,
  orderUuidToCode?: Map<string, string>
): InventoryMovementEntry {
  return {
    id: row.movement_code,
    dbId: row.id,
    movementCode: row.movement_code,
    inventoryItemId:
      row.inventory_item_id && invUuidToSku
        ? invUuidToSku.get(row.inventory_item_id)
        : undefined,
    relatedOrderId:
      row.related_order_id && orderUuidToCode
        ? orderUuidToCode.get(row.related_order_id)
        : undefined,
    itemName: row.item_name,
    movementType: row.movement_type,
    qtyChange: Number(row.qty_change),
    previousQty: Number(row.previous_qty),
    newQty: Number(row.new_qty),
    referenceCode: row.reference_code || "",
    reason: row.reason || "",
    actorName: row.actor_name || "JM Maker Owner/Manager",
    timestamp: formatDbLogbookTimestamp(row.created_at),
    isoDate: isoTimestampToLocalDate(row.created_at),
  };
}

export function mapPaymentLinkRowToDomain(
  row: PaymentVerificationLinkRow,
  latestSubmissionId?: string
): PaymentVerificationLink {
  return {
    id: row.id,
    token: row.token,
    orderId: row.order_code,
    orderLabel: row.order_label,
    buyerName: row.buyer_name,
    expectedAmount: Number(row.expected_amount),
    createdAt: formatDbTimestamp(row.created_at),
    createdAtIso: row.created_at,
    expiresAt: row.expires_at,
    status: row.status,
    submissionId: latestSubmissionId,
  };
}

export function mapPaymentProofRowToDomain(
  row: PaymentProofSubmissionRow,
  linkIdToToken: Map<string, string>
): PaymentProofSubmission {
  return {
    id: row.id,
    submissionCode: row.submission_code,
    linkToken: linkIdToToken.get(row.verification_link_id),
    orderId: row.order_code,
    orderLabel: row.order_label,
    buyerName: row.buyer_name,
    buyerEmail: row.buyer_email,
    paymentMethod: row.payment_method,
    referenceNumber: row.reference_number,
    amount: Number(row.amount),
    paymentDate: row.payment_date,
    proofImageDataUrl: row.proof_image_url,
    proofFileName: row.proof_file_name,
    proofMimeType: row.proof_mime_type,
    proofFileSizeBytes: Number(row.proof_file_size_bytes),
    buyerNotes: row.buyer_notes,
    status: row.status,
    rejectionReason: row.rejection_reason || undefined,
    submittedAt: formatDbTimestamp(row.submitted_at),
    verifiedAt: row.verified_at ? formatDbTimestamp(row.verified_at) : undefined,
    verifiedBy: row.verified_by_name || undefined,
  };
}

export function mapSalesLogbookRowToDomain(
  row: SalesLogbookRow,
  invUuidToSku: Map<string, string>,
  customerUuidToCode?: Map<string, string>
): SalesLogbookEntry {
  return {
    dbId: row.id,
    logNo: row.log_no,
    dateTime: formatDbLogbookTimestamp(row.recorded_at),
    isoDate: row.transaction_date,
    orNumber: row.or_number,
    orderId: row.order_reference,
    customerId:
      row.customer_id && customerUuidToCode
        ? customerUuidToCode.get(row.customer_id)
        : undefined,
    clientName: row.client_name,
    particulars: row.particulars,
    productId: row.inventory_item_id
      ? invUuidToSku.get(row.inventory_item_id)
      : undefined,
    qty: Number(row.qty),
    unitPrice: Number(row.unit_price),
    paymentType: row.payment_type,
    paymentMethod: row.payment_method,
    salesCategory: (row.sales_category ||
      (row.payment_type === "Walk-In Stock Sale" ||
      row.inventory_item_id ||
      String(row.order_reference || "").toUpperCase() === "STOCK"
        ? "finished_goods"
        : "custom_orders")) as SalesCategory,
    isVerified: row.is_verified !== false,
    verifiedAt: row.verified_at ? formatDbTimestamp(row.verified_at) : undefined,
    referenceNumber: row.reference_number || undefined,
    paymentProofImage: row.payment_proof_image_url || undefined,
    amountPaid: Number(row.amount_paid),
    balanceRemaining: Number(row.balance_remaining),
    remarks: row.remarks,
  };
}

export function mapNotificationRowToDomain(
  row: NotificationRow,
  orderUuidToCode: Map<string, string>
): OwnerNotification {
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    category: row.category as NotificationCategory,
    severity: row.severity,
    timestamp: formatDbTimestamp(row.created_at),
    read: row.is_read,
    targetPage:
      row.target_page === "customers" ? "pos-specs" : row.target_page,
    linkedOrderId: row.linked_order_id
      ? orderUuidToCode.get(row.linked_order_id)
      : undefined,
  };
}

export function mapAuditLogRowToDomain(
  row: AuditLogRow,
  staffUuidToCode?: Map<string, string>,
  orderUuidToCode?: Map<string, string>
): AuditLogEntry {
  return {
    id: row.id,
    timestamp: formatDbTimestamp(row.created_at),
    module: row.module,
    action: row.action,
    recordAffected: row.record_affected || "",
    previousValue: row.previous_value || undefined,
    updatedValue: row.updated_value || undefined,
    actorName: row.actor_name || "JM Maker Owner/Manager",
    actorRole: row.actor_role || "owner_manager",
    actionType: row.action_type || "system",
    staffMemberId:
      row.staff_member_id && staffUuidToCode
        ? staffUuidToCode.get(row.staff_member_id)
        : undefined,
    relatedOrderId:
      row.related_order_id && orderUuidToCode
        ? orderUuidToCode.get(row.related_order_id)
        : undefined,
  };
}

export function mapStaffMemberRowToDomain(row: StaffMemberRow): StaffMember {
  const registeredDate =
    row.registered_date ||
    (row.created_at ? isoTimestampToLocalDate(row.created_at) : getTodayIsoDate());
  return {
    id: row.staff_code,
    dbId: row.id,
    authUserId: row.auth_user_id || undefined,
    staffCode: row.staff_code,
    fullName: row.full_name,
    age:
      typeof row.age === "number" && Number.isFinite(row.age)
        ? Math.floor(row.age)
        : null,
    address: row.address || "",
    registeredDate,
    email: row.email || undefined,
    contactNumber: row.contact_number || "",
    positionTitle: row.position_title,
    roleLevel: row.role_level,
    availabilityStatus: row.availability_status,
    accountStatus: row.account_status,
    shiftSchedule: row.shift_schedule,
    salaryRate: Number(row.salary_rate) || 0,
    salaryPeriod:
      row.salary_period === "Weekly" || row.salary_period === "Monthly"
        ? row.salary_period
        : "Daily",
    payBasis:
      row.pay_basis === "Fixed Weekly" || row.pay_basis === "Hourly Rate"
        ? row.pay_basis
        : row.salary_period === "Weekly"
          ? "Fixed Weekly"
          : "Daily Rate",
    permissions: {
      canManagePOS: Boolean(row.perm_pos),
      canManageOrders: Boolean(row.perm_orders),
      canManageInventory: Boolean(row.perm_inventory),
      canVerifyPayments: Boolean(row.perm_payments),
      canApplyDiscounts: Boolean(row.perm_discounts ?? true),
      canViewReports: Boolean(row.perm_reports),
    },
    lastLoginAt: row.last_login_at
      ? formatDbTimestamp(row.last_login_at)
      : undefined,
    createdAt: formatDbTimestamp(row.created_at),
  };
}

export function mapStaffOvertimeRowToDomain(
  row: StaffOvertimeRecordRow,
  staffUuidToCode: Map<string, string>,
  salaryUuidToCode?: Map<string, string>
): StaffOvertimeRecord {
  const staffCode = staffUuidToCode.get(row.staff_member_id) || row.staff_member_id;
  return {
    id: row.overtime_code,
    dbId: row.id,
    staffMemberId: staffCode,
    attendanceId: row.attendance_id || undefined,
    salaryRecordId:
      row.salary_record_id && salaryUuidToCode
        ? salaryUuidToCode.get(row.salary_record_id) || undefined
        : undefined,
    overtimeDate: row.overtime_date,
    overtimeHours: Number(row.overtime_hours) || 0,
    hourlyRate: Number(row.hourly_rate) || 100,
    overtimePay: Number(row.overtime_pay) || 0,
    approvalStatus: row.approval_status,
    approvedAt: row.approved_at ? formatDbLogbookTimestamp(row.approved_at) : undefined,
    reason: row.reason || "",
    editHistory: Array.isArray(row.edit_history)
      ? (row.edit_history as unknown as PayrollChangeLogEntry[])
      : [],
    updatedAt: formatDbLogbookTimestamp(row.updated_at || row.created_at),
  };
}

export function mapStaffAttendanceRowToDomain(
  row: StaffAttendanceRow,
  staffUuidToCode: Map<string, string>
): StaffAttendanceRecord {
  const staffCode = staffUuidToCode.get(row.staff_member_id) || row.staff_member_id;
  return {
    id: `${staffCode}_${row.attendance_date}`,
    dbId: row.id,
    staffMemberId: staffCode,
    attendanceDate: row.attendance_date,
    status: row.status,
    timeIn: row.time_in || "",
    timeOut: row.time_out || "",
    remarks: row.remarks || "",
    updatedAt: formatDbTimestamp(row.updated_at || row.created_at),
  };
}

export function mapStaffSalaryRecordRowToDomain(
  row: StaffSalaryRecordRow,
  staffUuidToCode: Map<string, string>
): StaffSalaryRecord {
  const staffCode = staffUuidToCode.get(row.staff_member_id) || row.staff_member_id;
  const totalEarned = Number(row.total_earned) || 0;
  const overtimeHours = Number(row.overtime_hours) || 0;
  const overtimePay =
    row.overtime_pay !== undefined ? Number(row.overtime_pay) || 0 : overtimeHours * 100;
  const adjustments = Number(row.adjustments) || 0;
  const regularSalary =
    row.regular_salary !== undefined
      ? Number(row.regular_salary) || 0
      : Math.max(0, totalEarned - overtimePay - adjustments);

  return {
    id: row.record_code,
    dbId: row.id,
    staffMemberId: staffCode,
    salaryRate: Number(row.salary_rate) || 0,
    salaryPeriod: row.salary_period,
    payBasis:
      row.pay_basis === "Fixed Weekly" || row.pay_basis === "Hourly Rate"
        ? row.pay_basis
        : "Daily Rate",
    periodStart: row.period_start || undefined,
    periodEnd: row.period_end || undefined,
    attributionMonth:
      row.attribution_month ||
      (row.period_end ? row.period_end.slice(0, 7) : undefined),
    periodLabel: row.period_label,
    unitsWorked: Number(row.units_worked) || 1,
    presentDays: Number(row.present_days) || 0,
    absentDays: Number(row.absent_days) || 0,
    regularSalary,
    overtimeHours,
    overtimePay,
    adjustments,
    allowPaidAbsence: Boolean(row.allow_paid_absence),
    isFinalized: Boolean(row.is_finalized || row.status === "Paid"),
    editHistory: Array.isArray(row.edit_history)
      ? (row.edit_history as unknown as PayrollChangeLogEntry[])
      : [],
    totalEarned,
    amountPaid: Number(row.amount_paid) || 0,
    dailyPaid: Number(row.daily_paid) || 0,
    overtimePaid: Number(row.overtime_paid) || 0,
    remainingBalance: Number(row.remaining_balance) || 0,
    status: row.status,
    lastPaymentDate: row.last_payment_date || undefined,
    notes: row.notes || "",
    updatedAt: formatDbLogbookTimestamp(row.updated_at || row.created_at),
  };
}

export function mapStaffSalaryPaymentRowToDomain(
  row: StaffSalaryPaymentRow,
  staffUuidToCode: Map<string, string>,
  salaryUuidToCode: Map<string, string>
): StaffSalaryPayment {
  const staffCode = staffUuidToCode.get(row.staff_member_id) || row.staff_member_id;
  const recCode = salaryUuidToCode.get(row.salary_record_id) || row.salary_record_id;
  return {
    id: row.payment_code,
    dbId: row.id,
    salaryRecordId: recCode,
    staffMemberId: staffCode,
    salaryPeriod: row.salary_period,
    periodLabel: row.period_label,
    amountPaid: Number(row.amount_paid) || 0,
    remainingAfter: Number(row.remaining_after) || 0,
    paymentDate: row.payment_date,
    paymentMethod: row.payment_method,
    notes: row.notes || "",
    referenceNote: row.reference_note || row.notes || "",
    paymentCategory: row.payment_category || "Salary",
    attendanceRecordId: row.attendance_record_id || undefined,
    overtimeRecordId: row.overtime_record_id || undefined,
    idempotencyKey: row.idempotency_key || undefined,
    recordedAt: formatDbLogbookTimestamp(row.recorded_at || row.created_at),
  };
}

export function mapOwnerProfileToAvatarConfig(
  row: OwnerProfileRow
): OwnerAvatarConfig {
  return {
    mode: row.avatar_mode,
    uploadedDataUrl: row.avatar_url || DEFAULT_LOGO_PATH,
    bgColor: row.avatar_bg_color,
    skinColor: row.avatar_skin_color,
    hairStyle: row.avatar_hair_style,
    hairColor: row.avatar_hair_color,
    jerseyColor: row.avatar_jersey_color,
    accessory: row.avatar_accessory,
  };
}

export function mapVerificationMethodRowToDomain(
  row: OwnerVerificationMethodRow
): OwnerVerificationMethod {
  return {
    id: row.id,
    methodType: row.method_type,
    contactValue: row.contact_value,
    normalizedValue: row.normalized_value,
    label:
      row.label ||
      (row.method_type === "email" ? "Email Verification" : "Phone Verification"),
    isVerified: Boolean(row.is_verified),
    isPrimary: Boolean(row.is_primary),
    verifiedAt: row.verified_at ? formatDbTimestamp(row.verified_at) : undefined,
    createdAt: formatDbTimestamp(row.created_at),
  };
}
