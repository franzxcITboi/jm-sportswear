// ============================================================================
// JM MAKER SPORTSWEAR — SUPABASE POSTGRESQL DATABASE TYPES
// Strictly mirrors supabase/migrations/202611260001-0003 for full type safety
// with @supabase/supabase-js (PostgREST v12 GenericSchema compatible).
// ============================================================================

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type OwnerProfileRow = {
  id: string;
  owner_name: string;
  email: string;
  role: "owner_manager";
  theme_preference: "light" | "dark";
  avatar_mode: "upload" | "custom";
  avatar_url: string | null;
  avatar_bg_color: string;
  avatar_skin_color: string;
  avatar_hair_style:
    | "fade"
    | "part"
    | "spiky"
    | "curly"
    | "long"
    | "bun"
    | "cap"
    | "headband";
  avatar_hair_color: string;
  avatar_jersey_color: string;
  avatar_accessory: "none" | "grin" | "glasses" | "shades" | "mic";
  store_payment_link: string | null;
  store_payment_link_label: string;
  mobile_number?: string | null;
  preferred_2fa_method?: "gmail" | "mobile";
  two_factor_enabled?: boolean;
  last_backup_at: string | null;
  created_at: string;
  updated_at: string;
};

export type CustomerRow = {
  id: string;
  owner_id: string;
  auth_user_id?: string | null;
  customer_code: string;
  full_name: string;
  age?: number | null;
  contact_number: string;
  email: string;
  organization: string;
  address?: string;
  avatar_url?: string | null;
  account_type?: "walk_in" | "registered";
  is_verified?: boolean;
  verified_at?: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
};

export type CustomerOrderRequestRow = {
  id: string;
  owner_id: string;
  customer_id: string;
  customer_auth_user_id: string;
  reference_code: string;
  customer_name: string;
  company_name: string;
  contact_info: string;
  product_description: string;
  product_sku?: string;
  unit_price?: number;
  order_subtotal?: number;
  discount_percentage?: number;
  discount_amount?: number;
  discount_authorized_by?: string | null;
  discount_authorized_by_name?: string;
  initial_payment?: number;
  amount_paid?: number;
  total_amount_due?: number;
  remaining_balance?: number;
  payment_status?: "Unpaid" | "Partially Paid" | "Fully Paid";
  requested_specs: string;
  color_options: string[];
  design_spec_options: string[];
  fabric_base_color?: string;
  font_color?: string;
  jersey_number_color?: string;
  additional_color_design?: string;
  suggested_design_changes?: string;
  suggested_design_changes_note?: string;
  dimensions_or_sizes: string;
  size_breakdown: Json;
  quantity: number;
  unit_of_measurement: "pcs" | "sets" | "dozens" | "packs" | "boxes";
  target_delivery_date: string | null;
  additional_instructions: string;
  attachment_url: string | null;
  attachment_name: string | null;
  attachment_mime_type: string | null;
  attachment_size_bytes: number | null;
  status:
    | "Submitted"
    | "Under Review"
    | "Quotation in Progress"
    | "Quotation Sent"
    | "Approved"
    | "In Production"
    | "Ready for Delivery"
    | "Dispatched"
    | "Delivered"
    | "Completed"
    | "Cancelled";
  quoted_amount: number | null;
  owner_response_notes: string;
  linked_order_id: string | null;
  delivery_reference: string | null;
  dispatch_date: string | null;
  expected_delivery_date: string | null;
  actual_delivery_date: string | null;
  status_history: Json;
  created_at: string;
  updated_at: string;
};

export type CustomerActivityRow = {
  id: string;
  customer_auth_user_id: string;
  customer_id: string;
  category: "Account" | "Order" | "Document" | "Catalog";
  action: string;
  detail: string;
  created_at: string;
};

export type CustomerNotificationRow = {
  id: string;
  customer_auth_user_id: string;
  customer_id: string;
  request_id: string | null;
  title: string;
  message: string;
  severity: "info" | "success" | "warning" | "urgent";
  is_read: boolean;
  created_at: string;
};

export type CustomOrderRow = {
  id: string;
  owner_id: string;
  customer_id: string | null;
  order_code: string;
  client_name: string;
  team_name?: string;
  client_contact: string;
  sublimation_type: string;
  design_details: string;
  colorway: string;
  printing_option: string;
  order_notes: string;
  unit_price: number;
  total_qty: number;
  order_source?: "online" | "walk_in";
  order_subtotal?: number;
  discount_percentage?: number;
  discount_amount: number;
  discount_authorized_by?: string | null;
  discount_authorized_by_name?: string;
  initial_payment?: number;
  total_amount: number;
  amount_paid: number;
  remaining_balance?: number;
  payment_status?: "Unpaid" | "Partially Paid" | "Fully Paid";
  fabric_base_color?: string;
  font_color?: string;
  jersey_number_color?: string;
  additional_color_design?: string;
  suggested_design_changes?: string;
  suggested_design_changes_note?: string;
  stage:
    | "Order Received"
    | "Production"
    | "Quality Inspection"
    | "Ready for Release"
    | "Released"
    | "Cancelled";
  specs_verified: boolean;
  fulfillment_edit_history?: Json;
  assigned_staff_id: string | null;
  jersey_template_url: string | null;
  jersey_template_name: string | null;
  order_date: string;
  fulfilled_at: string | null;
  created_at: string;
  updated_at: string;
};

export type OrderSizeItemRow = {
  id: string;
  order_id: string;
  owner_id: string;
  size_code: string;
  quantity: number;
  surcharge_per_piece: number;
  created_at: string;
  updated_at: string;
};

export type OrderFulfillmentChecklistRow = {
  order_id: string;
  owner_id: string;
  order_reviewed: boolean;
  design_prepared: boolean;
  items_produced: boolean;
  quantities_verified: boolean;
  quality_checked: boolean;
  updated_at: string;
};

export type InventoryItemRow = {
  id: string;
  owner_id: string;
  sku_code: string;
  item_name: string;
  category: "Stock Apparel" | "Completed Custom";
  product_description: string;
  product_subcategory: string;
  size_info: string;
  size_options?: string[];
  color_info: string;
  linked_order_id: string | null;
  qty: number;
  unit_price: number;
  low_stock_threshold: number;
  status:
    | "In Stock"
    | "Low Stock"
    | "Out of Stock"
    | "Pending Release"
    | "Released";
  image_url: string | null;
  created_at: string;
  updated_at: string;
};

export type InventoryItemSizeRow = {
  id: string;
  owner_id: string;
  inventory_item_id: string;
  size_code: string;
  qty: number;
  created_at: string;
  updated_at: string;
};

export type AppSecuritySettingsRow = {
  owner_id: string;
  max_concurrent_sessions: number;
  session_inactivity_minutes: number;
  authorized_discount_percentages?: number[];
  updated_at: string;
};

export type ActiveUserSessionRow = {
  id: string;
  workspace_owner_id: string;
  auth_user_id: string;
  user_email: string;
  user_display_name: string;
  session_key: string;
  device_label: string;
  created_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
};

export type InventoryMovementRow = {
  id: string;
  owner_id: string;
  inventory_item_id: string | null;
  related_order_id: string | null;
  movement_code: string;
  item_name: string;
  movement_type:
    | "Initial Stock"
    | "Restock"
    | "Manual Adjustment"
    | "Walk-In Sale"
    | "Custom Completed"
    | "Order Released";
  qty_change: number;
  previous_qty: number;
  new_qty: number;
  reference_code: string;
  reason: string;
  actor_name: string;
  idempotency_key?: string | null;
  created_at: string;
};

export type PaymentVerificationLinkRow = {
  id: string;
  owner_id: string;
  order_id: string | null;
  token: string;
  order_code: string;
  order_label: string;
  buyer_name: string;
  expected_amount: number;
  status: "Active" | "Submitted" | "Verified" | "Revoked" | "Expired";
  expires_at: string;
  created_at: string;
  updated_at: string;
};

export type PaymentProofSubmissionRow = {
  id: string;
  owner_id: string;
  verification_link_id: string;
  order_id: string | null;
  submission_code: string;
  order_code: string;
  order_label: string;
  buyer_name: string;
  buyer_email: string;
  payment_method: "Cash" | "GCash" | "Bank Transfer" | "Maya";
  reference_number: string;
  amount: number;
  payment_date: string;
  proof_image_url: string;
  proof_file_name: string;
  proof_mime_type: "image/jpeg" | "image/png" | "image/webp";
  proof_file_size_bytes: number;
  buyer_notes: string;
  status: "Pending Verification" | "Approved" | "Rejected";
  rejection_reason: string | null;
  verified_by_id: string | null;
  verified_by_name: string | null;
  submitted_at: string;
  verified_at: string | null;
  updated_at: string;
};

export type SalesLogbookRow = {
  id: string;
  owner_id: string;
  order_id: string | null;
  customer_id: string | null;
  inventory_item_id: string | null;
  payment_proof_id: string | null;
  log_no: string;
  or_number: string;
  order_reference: string;
  transaction_date: string;
  recorded_at: string;
  client_name: string;
  particulars: string;
  qty: number;
  unit_price: number;
  payment_type:
    | "Downpayment"
    | "Partial Payment"
    | "Balance Settlement"
    | "Full Payment"
    | "Walk-In Stock Sale";
  payment_method: "Cash" | "GCash" | "Bank Transfer" | "Maya";
  sales_category?: "custom_orders" | "finished_goods";
  is_verified?: boolean;
  verified_at?: string | null;
  reference_number: string | null;
  payment_proof_image_url: string | null;
  amount_paid: number;
  balance_remaining: number;
  remarks: string;
  created_at: string;
};

export type OwnerVerificationMethodRow = {
  id: string;
  owner_id: string;
  method_type: "email" | "phone";
  contact_value: string;
  normalized_value: string;
  label: string;
  is_verified: boolean;
  is_primary: boolean;
  verified_at: string | null;
  verification_code_hash: string | null;
  verification_expires_at: string | null;
  verification_attempts: number;
  last_sent_at: string | null;
  send_window_started_at: string | null;
  send_window_count: number;
  created_at: string;
  updated_at: string;
};

export type NotificationRow = {
  id: string;
  owner_id: string;
  linked_order_id: string | null;
  linked_inventory_item_id: string | null;
  linked_payment_proof_id: string | null;
  title: string;
  message: string;
  category: "Orders & Payments" | "Fulfillment" | "Inventory" | "Store";
  severity: "urgent" | "warning" | "info" | "success";
  is_read: boolean;
  target_page:
    | "overview"
    | "customers"
    | "customer-portal"
    | "pos-specs"
    | "workflow"
    | "inventory"
    | "payment-proofs"
    | "sales-logbook"
    | "analytics"
    | "staff-monitoring"
    | "notifications";
  created_at: string;
};

export type AuditLogRow = {
  id: string;
  owner_id: string;
  related_order_id: string | null;
  staff_member_id: string | null;
  actor_name: string;
  actor_role: string;
  action_type:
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
  module: string;
  record_affected: string;
  previous_value: string | null;
  updated_value: string | null;
  action: string;
  created_at: string;
};

export type StaffMemberRow = {
  id: string;
  owner_id: string;
  auth_user_id: string | null;
  staff_code: string;
  full_name: string;
  age?: number | null;
  address?: string;
  registered_date?: string;
  email: string | null;
  contact_number: string;
  position_title: string;
  role_level: "owner_manager" | "supervisor" | "staff";
  availability_status: "On Duty" | "Off Duty" | "On Leave";
  account_status: "Active" | "Inactive";
  shift_schedule: string;
  salary_rate?: number;
  salary_period?: "Daily" | "Weekly" | "Monthly";
  pay_basis?: "Daily Rate" | "Fixed Weekly" | "Hourly Rate";
  perm_pos: boolean;
  perm_orders: boolean;
  perm_inventory: boolean;
  perm_payments: boolean;
  perm_discounts?: boolean;
  perm_reports: boolean;
  is_verified?: boolean;
  verified_at?: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
};

export type StaffAttendanceRow = {
  id: string;
  owner_id: string;
  staff_member_id: string;
  attendance_date: string;
  status: "Present" | "Late" | "Half Day" | "Absent" | "On Leave";
  time_in: string;
  time_out: string;
  remarks: string;
  created_at: string;
  updated_at: string;
};

export type StaffOvertimeRecordRow = {
  id: string;
  owner_id: string;
  staff_member_id: string;
  attendance_id: string | null;
  salary_record_id: string | null;
  overtime_code: string;
  overtime_date: string;
  overtime_hours: number;
  hourly_rate: number;
  overtime_pay: number;
  approval_status: "Pending" | "Approved" | "Rejected";
  approved_by_id: string | null;
  approved_at: string | null;
  reason: string;
  edit_history?: Json;
  created_at: string;
  updated_at: string;
};

export type StaffSalaryRecordRow = {
  id: string;
  owner_id: string;
  staff_member_id: string;
  record_code: string;
  salary_rate: number;
  salary_period: "Daily" | "Weekly" | "Monthly";
  pay_basis?: "Daily Rate" | "Fixed Weekly" | "Hourly Rate";
  period_start?: string | null;
  period_end?: string | null;
  attribution_month?: string;
  period_label: string;
  units_worked: number;
  present_days?: number;
  absent_days?: number;
  regular_salary?: number;
  overtime_hours?: number;
  overtime_pay?: number;
  adjustments?: number;
  allow_paid_absence?: boolean;
  is_finalized?: boolean;
  edit_history?: Json;
  total_earned: number;
  amount_paid: number;
  daily_paid?: number;
  overtime_paid?: number;
  remaining_balance: number;
  status: "Paid" | "Partially Paid" | "Unpaid";
  last_payment_date: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
};

export type StaffSalaryPaymentRow = {
  id: string;
  owner_id: string;
  salary_record_id: string;
  staff_member_id: string;
  payment_code: string;
  salary_period: "Daily" | "Weekly" | "Monthly";
  period_label: string;
  amount_paid: number;
  remaining_after: number;
  payment_date: string;
  payment_method: "Cash" | "GCash" | "Bank Transfer" | "Maya";
  notes: string;
  reference_note?: string;
  payment_category?: "Daily Rate" | "Overtime" | "Salary";
  attendance_record_id?: string | null;
  overtime_record_id?: string | null;
  idempotency_key?: string | null;
  recorded_at: string;
  created_at: string;
};

export type StaffMonthlySalarySummaryViewRow = {
  owner_id: string;
  staff_member_id: string;
  staff_code: string;
  full_name: string;
  month_key: string;
  payroll_records_count: number;
  total_regular_salary: number;
  total_overtime_hours: number;
  total_overtime_pay: number;
  total_adjustments: number;
  total_salary_earned: number;
  total_salary_paid: number;
  remaining_unpaid_salary: number;
};

export type MonthlySalesSummaryViewRow = {
  owner_id: string;
  month_key: string;
  sales_year: number;
  total_transactions: number;
  total_units_sold: number;
  total_revenue: number;
  custom_orders_revenue: number;
  stock_sales_revenue: number;
  cash_total: number;
  ewallet_total: number;
  bank_total: number;
};

export type Database = {
  public: {
    Tables: {
      owner_profiles: {
        Row: OwnerProfileRow;
        Insert: Partial<OwnerProfileRow> & { id: string; email: string };
        Update: Partial<OwnerProfileRow>;
        Relationships: [];
      };
      customers: {
        Row: CustomerRow;
        Insert: Omit<CustomerRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<CustomerRow>;
        Relationships: [];
      };
      customer_order_requests: {
        Row: CustomerOrderRequestRow;
        Insert: Partial<CustomerOrderRequestRow> & {
          owner_id: string;
          customer_id: string;
          customer_auth_user_id: string;
          reference_code: string;
          customer_name: string;
          contact_info: string;
          product_description: string;
        };
        Update: Partial<CustomerOrderRequestRow>;
        Relationships: [];
      };
      customer_notifications: {
        Row: CustomerNotificationRow;
        Insert: Partial<CustomerNotificationRow> & {
          customer_auth_user_id: string;
          customer_id: string;
          title: string;
          message: string;
        };
        Update: Partial<CustomerNotificationRow>;
        Relationships: [];
      };
      customer_activities: {
        Row: CustomerActivityRow;
        Insert: Partial<CustomerActivityRow> & {
          customer_auth_user_id: string;
          customer_id: string;
          action: string;
        };
        Update: Partial<CustomerActivityRow>;
        Relationships: [];
      };
      custom_orders: {
        Row: CustomOrderRow;
        Insert: Omit<CustomOrderRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<CustomOrderRow>;
        Relationships: [];
      };
      order_size_items: {
        Row: OrderSizeItemRow;
        Insert: Omit<OrderSizeItemRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<OrderSizeItemRow>;
        Relationships: [];
      };
      order_fulfillment_checklists: {
        Row: OrderFulfillmentChecklistRow;
        Insert: Omit<OrderFulfillmentChecklistRow, "updated_at">;
        Update: Partial<OrderFulfillmentChecklistRow>;
        Relationships: [];
      };
      inventory_items: {
        Row: InventoryItemRow;
        Insert: Omit<InventoryItemRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<InventoryItemRow>;
        Relationships: [];
      };
      inventory_item_sizes: {
        Row: InventoryItemSizeRow;
        Insert: Omit<InventoryItemSizeRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<InventoryItemSizeRow>;
        Relationships: [];
      };
      app_security_settings: {
        Row: AppSecuritySettingsRow;
        Insert: Partial<AppSecuritySettingsRow> & { owner_id: string };
        Update: Partial<AppSecuritySettingsRow>;
        Relationships: [];
      };
      active_user_sessions: {
        Row: ActiveUserSessionRow;
        Insert: Partial<ActiveUserSessionRow> & {
          workspace_owner_id: string;
          auth_user_id: string;
          user_email: string;
          session_key: string;
          expires_at: string;
        };
        Update: Partial<ActiveUserSessionRow>;
        Relationships: [];
      };
      inventory_movements: {
        Row: InventoryMovementRow;
        Insert: Omit<InventoryMovementRow, "id" | "created_at"> & {
          id?: string;
        };
        Update: Partial<InventoryMovementRow>;
        Relationships: [];
      };
      payment_verification_links: {
        Row: PaymentVerificationLinkRow;
        Insert: Omit<
          PaymentVerificationLinkRow,
          "id" | "created_at" | "updated_at"
        > & { id?: string; created_at?: string };
        Update: Partial<PaymentVerificationLinkRow>;
        Relationships: [];
      };
      payment_proof_submissions: {
        Row: PaymentProofSubmissionRow;
        Insert: Omit<
          PaymentProofSubmissionRow,
          "id" | "submitted_at" | "updated_at"
        > & { id?: string };
        Update: Partial<PaymentProofSubmissionRow>;
        Relationships: [];
      };
      sales_transactions: {
        Row: SalesLogbookRow;
        Insert: Omit<SalesLogbookRow, "id" | "recorded_at" | "created_at"> & {
          id?: string;
          recorded_at?: string;
        };
        Update: Partial<SalesLogbookRow>;
        Relationships: [];
      };
      notifications: {
        Row: NotificationRow;
        Insert: Omit<NotificationRow, "id" | "created_at"> & { id?: string };
        Update: Partial<NotificationRow>;
        Relationships: [];
      };
      audit_logs: {
        Row: AuditLogRow;
        Insert: Omit<AuditLogRow, "id" | "created_at"> & { id?: string };
        Update: Partial<AuditLogRow>;
        Relationships: [];
      };
      staff_members: {
        Row: StaffMemberRow;
        Insert: Omit<StaffMemberRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<StaffMemberRow>;
        Relationships: [];
      };
      staff_attendance_records: {
        Row: StaffAttendanceRow;
        Insert: Omit<StaffAttendanceRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<StaffAttendanceRow>;
        Relationships: [];
      };
      staff_overtime_records: {
        Row: StaffOvertimeRecordRow;
        Insert: Omit<
          StaffOvertimeRecordRow,
          "id" | "created_at" | "updated_at"
        > & {
          id?: string;
        };
        Update: Partial<StaffOvertimeRecordRow>;
        Relationships: [];
      };
      staff_salary_records: {
        Row: StaffSalaryRecordRow;
        Insert: Omit<StaffSalaryRecordRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
        };
        Update: Partial<StaffSalaryRecordRow>;
        Relationships: [];
      };
      staff_salary_payments: {
        Row: StaffSalaryPaymentRow;
        Insert: Omit<
          StaffSalaryPaymentRow,
          "id" | "recorded_at" | "created_at"
        > & {
          id?: string;
          recorded_at?: string;
        };
        Update: Partial<StaffSalaryPaymentRow>;
        Relationships: [];
      };
      owner_verification_methods: {
        Row: OwnerVerificationMethodRow;
        Insert: Omit<
          OwnerVerificationMethodRow,
          "id" | "created_at" | "updated_at"
        > & {
          id?: string;
        };
        Update: Partial<OwnerVerificationMethodRow>;
        Relationships: [];
      };
    };
    Views: {
      v_monthly_sales_summary: {
        Row: MonthlySalesSummaryViewRow;
        Relationships: [];
      };
      v_staff_monthly_salary_summary: {
        Row: StaffMonthlySalarySummaryViewRow;
        Relationships: [];
      };
    };
    Functions: {
      resolve_payment_verification_link: {
        Args: { p_token: string };
        Returns: Json;
      };
      submit_tokenized_payment_proof: {
        Args: {
          p_token: string;
          p_reference_number: string;
          p_proof_image_url: string;
          p_proof_file_name: string;
          p_proof_mime_type: string;
          p_proof_file_size_bytes: number;
          p_buyer_notes?: string;
        };
        Returns: Json;
      };
      approve_payment_proof: {
        Args: { p_submission_id: string };
        Returns: Json;
      };
      reject_payment_proof: {
        Args: { p_submission_id: string; p_reason: string };
        Returns: Json;
      };
      record_order_payment: {
        Args: {
          p_order_id: string;
          p_amount: number;
          p_payment_method?: string;
          p_reference_number?: string | null;
          p_payment_date?: string;
          p_remarks?: string;
        };
        Returns: Json;
      };
      record_walk_in_stock_sale: {
        Args: {
          p_inventory_item_id: string;
          p_client_name: string;
          p_qty: number;
          p_payment_method?: string;
          p_reference_number?: string | null;
          p_payment_proof_image_url?: string | null;
          p_size_code?: string | null;
          p_discount_percentage?: number;
          p_customer_id?: string | null;
        };
        Returns: Json;
      };
      restock_inventory_item_by_size: {
        Args: {
          p_inventory_item_id: string;
          p_size_quantities: Json;
          p_mode?: string;
          p_unit_price?: number | null;
          p_low_stock_threshold?: number | null;
          p_reason?: string;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      approve_staff_overtime: {
        Args: {
          p_overtime_id: string;
          p_approval_status: string;
          p_note?: string;
        };
        Returns: Json;
      };
      calculate_and_save_weekly_payroll: {
        Args: {
          p_staff_member_id: string;
          p_period_start: string;
          p_period_end: string;
          p_adjustments?: number;
          p_allow_paid_absence?: boolean;
          p_notes?: string;
          p_finalize?: boolean;
        };
        Returns: Json;
      };
      record_staff_component_payment: {
        Args: {
          p_salary_record_id: string;
          p_payment_category: string;
          p_attendance_record_id?: string | null;
          p_overtime_record_id?: string | null;
          p_expected_amount: number;
          p_payment_date?: string;
          p_payment_method?: string;
          p_notes?: string;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      record_staff_salary_payment: {
        Args: {
          p_salary_record_id: string;
          p_amount: number;
          p_payment_date?: string;
          p_payment_method?: string;
          p_notes?: string;
        };
        Returns: Json;
      };
      record_staff_salary_payment_v2: {
        Args: {
          p_salary_record_id: string;
          p_amount: number;
          p_payment_date?: string;
          p_payment_method?: string;
          p_notes?: string;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      reset_owner_store_data: {
        Args: Record<string, never>;
        Returns: undefined;
      };
      recalculate_order_payment_status: {
        Args: { p_order_id: string };
        Returns: Json;
      };
      add_owner_verification_method: {
        Args: {
          p_method_type: string;
          p_contact_value: string;
          p_label?: string;
        };
        Returns: Json;
      };
      update_owner_verification_method: {
        Args: {
          p_method_id: string;
          p_contact_value: string;
          p_label?: string;
        };
        Returns: Json;
      };
      initiate_verification_method_challenge: {
        Args: { p_method_id: string };
        Returns: Json;
      };
      confirm_verification_method_challenge: {
        Args: { p_method_id: string; p_code: string };
        Returns: Json;
      };
      mark_owner_auth_email_verified: {
        Args: { p_method_id: string };
        Returns: Json;
      };
      get_auth_limit_status: {
        Args: { p_identifier: string; p_purpose?: string };
        Returns: Json;
      };
      record_verification_send_success: {
        Args: { p_identifier: string; p_purpose?: string };
        Returns: Json;
      };
      record_auth_attempt_outcome: {
        Args: { p_identifier: string; p_scope: string; p_succeeded: boolean };
        Returns: Json;
      };
      claim_active_session: {
        Args: { p_session_key: string; p_device_label?: string };
        Returns: Json;
      };
      heartbeat_active_session: {
        Args: { p_session_key: string };
        Returns: Json;
      };
      release_active_session: {
        Args: { p_session_key: string; p_reason?: string };
        Returns: Json;
      };
      get_concurrent_session_status: {
        Args: Record<string, never>;
        Returns: Json;
      };
      update_concurrent_session_config: {
        Args: { p_max_sessions: number; p_inactivity_minutes?: number | null };
        Returns: Json;
      };
      revoke_active_session_by_id: {
        Args: { p_session_id: string };
        Returns: Json;
      };
      is_authorized_store_admin: {
        Args: Record<string, never>;
        Returns: boolean;
      };
      get_store_workspace_owner_id: {
        Args: Record<string, never>;
        Returns: string;
      };
      revoke_payment_proof_confirmation: {
        Args: { p_submission_id: string; p_reason: string };
        Returns: Json;
      };
      revoke_payment_verification_link: {
        Args: { p_link_id: string };
        Returns: Json;
      };
      ensure_customer_profile: {
        Args: Record<string, never>;
        Returns: Json;
      };
      submit_customer_order_request: {
        Args: {
          p_customer_name: string;
          p_company_name?: string;
          p_contact_info?: string;
          p_product_description?: string;
          p_requested_specs?: string;
          p_color_options?: string[];
          p_design_spec_options?: string[];
          p_dimensions_or_sizes?: string;
          p_size_breakdown?: Json;
          p_quantity?: number;
          p_unit_of_measurement?: string;
          p_target_delivery_date?: string | null;
          p_additional_instructions?: string;
          p_attachment_url?: string | null;
          p_attachment_name?: string | null;
          p_attachment_mime_type?: string | null;
          p_attachment_size_bytes?: number | null;
          p_product_sku?: string;
          p_unit_price?: number;
          p_fabric_base_color?: string;
          p_font_color?: string;
          p_jersey_number_color?: string;
          p_additional_color_design?: string;
          p_suggested_design_changes?: string;
          p_suggested_design_changes_note?: string;
        };
        Returns: Json;
      };
      cancel_customer_order_request: {
        Args: {
          p_request_id: string;
          p_reason?: string;
        };
        Returns: Json;
      };
      check_account_login_mode: {
        Args: {
          p_email: string;
        };
        Returns: Json;
      };
      owner_update_customer_order_request: {
        Args: {
          p_request_id: string;
          p_status: string;
          p_quoted_amount?: number | null;
          p_owner_notes?: string;
          p_dispatch_date?: string | null;
          p_expected_delivery_date?: string | null;
          p_actual_delivery_date?: string | null;
          p_discount_percentage?: number | null;
        };
        Returns: Json;
      };
      owner_link_customer_request_to_order: {
        Args: {
          p_request_id: string;
          p_order_code: string;
        };
        Returns: Json;
      };
      get_authorized_discount_percentages: {
        Args: Record<string, never>;
        Returns: Json;
      };
      update_authorized_discount_percentages: {
        Args: {
          p_percentages: number[];
        };
        Returns: Json;
      };
      apply_authorized_order_discount: {
        Args: {
          p_order_id: string;
          p_discount_percentage: number;
        };
        Returns: Json;
      };
      create_pos_or_walkin_custom_order: {
        Args: {
          p_client_name: string;
          p_client_contact?: string;
          p_team_name?: string;
          p_customer_id?: string | null;
          p_customer_email?: string;
          p_customer_address?: string;
          p_sublimation_type?: string;
          p_unit_price?: number;
          p_sizes?: Json;
          p_colorway?: string;
          p_printing_option?: string;
          p_design_details?: string;
          p_fabric_base_color?: string;
          p_font_color?: string;
          p_jersey_number_color?: string;
          p_additional_color_design?: string;
          p_suggested_design_changes?: string;
          p_suggested_design_changes_note?: string;
          p_order_notes?: string;
          p_jersey_template_url?: string | null;
          p_jersey_template_name?: string | null;
          p_discount_percentage?: number;
          p_initial_payment?: number;
          p_payment_method?: string;
          p_payment_reference?: string | null;
          p_order_source?: string;
          p_linked_request_id?: string | null;
        };
        Returns: Json;
      };
      update_custom_order_progress: {
        Args: {
          p_order_id: string;
          p_stage: string;
          p_notes?: string | null;
        };
        Returns: Json;
      };
      touch_staff_last_login: {
        Args: Record<string, never>;
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};
