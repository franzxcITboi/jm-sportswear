# JM Maker Sportswear — Supabase PostgreSQL Database Schema Documentation

This document reflects the live, normalized **Supabase PostgreSQL** database schema (`sarlozgvoktmwrksxnst`) powering the **JM Maker Point-of-Sale (POS) and Business Management System**: **22 normalized tables** (100% lowercase plural `snake_case`, 100% Row Level Security enabled), **3 security-invoker reporting views**, **37 database functions/RPCs**, **14 chronological SQL migrations (`0001`–`0014`)**, and **1 Supabase Edge Function (`auth-otp`)** for Gmail SMTP six-digit OTP delivery.

---

## 1. Architecture & Security Principles

1. **Owner-Scoped Multi-Module Isolation (`owner_profiles`)**: Every operational table references `owner_id -> owner_profiles(id) ON DELETE CASCADE` and enforces Row Level Security using `(select auth.uid()) = owner_id` (InitPlan-optimized in Migration `0009`).
2. **Hardened Server-Only Security Tables**:
   - `auth_email_otp_challenges`, `auth_rate_limits`, and `auth_handoff_requests` have RLS enabled and explicit `REVOKE ALL FROM PUBLIC, anon, authenticated`.
   - Zero plaintext OTP codes or pairing codes are stored in the database; only salted SHA-256 hashes are stored and wiped immediately upon consumption or expiration.
3. **Separated Rate Limiting & Lockout**:
   - **Verification Resend Cooldown (30 minutes / `1800s`)**: Tracked per `(identifier_hash, 'resend:<purpose>')` in `auth_rate_limits` and `owner_verification_methods.last_sent_at`; only recorded after confirmed SMTP delivery and never blocks submitting an already-issued valid code.
   - **Progressive Temporary Lockout (1m → 5m → 10m → 15m → 30m cap)**: Tracked separately under `signin` and `verify_attempt` scopes; persists across refreshes/tabs; resets to `0` on successful authentication.
4. **Cross-Module Synchronization**:
   - **Customer Reuse**: `custom_orders.customer_id -> customers(id)` + `custom_orders.team_name` separate the customer's full name from optional team/organization and reuse existing customer records without duplicates.
   - **Payment Integrity**: `custom_orders.remaining_balance` and `payment_status` (`PAID` / `PARTIALLY PAID` / `TO PAY`) sync automatically with `sales_transactions` and `payment_proof_submissions`; duplicate references and overpayments are blocked atomically.
   - **Immediate Overtime & Payroll Sync**: `staff_overtime_records` (`₱100/hr`) sync immediately into covering unfinalized `staff_salary_records` via `approve_staff_overtime`, with cross-month week-end attribution (`attribution_month`) preventing double-counting.
5. **Immutable Audit Trail (`audit_logs`)**: Protected by `trg_audit_logs_immutable` blocking `UPDATE` and `DELETE`.

---

## 2. Entity-Relationship Diagram (Mermaid ERD — 22 Tables)

```mermaid
erDiagram
    AUTH_USERS ||--|| OWNER_PROFILES : "1:1 owner identity"
    AUTH_USERS |o--o| STAFF_MEMBERS : "0..1 optional staff auth"
    AUTH_USERS |o--o{ AUTH_EMAIL_OTP_CHALLENGES : "0..1:N hashed 6-digit OTPs"

    OWNER_PROFILES ||--o{ OWNER_VERIFICATION_METHODS : "1:N max 3 emails + 3 phones"
    OWNER_PROFILES ||--o{ CUSTOMERS : "1:N customer directory"
    OWNER_PROFILES ||--o{ CUSTOM_ORDERS : "1:N custom orders"
    OWNER_PROFILES ||--o{ INVENTORY_ITEMS : "1:N finished goods"
    OWNER_PROFILES ||--o{ INVENTORY_MOVEMENTS : "1:N stock ledger"
    OWNER_PROFILES ||--o{ PAYMENT_VERIFICATION_LINKS : "1:N tokenized buyer links"
    OWNER_PROFILES ||--o{ PAYMENT_PROOF_SUBMISSIONS : "1:N buyer payment proofs"
    OWNER_PROFILES ||--o{ SALES_TRANSACTIONS : "1:N verified sales ledger"
    OWNER_PROFILES ||--o{ STAFF_MEMBERS : "1:N staff profiles"
    OWNER_PROFILES ||--o{ STAFF_ATTENDANCE_RECORDS : "1:N daily attendance"
    OWNER_PROFILES ||--o{ STAFF_OVERTIME_RECORDS : "1:N overtime entries"
    OWNER_PROFILES ||--o{ STAFF_SALARY_RECORDS : "1:N weekly payroll"
    OWNER_PROFILES ||--o{ STAFF_SALARY_PAYMENTS : "1:N salary payouts"
    OWNER_PROFILES ||--o{ STAFF_TASKS : "1:N operational tasks"
    OWNER_PROFILES ||--o{ NOTIFICATIONS : "1:N alerts"
    OWNER_PROFILES ||--o{ AUDIT_LOGS : "1:N immutable audit trail"

    CUSTOMERS |o--o{ CUSTOM_ORDERS : "0..1:N places orders"
    CUSTOMERS |o--o{ SALES_TRANSACTIONS : "0..1:N payment history"

    CUSTOM_ORDERS ||--|{ ORDER_SIZE_ITEMS : "1:N XS-XXL breakdown"
    CUSTOM_ORDERS ||--|| ORDER_FULFILLMENT_CHECKLISTS : "1:1 fulfillment checks"
    CUSTOM_ORDERS |o--o| INVENTORY_ITEMS : "0..1:0..1 pickup staging"
    CUSTOM_ORDERS |o--o{ INVENTORY_MOVEMENTS : "0..1:N staging/release logs"
    CUSTOM_ORDERS |o--o{ PAYMENT_VERIFICATION_LINKS : "0..1:N payment links"
    CUSTOM_ORDERS |o--o{ PAYMENT_PROOF_SUBMISSIONS : "0..1:N proof uploads"
    CUSTOM_ORDERS |o--o{ SALES_TRANSACTIONS : "0..1:N order payments"
    CUSTOM_ORDERS |o--o{ STAFF_TASKS : "0..1:N order tasks"
    CUSTOM_ORDERS |o--o{ NOTIFICATIONS : "0..1:N order alerts"
    CUSTOM_ORDERS |o--o{ AUDIT_LOGS : "0..1:N order activity"

    PAYMENT_VERIFICATION_LINKS ||--o{ PAYMENT_PROOF_SUBMISSIONS : "1:N submissions & retries"
    PAYMENT_PROOF_SUBMISSIONS |o--o| SALES_TRANSACTIONS : "0..1:0..1 approved credit"
    PAYMENT_PROOF_SUBMISSIONS |o--o{ NOTIFICATIONS : "0..1:N proof alerts"

    INVENTORY_ITEMS |o--o{ INVENTORY_MOVEMENTS : "0..1:N movement ledger"
    INVENTORY_ITEMS |o--o{ SALES_TRANSACTIONS : "0..1:N walk-in stock sales"
    INVENTORY_ITEMS |o--o{ STAFF_TASKS : "0..1:N stock tasks"
    INVENTORY_ITEMS |o--o{ NOTIFICATIONS : "0..1:N low/out alerts"

    STAFF_MEMBERS |o--o{ CUSTOM_ORDERS : "0..1:N assigned orders"
    STAFF_MEMBERS ||--o{ STAFF_ATTENDANCE_RECORDS : "1:N daily logs"
    STAFF_MEMBERS ||--o{ STAFF_OVERTIME_RECORDS : "1:N overtime logs"
    STAFF_MEMBERS ||--o{ STAFF_SALARY_RECORDS : "1:N payroll periods"
    STAFF_MEMBERS ||--o{ STAFF_SALARY_PAYMENTS : "1:N salary payouts"
    STAFF_MEMBERS ||--o{ STAFF_TASKS : "1:N assigned tasks"
    STAFF_MEMBERS |o--o{ AUDIT_LOGS : "0..1:N attributed logs"

    STAFF_ATTENDANCE_RECORDS |o--o{ STAFF_OVERTIME_RECORDS : "0..1:N linked shift"
    STAFF_SALARY_RECORDS |o--o{ STAFF_OVERTIME_RECORDS : "0..1:N linked OT"
    STAFF_SALARY_RECORDS ||--o{ STAFF_SALARY_PAYMENTS : "1:N partial/full payouts"
```

---

## 3. Complete Table-by-Table Reference (All 22 Tables + 3 Views)

### A. Authentication, Security & Multi-Contact Verification (5 Tables)

| # | Table Name | RLS | Columns | Purpose & Key Constraints |
| --- | --- | --- | --- | --- |
| 1 | `owner_profiles` | Yes | 21 | Store owner profile (`id` PK/FK `auth.users.id`), `owner_name`, `email` (`UNIQUE`), `mobile_number`, `preferred_2fa_method`, `two_factor_enabled`, `store_payment_link`, avatar config, `theme_preference`, `last_backup_at`. |
| 2 | `owner_verification_methods` | Yes | 17 | Additional owner recovery contacts: max **3 emails** and max **3 PH phones** enforced via trigger (`enforce_owner_verification_method_limits`), duplicate prevention, last-verified guard, SHA-256 `verification_code_hash`, 5-min `verification_expires_at`, 30-min `last_sent_at` cooldown, max 5 `verification_attempts`. |
| 3 | `auth_email_otp_challenges` | Yes | 13 | Server-only (`service_role` exclusively) 6-digit SMTP OTP store (`email_hash`, `user_id`, `purpose` IN `login_otp | password_reset_otp`, `otp_salt`, `otp_hash`, 5-min `expires_at`, `failed_attempts`, `max_attempts = 5`, atomic `consumed_at`, `delivery_status`, safe `delivery_error_code`). Zero plaintext OTPs. |
| 4 | `auth_rate_limits` | Yes | 11 | Server-only (`REVOKE ALL` + SECURITY DEFINER RPCs) separate tracking of 30-min resend cooldown (`resend_available_at`) and progressive lockout (`failed_attempts`, `lockout_level`, `locked_until` for 1m/5m/10m/15m/30m) keyed by `(identifier_hash, scope)`. |
| 5 | `auth_handoff_requests` | Yes | 13 | Server-only cross-device authentication handoff table (`email_hash`, `device_nonce_hash`, `status`, hashed single-use `pairing_code_hash`, `expires_at`, `consumed_at`). |

### B. Customers, Custom Orders & Fulfillment (4 Tables)

| # | Table Name | RLS | Columns | Purpose & Key Constraints |
| --- | --- | --- | --- | --- |
| 6 | `customers` | Yes | 10 | Reusable customer directory (`customer_code`, `full_name`, `contact_number`, `email`, `organization`, `notes`). Prevents duplicate customers across orders. |
| 7 | `custom_orders` | Yes | 29 | Custom jersey order header (`order_code`, `customer_id`, `client_name`, **`team_name`**, `client_contact`, `sublimation_type`, `colorway`, `printing_option`, `design_details`, `order_notes`, `jersey_template_url`, `unit_price`, `total_qty`, `discount_amount`, `total_amount`, `amount_paid`, `remaining_balance`, `payment_status`, `stage`, `fulfillment_edit_history`, `order_date`, `fulfilled_at`). |
| 8 | `order_size_items` | Yes | 8 | Normalized 6-size breakdown (`XS`–`XXL`, `quantity`, `surcharge_per_piece = 0`), `UNIQUE(order_id, size_code)`. |
| 9 | `order_fulfillment_checklists` | Yes | 8 | 1:1 fulfillment workflow checklist (`order_id` PK/FK, `order_reviewed`, `design_prepared`, `items_produced`, `quantities_verified`, `quality_checked`). |

### C. Finished Goods Inventory, Payments & Verified Sales (5 Tables)

| # | Table Name | RLS | Columns | Purpose & Key Constraints |
| --- | --- | --- | --- | --- |
| 10 | `inventory_items` | Yes | 17 | Finished-goods inventory only (`Stock Apparel` + `Completed Custom` pickup staging; raw materials excluded), `sku_code`, `qty`, `unit_price`, `low_stock_threshold`, `status`, `product_subcategory`, `size_info`, `color_info`, `image_url`. |
| 11 | `inventory_movements` | Yes | 14 | Append-only stock movement ledger (`movement_code`, `movement_type`, `qty_change`, `previous_qty`, `new_qty`, `reference_code`, `reason`, `actor_name`). |
| 12 | `payment_verification_links` | Yes | 12 | Tokenized buyer upload links (`token` `UNIQUE`, `order_id`, `order_code`, `buyer_name`, `expected_amount`, `status`, `expires_at`). Auto-revoked when balance hits ₱0. |
| 13 | `payment_proof_submissions` | Yes | 25 | Buyer receipt uploads (`submission_code`, `verification_link_id`, `order_id`, `payment_method`, `reference_number` partial `UNIQUE` active, `amount`, `proof_image_url`, `status`, `rejection_reason`, `verified_by_id`, `verified_at`). |
| 14 | `sales_transactions` | Yes | 26 | Master verified sales transaction ledger (`log_no`, `or_number`, `transaction_date`, `customer_id`, `order_id`, `inventory_item_id`, `payment_proof_id` `UNIQUE`, **`sales_category`** IN `custom_orders | finished_goods`, `is_verified`, `verified_at`, `payment_type`, `payment_method`, `reference_number`, `amount_paid`, `balance_remaining`). |

### D. Two-Panel Staff Monitoring, Overtime & Payroll (6 Tables)

| # | Table Name | RLS | Columns | Purpose & Key Constraints |
| --- | --- | --- | --- | --- |
| 15 | `staff_members` | Yes | 26 | Staff profiles (`staff_code`, `full_name`, `age`, `address`, `registered_date`, `contact_number`, `position_title`, `shift_schedule`, `pay_basis`, `salary_rate`, `salary_period`, `account_status`, RBAC permission flags). |
| 16 | `staff_attendance_records` | Yes | 10 | Daily staff attendance (`staff_member_id`, `attendance_date`, `status` IN `Present | Late | Half Day | Absent | On Leave`, `time_in`, `time_out`, `remarks`). |
| 17 | `staff_overtime_records` | Yes | 17 | Owner-recorded overtime (`overtime_code`, `staff_member_id`, `attendance_id`, `salary_record_id`, `overtime_date`, `overtime_hours`, `hourly_rate = 100.00`, `overtime_pay`, `approval_status` IN `Pending | Approved | Rejected`, `approved_by_id`, `approved_at`, `reason`, `edit_history`). Unique per staff/date. |
| 18 | `staff_salary_records` | Yes | 29 | Weekly/period payroll calculations (`record_code`, `period_start`, `period_end`, `attribution_month`, `pay_basis`, `present_days`, `absent_days`, `regular_salary`, `overtime_hours`, `overtime_pay`, `adjustments`, `total_earned`, `amount_paid`, `remaining_balance`, `status`, `is_finalized`, `edit_history`). |
| 19 | `staff_salary_payments` | Yes | 16 | Partial and full salary payouts (`payment_code`, `salary_record_id`, `amount_paid`, `remaining_after`, `payment_date`, `payment_method`, `notes`, `idempotency_key` preventing duplicate submissions). |
| 20 | `staff_tasks` | Yes | 15 | Operational tasks linked optionally to `custom_orders` or `inventory_items` (`task_code`, `title`, `task_type`, `priority`, `status`, `due_date`, `completed_at`). |

### E. Alerts, Audit Logs & Dynamic Reporting Views (2 Tables + 3 Views)

| # | Table / View Name | RLS | Columns | Purpose & Key Constraints |
| --- | --- | --- | --- | --- |
| 21 | `notifications` | Yes | 12 | Real-time owner alerts linked to orders, inventory items, or buyer payment proof submissions (`title`, `message`, `category`, `severity`, `is_read`, `target_page`). |
| 22 | `audit_logs` | Yes | 14 | Strictly immutable append-only audit log (`trg_audit_logs_immutable` blocks `UPDATE`/`DELETE`), capturing `actor_name`, `actor_role`, `action_type`, `module`, `record_affected`, `previous_value`, `updated_value`. |
| V1 | `v_monthly_sales_summary` | Invoker | View | Dynamic monthly revenue and unit aggregation from verified `sales_transactions` rows (`security_invoker = true`). |
| V2 | `v_staff_monthly_salary_summary` | Invoker | View | Dynamic per-staff monthly payroll rollup (`security_invoker = true`). |
| V3 | `v_staff_performance_summary` | Invoker | View | Dynamic per-staff task completion and audit metrics (`security_invoker = true`). |

---

## 4. Backend Edge Function & Transactional PostgreSQL RPCs

### Supabase Edge Function
- **`auth-otp`** ([supabase/functions/auth-otp/index.ts](file:///c:/Users/FRANZCUTE/Desktop/jm-sportswear/supabase/functions/auth-otp/index.ts)): Handles Gmail SMTP (`smtp.gmail.com:465`, SSL/TLS via `nodemailer@6.10.1`) for `send_login_otp`, `verify_login_otp`, `send_recovery_otp`, `verify_recovery_otp`, `send_method_otp` (secondary owner emails), and `check_smtp_status`. Establishes legitimate Supabase Auth JWT sessions via `supabaseAdmin.auth.admin.generateLink` + client `supabase.auth.verifyOtp({ token_hash, type })`.

### Key PostgreSQL RPC Functions
- **Auth & Rate Limiting:** `get_auth_limit_status`, `record_verification_send_success`, `record_auth_attempt_outcome`, `find_auth_user_by_email_for_otp` (`service_role` only), `create_auth_handoff_request`, `poll_auth_handoff_status`, `approve_auth_handoff_from_device`, `claim_auth_handoff_on_origin`, `complete_same_device_handoff`, `cancel_auth_handoff_request`.
- **Multi-Contact Verification:** `add_owner_verification_method`, `update_owner_verification_method`, `initiate_verification_method_challenge`, `confirm_verification_method_challenge`, `mark_owner_auth_email_verified`.
- **POS, Payments & Inventory:** `record_order_payment`, `record_walk_in_stock_sale`, `resolve_payment_verification_link`, `submit_tokenized_payment_proof`, `approve_payment_proof`, `reject_payment_proof`, `recalculate_order_payment_status`, `reset_owner_store_data`.
- **Staff Overtime & Payroll:** `approve_staff_overtime` (immediately updates covering unfinalized weekly payroll on approve or reject), `calculate_and_save_weekly_payroll`, `record_staff_salary_payment_v2` (idempotent partial/full payouts).

---

## 5. Chronological SQL Migrations (`0001` – `0014`)

1. `202611260001_initial_schema.sql` — Core tables (`owner_profiles`, `custom_orders`, `order_size_items`, `order_fulfillment_checklists`, `inventory_items`, `payment_verification_links`, `payment_proof_submissions`, `sales_logbook`, `notifications`, `audit_logs`).
2. `202611260002_indexes_and_rls.sql` — Indexes and owner-scoped RLS policies.
3. `202611260003_functions_and_rpcs.sql` — Buyer payment portal, approval/rejection, walk-in stock sale, and reset RPCs.
4. `202611280004_staff_monitoring_and_pos_enhancements.sql` — `staff_members`, `staff_tasks`, discounts, and contacts.
5. `202612010005_thesis_scope_completion.sql` — `customers`, `inventory_movements`, `record_order_payment()`, `trg_audit_logs_immutable`.
6. `202612020006_adviser_overhaul.sql` — `staff_attendance`, `fulfillment_edit_history`, 2FA settings columns.
7. `202612030007_master_overhaul_salary_payments.sql` — `staff_salary_records`, `staff_salary_payments`, partial/full payouts.
8. `202612030008_security_hardening_search_path.sql` — Explicit `SET search_path` hardening on all functions.
9. `202612030009_db_audit_indexes_and_rls_initplan.sql` — RLS `(select auth.uid())` InitPlan optimization and missing FK indexes.
10. `202612030010_staff_overtime_profiles_and_payroll.sql` — `staff_overtime_records` (`₱100/hr`), staff profile fields (`age`, `address`, `registered_date`, `pay_basis`), `calculate_and_save_weekly_payroll`, `record_staff_salary_payment_v2`, `v_staff_monthly_salary_summary`.
11. `202612030011_sales_category_payment_sync_and_verification_methods.sql` — `sales_category`, `remaining_balance`, `payment_status`, `owner_verification_methods` (max 3 emails / 3 phones + OTP challenge RPCs).
12. `202612040012_customer_name_auth_rate_limits_and_cross_device_handoff.sql` — `custom_orders.team_name`, `auth_rate_limits` (30m cooldown + 1m–30m progressive lockout), `auth_handoff_requests`, immediate OT payroll reconciliation in `approve_staff_overtime`.
13. `202612040013_smtp_email_otp_challenges.sql` — `auth_email_otp_challenges` (salted SHA-256 6-digit SMTP OTPs, 5m expiry, single-use), `find_auth_user_by_email_for_otp` (`service_role` only), aligned 5m expiry on `initiate_verification_method_challenge`.
14. `202612050014_standardize_plural_table_names.sql` — Standardized all 22 PostgreSQL tables to lowercase plural `snake_case` by renaming `sales_logbook -> sales_transactions` and `staff_attendance -> staff_attendance_records`, along with constraints, indexes, RLS policies, triggers, and referencing RPCs.
