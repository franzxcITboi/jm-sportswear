// ============================================================================
// JM MAKER SPORTSWEAR — CORE DOMAIN & SYSTEM STATE TYPES
// Shared TypeScript interfaces for orders, inventory, sales, payments,
// notifications, audit activity, avatar config, and overall SystemState.
// ============================================================================

export type PageId =
  | "overview"
  | "pos-specs"
  | "workflow"
  | "inventory"
  | "customer-portal"
  | "payment-proofs"
  | "sales-logbook"
  | "analytics"
  | "staff-monitoring"
  | "notifications";

export type OrderPaymentStatus = "Unpaid" | "Partially Paid" | "Fully Paid";
export type SalesCategory = "custom_orders" | "finished_goods";

export interface OwnerVerificationMethod {
  id: string;
  methodType: "email" | "phone";
  contactValue: string;
  normalizedValue: string;
  label: string;
  isVerified: boolean;
  isPrimary: boolean;
  verifiedAt?: string;
  createdAt?: string;
}

export interface FulfillmentEditLog {
  id: string;
  timestamp: string;
  field: string;
  previousValue: string;
  updatedValue: string;
  note?: string;
  editedBy: string;
}

export type StaffAttendanceStatus =
  | "Present"
  | "Late"
  | "Half Day"
  | "Absent"
  | "On Leave";

export type StaffSalaryPeriod = "Daily" | "Weekly" | "Monthly";
export type StaffPayBasis = "Daily Rate" | "Fixed Weekly" | "Hourly Rate";
export type StaffSalaryStatus = "Paid" | "Partially Paid" | "Unpaid";
export type StaffOvertimeStatus = "Pending" | "Approved" | "Rejected";

export interface PayrollChangeLogEntry {
  timestamp: string;
  field: string;
  previousValue: string;
  updatedValue: string;
  note?: string;
  editedBy: string;
}

export interface StaffAttendanceRecord {
  id: string;
  dbId?: string;
  staffMemberId: string;
  attendanceDate: string; // YYYY-MM-DD
  status: StaffAttendanceStatus;
  timeIn: string;
  timeOut: string;
  remarks: string;
  updatedAt: string;
}

export interface StaffOvertimeRecord {
  id: string; // e.g., OT-2026-0001
  dbId?: string;
  staffMemberId: string;
  attendanceId?: string;
  salaryRecordId?: string;
  overtimeDate: string; // YYYY-MM-DD
  overtimeHours: number;
  hourlyRate: number; // Fixed ₱100/hour
  overtimePay: number; // overtimeHours * 100
  approvalStatus: StaffOvertimeStatus;
  approvedAt?: string;
  reason: string;
  editHistory?: PayrollChangeLogEntry[];
  updatedAt: string;
}

export interface StaffSalaryRecord {
  id: string;
  dbId?: string;
  staffMemberId: string;
  salaryRate: number;
  salaryPeriod: StaffSalaryPeriod;
  payBasis?: StaffPayBasis;
  periodStart?: string; // YYYY-MM-DD (Monday)
  periodEnd?: string; // YYYY-MM-DD (Sunday)
  attributionMonth?: string; // YYYY-MM (End-date attribution rule)
  periodLabel: string;
  unitsWorked: number;
  presentDays?: number;
  absentDays?: number;
  regularSalary?: number;
  overtimeHours?: number;
  overtimePay?: number;
  adjustments?: number;
  allowPaidAbsence?: boolean;
  isFinalized?: boolean;
  editHistory?: PayrollChangeLogEntry[];
  totalEarned: number;
  amountPaid: number;
  dailyPaid?: number;
  overtimePaid?: number;
  remainingBalance: number;
  status: StaffSalaryStatus;
  lastPaymentDate?: string;
  notes?: string;
  updatedAt: string;
}

export interface StaffSalaryPayment {
  id: string;
  dbId?: string;
  salaryRecordId: string;
  staffMemberId: string;
  salaryPeriod: StaffSalaryPeriod;
  periodLabel: string;
  amountPaid: number;
  remainingAfter: number;
  paymentDate: string; // YYYY-MM-DD
  paymentMethod: PaymentMethod;
  notes?: string;
  referenceNote?: string;
  /** Auditable payment category: Daily Rate or Overtime. */
  paymentCategory?: "Daily Rate" | "Overtime" | "Salary";
  attendanceRecordId?: string;
  overtimeRecordId?: string;
  idempotencyKey?: string;
  recordedAt: string;
}

export interface CustomerRecord {
  id: string;
  /** Authoritative PostgreSQL UUID when synced with Supabase */
  dbId?: string;
  customerCode: string;
  fullName: string;
  age?: number | null;
  address?: string;
  contactNumber: string;
  email?: string;
  organization?: string;
  notes?: string;
  createdAt: string;
}

export type InventoryMovementType =
  | "Initial Stock"
  | "Restock"
  | "Manual Adjustment"
  | "Walk-In Sale"
  | "Custom Completed"
  | "Order Released";

export interface InventoryMovementEntry {
  id: string;
  dbId?: string;
  movementCode: string;
  inventoryItemId?: string;
  relatedOrderId?: string;
  itemName: string;
  movementType: InventoryMovementType;
  qtyChange: number;
  previousQty: number;
  newQty: number;
  referenceCode?: string;
  reason?: string;
  actorName: string;
  timestamp: string;
  isoDate: string;
}

export type WorkflowStage =
  | "Order Received"
  | "Production"
  | "Quality Inspection"
  | "Ready for Release"
  | "Released"
  | "Cancelled";

export interface SizeBreakdown {
  XS: number;
  S: number;
  M: number;
  L: number;
  XL: number;
  XXL: number;
  [customSize: string]: number;
}

export interface FulfillmentChecklist {
  orderReviewed: boolean;
  designPrepared: boolean;
  itemsProduced: boolean;
  quantitiesVerified: boolean;
  qualityChecked: boolean;
}

export interface CustomOrder {
  id: string;
  /** Authoritative PostgreSQL UUID when synced with Supabase */
  dbId?: string;
  /** Optional reference to CustomerRecord.id (customerCode) */
  customerId?: string;
  /** Customer's full name (linked with CustomerRecord.fullName) */
  clientName: string;
  /** Optional team / organization / group name */
  teamName?: string;
  /** Customer phone / Messenger contact (Interview Q4) */
  clientContact?: string;
  sublimationType: string;
  /** Structured design details / layout specifications */
  designDetails?: string;
  colorway: string;
  printingOption: string;
  /** Customer notes / requested order changes */
  orderNotes?: string;
  unitPrice: number;
  sizes: SizeBreakdown;
  totalQty: number;
  /** Online customer request vs walk-in / POS custom order */
  orderSource?: "online" | "walk_in";
  /** Pre-discount gross order subtotal in PHP */
  orderSubtotal?: number;
  /** Authorized discount percentage (0-100) applied to orderSubtotal */
  discountPercentage?: number;
  /** Discount applied in PHP before final totalAmount (Objective 1) */
  discountAmount?: number;
  /** Actor UUID and display name who authorized the discount */
  discountAuthorizedBy?: string;
  discountAuthorizedByName?: string;
  /** Recorded confirmed initial payment / downpayment in PHP */
  initialPayment?: number;
  totalAmount: number;
  amountPaid: number;
  /** Centralized computed balance & payment status (mirrors Supabase custom_orders) */
  remainingBalance?: number;
  paymentStatus?: OrderPaymentStatus;
  /** Structured 4-part Color Palette / Colorway & Suggested Design Changes */
  fabricBaseColor?: string;
  fontColor?: string;
  jerseyNumberColor?: string;
  additionalColorDesign?: string;
  suggestedDesignChanges?: string;
  suggestedDesignChangesNote?: string;
  stage: WorkflowStage;
  specsVerified: boolean;
  fulfillmentChecklist?: FulfillmentChecklist;
  /** Modification history for editable fulfillment corrections */
  fulfillmentEditHistory?: FulfillmentEditLog[];
  /** Optional assigned staff code/ID responsible for this order */
  assignedStaffId?: string;
  fulfilledAt?: string;
  createdAt: string;
  jerseyTemplateImage?: string;
  jerseyTemplateName?: string;
}

export type StockCondition =
  | "In Stock"
  | "Low Stock"
  | "Out of Stock"
  | "Pending Release"
  | "Released";

export interface InventoryItem {
  id: string;
  /** Authoritative PostgreSQL UUID when synced with Supabase */
  dbId?: string;
  itemName: string;
  category: "Stock Apparel" | "Completed Custom";
  /** Finished-goods sub-category (e.g., Basketball Jersey, Team Polo, Shorts) */
  productSubcategory?: string;
  /** Product details/description (finished goods only) */
  description?: string;
  /** Available size information (e.g., S–XL, L, Free Size) */
  sizeInfo?: string;
  /** Product color / colorway information */
  colorInfo?: string;
  linkedOrderId?: string;
  qty: number;
  unitPrice: number;
  imageUrl?: string;
  lowStockThreshold?: number;
  /** Per-size stock breakdown (e.g., { XS: 0, S: 10, M: 15, L: 20, XL: 5 }) from inventory_item_sizes */
  sizeBreakdown?: Record<string, number>;
  status: StockCondition | "Available";
}

export type LogbookPaymentType =
  | "Downpayment"
  | "Partial Payment"
  | "Balance Settlement"
  | "Full Payment"
  | "Walk-In Stock Sale";

export type PaymentMethod = "Cash" | "GCash" | "Bank Transfer" | "Maya";

export type PaymentProofStatus =
  | "Pending Verification"
  | "Approved"
  | "Rejected";

export type PaymentLinkStatus =
  | "Active"
  | "Submitted"
  | "Verified"
  | "Revoked"
  | "Expired";

export interface PaymentVerificationLink {
  id: string;
  /** Cryptographically random opaque token — no customer PII is exposed in URLs */
  token: string;
  orderId: string;
  orderLabel: string;
  buyerName: string;
  expectedAmount: number;
  createdAt: string;
  createdAtIso?: string; // Raw ISO timestamp preserved for database upsert constraint integrity
  expiresAt: string; // ISO timestamp
  status: PaymentLinkStatus;
  submissionId?: string;
}

export interface PaymentProofSubmission {
  id: string;
  submissionCode: string;
  linkToken?: string;
  orderId: string;
  orderLabel: string;
  buyerName: string;
  buyerEmail: string;
  paymentMethod: PaymentMethod;
  referenceNumber: string;
  amount: number;
  paymentDate: string; // YYYY-MM-DD
  proofImageDataUrl: string;
  proofFileName: string;
  proofMimeType: string;
  proofFileSizeBytes: number;
  buyerNotes: string;
  status: PaymentProofStatus;
  rejectionReason?: string;
  submittedAt: string;
  verifiedAt?: string;
  verifiedBy?: string;
}

export interface SalesLogbookEntry {
  /** Authoritative PostgreSQL UUID when synced with Supabase */
  dbId?: string;
  logNo: string;
  dateTime: string;
  isoDate: string; // YYYY-MM-DD for accurate filtering
  orNumber: string;
  orderId: string;
  customerId?: string;
  clientName: string;
  particulars: string;
  productId?: string;
  qty: number;
  unitPrice?: number;
  paymentType: LogbookPaymentType;
  paymentMethod?: PaymentMethod;
  /** Explicit sales unit category: custom_orders vs finished_goods */
  salesCategory?: SalesCategory;
  /** Confirmed verified payment flag (unverified/rejected proofs never enter confirmed sales) */
  isVerified?: boolean;
  verifiedAt?: string;
  referenceNumber?: string;
  paymentProofImage?: string;
  amountPaid: number;
  balanceRemaining: number;
  remarks: string;
}

export type NotificationCategory =
  | "Orders & Payments"
  | "Fulfillment"
  | "Inventory"
  | "Store";

export interface OwnerNotification {
  id: string;
  title: string;
  message: string;
  category: NotificationCategory | string;
  severity: "urgent" | "warning" | "info" | "success";
  timestamp: string;
  read: boolean;
  targetPage: PageId;
  linkedOrderId?: string;
}

export type AuditActionType =
  | "login"
  | "logout"
  | "order_update"
  | "inventory_update"
  | "price_change"
  | "payment"
  | "backup"
  | "staff_admin"
  | "security"
  | "system";

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  action: string;
  module: string;
  /** Record affected (e.g., "Order #1001", "Product: Blank Jersey") */
  recordAffected?: string;
  /** Value prior to the modification */
  previousValue?: string;
  /** Value after the modification */
  updatedValue?: string;
  /** Operational actor who performed this change (Objective 4 & Interview Q18) */
  actorName?: string;
  actorRole?: string;
  actionType?: AuditActionType;
  staffMemberId?: string;
  relatedOrderId?: string;
}

export type StaffRoleLevel = "owner_manager" | "supervisor" | "staff";
export type StaffAvailabilityStatus = "On Duty" | "Off Duty" | "On Leave";
export type StaffAccountStatus = "Active" | "Inactive";

export interface StaffPermissions {
  canManagePOS: boolean;
  canManageOrders: boolean;
  canManageInventory: boolean;
  canVerifyPayments: boolean;
  canApplyDiscounts?: boolean;
  canViewReports: boolean;
}

export interface StaffMember {
  id: string;
  /** Authoritative PostgreSQL UUID when synced with Supabase */
  dbId?: string;
  /** Provisioned Supabase Auth user UUID for Staff Portal login */
  authUserId?: string;
  staffCode: string;
  fullName: string;
  age?: number | null;
  address?: string;
  registeredDate?: string; // YYYY-MM-DD
  email?: string;
  /** Optional local sign-in password when testing staff RBAC login offline */
  loginPassword?: string;
  contactNumber: string;
  positionTitle: string;
  roleLevel: StaffRoleLevel;
  availabilityStatus: StaffAvailabilityStatus;
  accountStatus: StaffAccountStatus;
  shiftSchedule: string;
  salaryRate?: number;
  salaryPeriod?: StaffSalaryPeriod;
  payBasis?: StaffPayBasis;
  permissions: StaffPermissions;
  lastLoginAt?: string;
  createdAt: string;
}

export interface HistoricalMonthlySales {
  monthKey: string;
  monthShort: string;
  year: number;
  revenue: number;
  unitsSold: number;
  transactions: number;
}

export type CharacterHairStyle =
  | "fade"
  | "part"
  | "spiky"
  | "curly"
  | "long"
  | "bun"
  | "cap"
  | "headband";

export type CharacterAccessory =
  | "none"
  | "grin"
  | "glasses"
  | "shades"
  | "mic";

export interface OwnerAvatarConfig {
  mode: "upload" | "custom";
  uploadedDataUrl?: string;
  bgColor: string;
  skinColor?: string;
  hairStyle?: CharacterHairStyle;
  hairColor?: string;
  jerseyColor?: string;
  accessory?: CharacterAccessory;
}

export interface SalesRevenueBreakdown {
  totalRevenue: number;
  totalUnitsSold: number;
  totalTransactions: number;
  customOrdersRevenue: number;
  customOrdersTxns: number;
  customOrdersUnits: number;
  stockSalesRevenue: number;
  stockSalesTxns: number;
  stockSalesUnits: number;
  cashTotal: number;
  gcashTotal: number;
  mayaTotal: number;
  bankTotal: number;
}

export interface SystemState {
  customers: CustomerRecord[];
  orders: CustomOrder[];
  selectedOrderId: string;
  inventory: InventoryItem[];
  inventoryMovements: InventoryMovementEntry[];
  salesLogbook: SalesLogbookEntry[];
  /** Simple owner-configurable customer payment link URL (NO payment account module) */
  storePaymentLink: string;
  storePaymentLinkLabel: string;
  paymentVerificationLinks: PaymentVerificationLink[];
  paymentProofSubmissions: PaymentProofSubmission[];
  staffMembers: StaffMember[];
  staffAttendance: StaffAttendanceRecord[];
  staffOvertimeRecords: StaffOvertimeRecord[];
  staffSalaryRecords: StaffSalaryRecord[];
  staffSalaryPayments: StaffSalaryPayment[];
  historicalMonthlySales: HistoricalMonthlySales[];
  notifications: OwnerNotification[];
  baseMonthlyRevenue: number;
  lastBackupTime: string;
  auditLogs: AuditLogEntry[];
}
