# JM Maker Sportswear Management System — Database Implementation, ERD & Schema Documentation

> [!NOTE]
> Grounded 100% in the **live production Supabase PostgreSQL database** (`sarlozgvoktmwrksxnst`, PostgreSQL 17, Migrations `0001`–`0016` applied): **22 `public` tables** (+ `auth.users`), **371 columns**, **225 constraints**, **114 indexes** (including 4 GIN indexes for multi-select arrays), **43 SQL functions/RPCs**, **28 triggers**, **100% RLS enabled**, and **17 operational tables in `supabase_realtime`**.

---

## 1. Updated Entity Relationship Diagram (ERD)

All 22 live `public` tables and Supabase `auth.users`, showing Primary Keys (`PK`), Foreign Keys (`FK`), Unique Keys (`UK`), key data types, and exact cardinality (`||--||` 1:1, `||--o{` 1:N optional, `|o--o{` optional parent to many children).

```mermaid
erDiagram
    auth_users {
        uuid id PK
        text email UK
    }

    owner_profiles {
        uuid id PK,FK
        text owner_name
        text email UK
        text role
        text theme_preference
        text mobile_number
        boolean two_factor_enabled
    }

    owner_verification_methods {
        uuid id PK
        uuid owner_id FK
        text method_type UK
        text normalized_value UK
        boolean is_verified
        boolean is_primary
    }

    auth_email_otp_challenges {
        uuid id PK
        text email_hash
        uuid user_id
        text purpose
        text otp_hash
        int request_sequence
        int expiry_minutes
        timestamptz expires_at
        timestamptz consumed_at
    }

    auth_rate_limits {
        uuid id PK
        text identifier_hash UK
        text scope UK
        int otp_request_count
        timestamptz resend_available_at
        int failed_attempts
        timestamptz locked_until
    }

    auth_handoff_requests {
        uuid id PK
        text email
        text status
        timestamptz expires_at
    }

    customers {
        uuid id PK
        uuid owner_id FK
        text customer_code UK
        text full_name
        text contact_number
        text organization
    }

    custom_orders {
        uuid id PK
        uuid owner_id FK
        uuid customer_id FK
        uuid assigned_staff_id FK
        varchar order_code UK
        text client_name
        text sublimation_type
        text colorway
        text_arr color_options
        text design_details
        text_arr design_spec_options
        numeric total_amount
        numeric amount_paid
        numeric remaining_balance
        text payment_status
        text stage
    }

    order_size_items {
        uuid id PK
        uuid order_id FK
        uuid owner_id FK
        varchar size_code UK
        int quantity
    }

    order_fulfillment_checklists {
        uuid order_id PK,FK
        uuid owner_id FK
        boolean order_reviewed
        boolean design_prepared
        boolean items_produced
        boolean quantities_verified
        boolean quality_checked
    }

    inventory_items {
        uuid id PK
        uuid owner_id FK
        uuid linked_order_id FK
        text sku_code UK
        text item_name
        text category
        text color_info
        text_arr color_options
        text product_description
        text_arr specification_options
        int qty
        numeric unit_price
        int low_stock_threshold
        text status
    }

    inventory_movements {
        uuid id PK
        uuid owner_id FK
        uuid inventory_item_id FK
        uuid related_order_id FK
        text movement_code UK
        text movement_type
        int qty_change
        int previous_qty
        int new_qty
    }

    payment_verification_links {
        uuid id PK
        uuid owner_id FK
        uuid order_id FK
        text token UK
        numeric expected_amount
        text status
        timestamptz expires_at
    }

    payment_proof_submissions {
        uuid id PK
        uuid owner_id FK
        uuid verification_link_id FK
        uuid order_id FK
        uuid verified_by_id FK
        text submission_code UK
        text payment_method
        text reference_number
        numeric amount
        text status
    }

    sales_transactions {
        uuid id PK
        uuid owner_id FK
        uuid order_id FK
        uuid customer_id FK
        uuid inventory_item_id FK
        uuid payment_proof_id UK,FK
        text log_no UK
        date transaction_date
        text sales_category
        int qty
        numeric unit_price
        numeric amount_paid
        numeric balance_remaining
        text payment_type
        text payment_method
        boolean is_verified
    }

    staff_members {
        uuid id PK
        uuid owner_id FK
        uuid auth_user_id UK,FK
        text staff_code UK
        text full_name
        text position_title
        int age
        text contact_number
        text address
        text pay_basis
        numeric salary_rate
        text account_status
    }

    staff_attendance_records {
        uuid id PK
        uuid owner_id FK
        uuid staff_member_id FK
        date attendance_date UK
        text status
        text time_in
        text time_out
    }

    staff_overtime_records {
        uuid id PK
        uuid owner_id FK
        uuid staff_member_id FK
        uuid attendance_id FK
        uuid salary_record_id FK
        uuid approved_by_id FK
        text overtime_code UK
        date overtime_date UK
        numeric overtime_hours
        numeric hourly_rate
        numeric overtime_pay
        text approval_status
    }

    staff_salary_records {
        uuid id PK
        uuid owner_id FK
        uuid staff_member_id FK
        text record_code UK
        text salary_period
        date period_start
        date period_end
        text attribution_month
        numeric regular_salary
        numeric overtime_pay
        numeric total_earned
        numeric amount_paid
        numeric remaining_balance
        text status
    }

    staff_salary_payments {
        uuid id PK
        uuid owner_id FK
        uuid salary_record_id FK
        uuid staff_member_id FK
        text payment_code UK
        numeric amount
        date payment_date
        text payment_method
    }

    staff_tasks {
        uuid id PK
        uuid owner_id FK
        uuid staff_member_id FK
        uuid linked_order_id FK
        uuid linked_inventory_item_id FK
        text task_code UK
        text status
    }

    notifications {
        uuid id PK
        uuid owner_id FK
        uuid linked_order_id FK
        uuid linked_inventory_item_id FK
        uuid linked_payment_proof_id FK
        text category
        text severity
        boolean is_read
    }

    audit_logs {
        uuid id PK
        uuid owner_id FK
        uuid staff_member_id FK
        uuid related_order_id FK
        uuid related_task_id FK
        text module
        text action
        text action_type
    }

    %% AUTH & OWNERSHIP RELATIONSHIPS
    auth_users ||--|| owner_profiles : "1:1 profile (CASCADE)"
    auth_users |o--o| staff_members : "0..1 future staff login (SET NULL)"
    owner_profiles ||--o{ owner_verification_methods : "1:N max 3 emails + 3 phones (CASCADE)"
    owner_profiles ||--o{ customers : "owns workspace (CASCADE)"
    owner_profiles ||--o{ custom_orders : "owns workspace (CASCADE)"
    owner_profiles ||--o{ inventory_items : "owns workspace (CASCADE)"
    owner_profiles ||--o{ staff_members : "owns workspace (CASCADE)"
    owner_profiles ||--o{ sales_transactions : "owns workspace (CASCADE)"
    owner_profiles ||--o{ notifications : "owns workspace (CASCADE)"
    owner_profiles ||--o{ audit_logs : "owns workspace (CASCADE)"

    %% CUSTOMER & ORDER CORE
    customers |o--o{ custom_orders : "1:N places orders (SET NULL)"
    customers |o--o{ sales_transactions : "1:N pays transactions (SET NULL)"
    custom_orders ||--o{ order_size_items : "1:N XS-XXL breakdown (CASCADE)"
    custom_orders ||--|| order_fulfillment_checklists : "1:1 auto-created checklist (CASCADE)"
    custom_orders |o--o{ inventory_items : "1:N completed custom pickup (CASCADE)"
    custom_orders |o--o{ inventory_movements : "1:N stock release log (SET NULL)"

    %% PAYMENTS & VERIFIED SALES
    custom_orders |o--o{ payment_verification_links : "1:N tokenized links (SET NULL)"
    payment_verification_links ||--o{ payment_proof_submissions : "1:N buyer proofs (RESTRICT)"
    custom_orders |o--o{ payment_proof_submissions : "1:N order proofs (SET NULL)"
    owner_profiles |o--o{ payment_proof_submissions : "1:N verified_by (SET NULL)"
    payment_proof_submissions |o--o| sales_transactions : "1:1 idempotent ledger entry (SET NULL)"
    custom_orders |o--o{ sales_transactions : "1:N installments & settlements (SET NULL)"
    inventory_items |o--o{ sales_transactions : "1:N walk-in stock sales (SET NULL)"
    inventory_items |o--o{ inventory_movements : "1:N stock movements (SET NULL)"

    %% STAFF, ATTENDANCE, OVERTIME & PAYROLL
    staff_members |o--o{ custom_orders : "1:N assigned_staff (SET NULL)"
    staff_members ||--o{ staff_attendance_records : "1:N daily attendance (CASCADE)"
    staff_members ||--o{ staff_overtime_records : "1:N overtime P100/hr (CASCADE)"
    staff_attendance_records |o--o{ staff_overtime_records : "1:N optional day link (SET NULL)"
    staff_salary_records |o--o{ staff_overtime_records : "1:N settled in payroll (SET NULL)"
    owner_profiles |o--o{ staff_overtime_records : "1:N approved_by (SET NULL)"
    staff_members ||--o{ staff_salary_records : "1:N weekly/period payroll (CASCADE)"
    staff_salary_records ||--o{ staff_salary_payments : "1:N disbursements (CASCADE)"
    staff_members ||--o{ staff_salary_payments : "1:N salary payouts (CASCADE)"
    staff_members ||--o{ staff_tasks : "1:N tasks (CASCADE)"
    custom_orders |o--o{ staff_tasks : "1:N order tasks (SET NULL)"
    inventory_items |o--o{ staff_tasks : "1:N inventory tasks (SET NULL)"

    %% ALERTS & IMMUTABLE AUDIT
    custom_orders |o--o{ notifications : "1:N order alerts (SET NULL)"
    inventory_items |o--o{ notifications : "1:N low-stock alerts (SET NULL)"
    payment_proof_submissions |o--o{ notifications : "1:N proof alerts (SET NULL)"
    staff_members |o--o{ audit_logs : "1:N actor log (SET NULL)"
    custom_orders |o--o{ audit_logs : "1:N order log (SET NULL)"
    staff_tasks |o--o{ audit_logs : "1:N task log (SET NULL)"
```

---

## 2. Database Relationship & Automation Documentation

### Core Foreign Key Relationships & Referential Actions
1. **Account Ownership & Shared Workspace (`owner_profiles` → 16 Operational Tables)**
   - `owner_profiles.id` references `auth.users(id)` (`1:1`, `ON DELETE CASCADE`) via trigger `handle_new_owner_user()`.
   - All 5 registered `owner_manager` accounts share one canonical operational store workspace (`get_store_workspace_owner_id()`), authorized via `is_authorized_store_admin()` across all 16 shared tables, while `owner_profiles` and `owner_verification_methods` remain strictly isolated to `auth.uid()`.
2. **Customer → Order → Sizes / Checklist (`customers` → `custom_orders` → `order_size_items`, `order_fulfillment_checklists`)**
   - One customer can place many custom orders (`custom_orders.customer_id → customers.id`, `ON DELETE SET NULL` to preserve historical orders).
   - One order owns 1–6 size rows (`order_size_items.order_id → custom_orders.id`, `ON DELETE CASCADE`, `UNIQUE (order_id, size_code)`).
   - One order owns exactly one checklist (`order_fulfillment_checklists.order_id PK,FK → custom_orders.id`, `ON DELETE CASCADE`), created automatically by `trg_custom_orders_init_checklist`.
3. **Multi-Select Product & Order Customizations (Dual Text + Auto-Synced `text[]` Arrays)**
   - Rather than adding unnecessary join tables that would require rewriting existing queries, Migration `016` augments `inventory_items` (`color_info` + `color_options text[]`; `product_description` + `specification_options text[]`) and `custom_orders` (`colorway` + `color_options text[]`; `design_details` + `design_spec_options text[]`).
   - `BEFORE INSERT OR UPDATE` triggers (`trg_inventory_items_sync_multiselect_arrays` and `trg_custom_orders_sync_multiselect_arrays`) automatically deduplicate and populate the PostgreSQL `text[]` arrays, accelerated by 4 GIN indexes (`USING gin`) for instant multi-value queries (`@>`).
4. **Order → Payment Link → Proof Submission → Verified Sales Transaction**
   - One custom order can have multiple tokenized payment links (`payment_verification_links.order_id → custom_orders.id`).
   - One payment link can receive multiple buyer submissions (e.g., if an earlier proof is rejected; `payment_proof_submissions.verification_link_id → payment_verification_links.id`, `ON DELETE RESTRICT`).
   - Approving a proof via `approve_payment_proof()` creates at most one verified ledger entry (`sales_transactions.payment_proof_id UNIQUE FK → payment_proof_submissions.id`), guaranteeing zero double-crediting.
   - `trg_custom_orders_sync_payment_fields` automatically maintains `remaining_balance = GREATEST(0, total_amount - amount_paid)` and `payment_status` (`Unpaid`, `Partially Paid`, `Fully Paid`).
5. **Inventory ↔ Orders ↔ Sales ↔ Movements**
   - Ready-for-Release custom orders stage a `Completed Custom` batch in `inventory_items` (`linked_order_id → custom_orders.id`, `ON DELETE CASCADE`).
   - Walk-in Finished Goods sales (`record_walk_in_stock_sale()`) atomically deduct `inventory_items.qty`, insert a negative row in `inventory_movements`, and insert a `sales_category = 'finished_goods'` row in `sales_transactions`.
6. **Staff → Attendance → Overtime (`₱100/hr`) → Weekly Payroll → Salary Payments**
   - `staff_attendance_records` enforces one record per staff per day (`UNIQUE (owner_id, staff_member_id, attendance_date)`).
   - `staff_overtime_records` enforces `overtime_pay = overtime_hours * 100` via `trg_staff_overtime_records_compute` and links optionally to `staff_attendance_records` and `staff_salary_records`.
   - `staff_salary_records` computes `total_earned`, `remaining_balance`, and `status` via `trg_staff_salary_records_compute`, and receives itemized payouts in `staff_salary_payments`.
7. **Immutable Audit Trail & Server-Only Auth Tables**
   - `audit_logs` blocks all `UPDATE` and `DELETE` operations via `trg_audit_logs_immutable`.
   - `auth_email_otp_challenges`, `auth_rate_limits`, and `auth_handoff_requests` have RLS enabled with zero `anon`/`authenticated` policies; only the backend `auth-otp` Edge Function (`service_role`) and narrow `SECURITY DEFINER` RPCs can access them.

---

## 3. Database Integration Report (Website Modules ↔ Database Tables)

| Website Module / File | Primary Tables Accessed | RPCs Invoked | CRUD Ops | Realtime Sync |
|---|---|---|---|---|
| **Login & Progressive OTP** (`index.html`, `loginController.ts`, `auth-otp`) | `auth.users`, `owner_profiles`, `owner_verification_methods`, `auth_email_otp_challenges`, `auth_rate_limits` | `get_auth_limit_status`, `record_verification_send_success`, `record_auth_attempt_outcome`, `find_auth_user_by_email_for_otp` | C / R / U | N/A (Auth Flow) |
| **Main Dashboard** (`overviewModule.ts`) | `sales_transactions`, `custom_orders`, `inventory_items`, `order_size_items` (4 relocated KPI panels + graph + recent orders + stock) | `get_store_workspace_owner_id` | R | Yes (Live auto-refresh) |
| **Finished Goods Inventory** (`inventoryModule.ts`) | `inventory_items`, `inventory_movements`, `sales_transactions`, `notifications`, `audit_logs` | `record_walk_in_stock_sale` | C / R / U / D | Yes (`inventory_items`, `inventory_movements`) |
| **Custom Orders & POS** (`posSpecsModule.ts`) | `customers`, `custom_orders`, `order_size_items`, `order_fulfillment_checklists`, `payment_verification_links`, `sales_transactions`, `notifications`, `audit_logs` | `record_order_payment`, `record_walk_in_stock_sale`, `recalculate_order_payment_status` | C / R / U / D | Yes (All order & payment tables) |
| **Order Fulfillment** (`fulfillmentModule.ts`) | `custom_orders`, `order_fulfillment_checklists`, `inventory_items`, `inventory_movements`, `notifications`, `audit_logs` | (Synced via `syncSystemStateToSupabase`) | R / U | Yes (`custom_orders`, `order_fulfillment_checklists`, `order_size_items`) |
| **Payment Proofs** (`paymentVerificationModule.ts`) | `payment_verification_links`, `payment_proof_submissions`, `custom_orders`, `sales_transactions`, `notifications`, `audit_logs` | `approve_payment_proof`, `reject_payment_proof` | C / R / U | Yes (`payment_verification_links`, `payment_proof_submissions`, `sales_transactions`) |
| **Buyer Payment Portal** (`buyer.html`, `buyerController.ts`) | `payment_verification_links`, `payment_proof_submissions`, `notifications` (via RPCs only) | `resolve_payment_verification_link`, `submit_tokenized_payment_proof` | R / C (Token-gated) | Triggers Owner Realtime Push |
| **Sales History Ledger** (`salesLogbookModule.ts`) | `sales_transactions`, `custom_orders`, `customers`, `inventory_items` | — | R (Search, Filter, Print) | Yes (`sales_transactions`) |
| **Sales Reports & Backup** (`salesReportsModule.ts`) | `sales_transactions`, `owner_profiles` (+ full workspace export/restore) | `reset_owner_store_data` *(see audit note below)* | R / Export / Restore | Yes |
| **Staff Monitoring & Payroll** (`staffMonitoringModule.ts`) | `staff_members`, `staff_attendance_records`, `staff_overtime_records`, `staff_salary_records`, `staff_salary_payments`, `audit_logs` | `approve_staff_overtime`, `calculate_and_save_weekly_payroll`, `record_staff_salary_payment_v2` | C / R / U / D | Yes (All 5 staff tables synced across all accounts) |
| **Notifications & Alerts** (`notificationsModule.ts`) | `notifications` | — | R / U (Mark Read) | Yes (`notifications`) |
| **Owner Profile & Security Modal** (`avatarModal.ts`) | `owner_profiles`, `owner_verification_methods` | `add_owner_verification_method`, `update_owner_verification_method`, `initiate_verification_method_challenge`, `confirm_verification_method_challenge` | C / R / U / D (Private `auth.uid()`) | Yes (`owner_verification_methods`) |

---

## 4. SQL Implementation & Applied Migrations Summary

All **16 migrations** are versioned in `supabase/migrations/` and applied live on Supabase (`sarlozgvoktmwrksxnst`):

| # | Migration File | Key Structural Changes |
|---|---|---|
| 0001 | `202611260001_initial_schema.sql` | Initial core tables (`owner_profiles`, `staff_members`, `custom_orders`, `order_size_items`, `order_fulfillment_checklists`, `inventory_items`, `payment_verification_links`, `payment_proof_submissions`, `sales_logbook`, `notifications`, `audit_logs`) |
| 0002 | `202611260002_indexes_and_rls.sql` | Primary indexes, `auth.uid()` RLS policies, Storage buckets |
| 0003 | `202611260003_functions_and_rpcs.sql` | Transactional payment, checklist, and immutability triggers/RPCs |
| 0004–0007 | `...0004` through `...0007` | `customers`, `inventory_movements`, `staff_attendance_records`, `staff_salary_records`, `staff_salary_payments`, `owner_profiles` 2FA/avatar fields |
| 0008–0009 | `...0008` & `...0009` | `SET search_path = public` hardening, FK covering indexes, RLS `(SELECT auth.uid())` initplan tuning |
| 0010 | `202612030010_staff_overtime_profiles_and_payroll.sql` | `staff_overtime_records` (`₱100/hr`), age/address fields, weekly payroll RPC |
| 0011 | `202612030011_sales_category_payment_sync_and_verification_methods.sql` | `sales_category`, `owner_verification_methods` (3-email/3-phone cap trigger), atomic order balance sync |
| 0012–0013 | `...0012` & `...0013` | `auth_rate_limits`, `auth_handoff_requests`, `auth_email_otp_challenges` (SMTP 6-digit OTP) |
| 0014 | `202612050014_standardize_plural_table_names.sql` | Renamed `sales_logbook` → `sales_transactions` & `staff_attendance` → `staff_attendance_records` |
| 0015 | `202612080015_shared_workspace_sync_and_progressive_otp.sql` | Shared multi-account workspace (`is_authorized_store_admin()`, `get_store_workspace_owner_id()`), 16-table shared RLS, `Asia/Manila` dates, progressive OTP (`3m -> 5m -> 8m`, max 5 requests -> 10m cooldown), 15-table Realtime |
| **0016** | **[202612080016_db_integrity_hardening_and_realtime_sync.sql](../supabase/migrations/202612080016_db_integrity_hardening_and_realtime_sync.sql)** | **Auto-synced `text[]` multi-select array columns + 4 GIN indexes on `inventory_items` & `custom_orders`, progressive OTP CHECK constraints, composite Sales & OTP indexes, and added `order_size_items` & `order_fulfillment_checklists` to `supabase_realtime` (17 tables total)** |

### Migration 016 SQL Implementation (Applied Live)

```sql
-- Auto-synced multi-select arrays + GIN indexes + OTP checks + 17-table Realtime
ALTER TABLE public.inventory_items
  ADD COLUMN IF NOT EXISTS color_options text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS specification_options text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS color_options text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS design_spec_options text[] NOT NULL DEFAULT '{}'::text[];

CREATE INDEX IF NOT EXISTS idx_inventory_items_color_options_gin ON public.inventory_items USING gin (color_options);
CREATE INDEX IF NOT EXISTS idx_inventory_items_spec_options_gin  ON public.inventory_items USING gin (specification_options);
CREATE INDEX IF NOT EXISTS idx_custom_orders_color_options_gin   ON public.custom_orders USING gin (color_options);
CREATE INDEX IF NOT EXISTS idx_custom_orders_design_spec_options_gin ON public.custom_orders USING gin (design_spec_options);
CREATE INDEX IF NOT EXISTS idx_sales_transactions_owner_category_date ON public.sales_transactions (owner_id, sales_category, transaction_date DESC);
CREATE INDEX IF NOT EXISTS idx_auth_email_otp_email_purpose_created   ON public.auth_email_otp_challenges (email_hash, purpose, created_at DESC);

ALTER TABLE public.auth_email_otp_challenges
  ADD CONSTRAINT chk_auth_otp_progressive_expiry CHECK (request_sequence >= 1 AND expiry_minutes IN (3, 5, 8));
ALTER TABLE public.auth_rate_limits
  ADD CONSTRAINT chk_auth_rate_limits_otp_request_count CHECK (otp_request_count >= 0);

ALTER PUBLICATION supabase_realtime ADD TABLE public.order_size_items;
ALTER PUBLICATION supabase_realtime ADD TABLE public.order_fulfillment_checklists;
```

> [!TIP]
> **Optional DBA Maintenance SQL (Destructive Operations Left for Manual Execution):**
> Our live database audit identified two minor pre-existing cleanup items intentionally left untouched by automated non-destructive migrations:
> 1. Remove duplicate index `idx_customers_owner_lower_name` on `public.customers` (identical to `idx_customers_owner_name`):
>    `DROP INDEX IF EXISTS public.idx_customers_owner_lower_name;`
> 2. Update `public.reset_owner_store_data()` so line 15 references `public.sales_transactions` (renamed in Migration `014`) instead of the legacy `public.sales_logbook`, and resolves `public.get_store_workspace_owner_id()`.

---

## 5. Live Database Audit & Integrity Testing Report

Executed directly against live Supabase PostgreSQL (`sarlozgvoktmwrksxnst`) after Migration `016`:

| Test Category | Test Case & Assertion | Live Result | Status |
|---|---|---|---|
| **Multi-Select Parsing** | `parse_multiselect_text_array('Red / Black / Gold / red / Neon Lime')` deduplicates case-insensitively | `["Red","Black","Gold","Neon Lime"]` | **PASS** |
| **Multi-Select Specs** | `parse_multiselect_text_array('V-Neck, Round Neck, Polo Collar, Chest Crest, Back Print, Custom Sleeve Trim')` | All 6 specs preserved | **PASS** |
| **Existing Row Backfill** | Existing `custom_orders` (`1001`–`1005`) & `inventory_items` (`INV-C-1001`) backfilled into `text[]` arrays | `yellow / purple` → `["yellow","purple"]` | **PASS** |
| **Order Balance Reconciliation** | Count rows where `remaining_balance <> GREATEST(0, total_amount - amount_paid)` | `0` mismatches across 5 orders | **PASS** |
| **Size Breakdown Integrity** | Count orders where `total_qty <> SUM(order_size_items.quantity)` | `0` mismatches across 30 size rows | **PASS** |
| **Checklist 1:1 Integrity** | Count orders missing an `order_fulfillment_checklists` row | `0` missing checklists | **PASS** |
| **Payroll & OT Formulas** | Salary balance & overtime (`hours × ₱100`) mismatch count | `0` salary & `0` OT mismatches | **PASS** |
| **Cross-Account Workspace** | Single canonical `owner_id` across `customers`, `custom_orders`, `staff_members`, `sales_transactions` | `single_workspace_owner_ok = true` | **PASS** |
| **Realtime Publication** | `supabase_realtime` covers all operational tables incl. `order_size_items` & `order_fulfillment_checklists` | `17` tables published (`true`) | **PASS** |
| **CHECK Constraint (OTP)** | Reject `INSERT` with invalid `expiry_minutes = 99` via `chk_auth_otp_progressive_expiry` | Rejected (`check_violation`) | **PASS** |
| **CHECK Constraint (Stock)** | Reject `INSERT` into `inventory_items` with `qty = -5` | Rejected (`check_violation`) | **PASS** |
| **FK Referential Integrity** | Reject orphan `order_size_items` insert with nonexistent `order_id` | Rejected (`foreign_key_violation`) | **PASS** |
| **Audit Immutability** | Reject `UPDATE` on `audit_logs` via `trg_audit_logs_immutable` | Rejected (`Audit logs are immutable`) | **PASS** |
| **Atomic Trigger & Rollback** | Insert synthetic product + custom order → verify auto-populated `text[]` arrays, `remaining_balance = 5000`, `Partially Paid`, auto-checklist → forced `ROLLBACK` → verify `0` rows persisted | All assertions matched; `0` residual rows | **PASS** |
| **Security Advisors** | Supabase `get_advisors(security)` | `0` ERROR findings; 22/22 tables RLS enabled | **PASS** |

---

## 6. Complete Live Database Schema Documentation (22 Tables / 371 Columns)

Every table and column below is extracted directly from live PostgreSQL `information_schema.columns` and `pg_constraint` after Migration `016`.

### `public.owner_profiles` (21 columns | 2 indexes)

Authenticated owner/manager profile, role, avatar configuration, theme, store payment link defaults, and 2FA contact preferences. Linked 1:1 with Supabase auth.users.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | REFERENCES `auth.users(id)` ON DELETE CASCADE | NOT NULL | Unique UUID primary key. |
| `owner_name` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'JM Maker Owner/Manager', CHECK (1) | Owner name field for owner_profiles. |
| `email` | `TEXT` | â€” | â€” | NOT NULL, UNIQUE, CHECK (1) | Email field for owner_profiles. |
| `role` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'owner_manager', CHECK (1) | Role field for owner_profiles. |
| `theme_preference` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'light', CHECK (1) | Theme preference field for owner_profiles. |
| `avatar_mode` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'upload', CHECK (1) | Avatar mode field for owner_profiles. |
| `avatar_url` | `TEXT` | â€” | â€” | NULLABLE | Avatar url field for owner_profiles. |
| `avatar_bg_color` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '#fee2e2' | Avatar bg color field for owner_profiles. |
| `avatar_skin_color` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '#e0ac69' | Avatar skin color field for owner_profiles. |
| `avatar_hair_style` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'fade', CHECK (1) | Avatar hair style field for owner_profiles. |
| `avatar_hair_color` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '#18181b' | Avatar hair color field for owner_profiles. |
| `avatar_jersey_color` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '#c62828' | Avatar jersey color field for owner_profiles. |
| `avatar_accessory` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'none', CHECK (1) | Avatar accessory field for owner_profiles. |
| `last_backup_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Last backup at field for owner_profiles. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `store_payment_link` | `TEXT` | â€” | â€” | NULLABLE | Store payment link field for owner_profiles. |
| `store_payment_link_label` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Official JM Maker Customer Payment Link' | Store payment link label field for owner_profiles. |
| `mobile_number` | `TEXT` | â€” | â€” | CHECK (1) | Mobile number field for owner_profiles. |
| `preferred_2fa_method` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'gmail', CHECK (1) | Preferred 2fa method field for owner_profiles. |
| `two_factor_enabled` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT true | Two factor enabled field for owner_profiles. |

### `public.owner_verification_methods` (17 columns | 3 indexes)

Multi-contact owner security methods (strictly capped at max 3 Gmail addresses and max 3 PH mobile numbers via trigger), supporting OTP verification & primary designation.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, method_type, normalized_value) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `method_type` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, method_type, normalized_value), CHECK (1) | Method type field for owner_verification_methods. |
| `contact_value` | `TEXT` | â€” | â€” | NOT NULL | Contact value field for owner_verification_methods. |
| `normalized_value` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, method_type, normalized_value) | Normalized value field for owner_verification_methods. |
| `label` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Label field for owner_verification_methods. |
| `is_verified` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Indicates whether this owner email or mobile contact has completed verification. |
| `is_primary` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Is primary field for owner_verification_methods. |
| `verified_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Verified at field for owner_verification_methods. |
| `verification_code_hash` | `TEXT` | â€” | â€” | NULLABLE | Verification code hash field for owner_verification_methods. |
| `verification_expires_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Verification expires at field for owner_verification_methods. |
| `verification_attempts` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Verification attempts field for owner_verification_methods. |
| `last_sent_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Last sent at field for owner_verification_methods. |
| `send_window_started_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Send window started at field for owner_verification_methods. |
| `send_window_count` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Send window count field for owner_verification_methods. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.auth_email_otp_challenges` (15 columns | 4 indexes)

Server-only hashed 6-digit SMTP OTP challenges supporting progressive expiry (3m -> 5m -> 8m), request sequencing, superseding prior codes, and attempt limits.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `email_hash` | `TEXT` | â€” | â€” | NOT NULL | Email hash field for auth_email_otp_challenges. |
| `user_id` | `UUID` | â€” | â€” | NULLABLE | User id field for auth_email_otp_challenges. |
| `purpose` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Purpose field for auth_email_otp_challenges. |
| `otp_salt` | `TEXT` | â€” | â€” | NOT NULL | Otp salt field for auth_email_otp_challenges. |
| `otp_hash` | `TEXT` | â€” | â€” | NOT NULL | Otp hash field for auth_email_otp_challenges. |
| `expires_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL | Expires at field for auth_email_otp_challenges. |
| `failed_attempts` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Failed attempts field for auth_email_otp_challenges. |
| `max_attempts` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 5, CHECK (1) | Max attempts field for auth_email_otp_challenges. |
| `consumed_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Consumed at field for auth_email_otp_challenges. |
| `delivery_status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'pending', CHECK (1) | Delivery status field for auth_email_otp_challenges. |
| `delivery_error_code` | `TEXT` | â€” | â€” | NULLABLE | Delivery error code field for auth_email_otp_challenges. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `request_sequence` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 1, CHECK (1) | 1-based OTP request index within active window (1..5). |
| `expiry_minutes` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 3, CHECK (1) | Progressive server-enforced OTP lifetime in minutes (3, 5, or 8). |

### `public.auth_rate_limits` (13 columns | 3 indexes)

Server-only persistent OTP window counters (max 5 requests -> 10-minute cooldown) and progressive failed-attempt lockout timers (1m -> 5m -> 10m -> 15m -> 30m cap).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `identifier_hash` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (identifier_hash, scope) | Identifier hash field for auth_rate_limits. |
| `scope` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (identifier_hash, scope) | Scope field for auth_rate_limits. |
| `last_sent_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Last sent at field for auth_rate_limits. |
| `resend_available_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Resend available at field for auth_rate_limits. |
| `failed_attempts` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Failed attempts field for auth_rate_limits. |
| `lockout_level` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Lockout level field for auth_rate_limits. |
| `locked_until` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Locked until field for auth_rate_limits. |
| `last_failed_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Last failed at field for auth_rate_limits. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `otp_request_count` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (2) | Count of OTP requests sent in current window (triggers 10-min cooldown at 5). |
| `otp_window_started_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Timestamp when current OTP request window began. |

### `public.auth_handoff_requests` (13 columns | 3 indexes)

Legacy cross-device auth handoff table retained for backwards compatibility (0 active rows; superseded by direct 6-digit Gmail SMTP OTP).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `email_hash` | `TEXT` | â€” | â€” | NOT NULL | Email hash field for auth_handoff_requests. |
| `device_nonce_hash` | `TEXT` | â€” | â€” | NOT NULL | Device nonce hash field for auth_handoff_requests. |
| `flow_type` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'login_handoff' | Flow type field for auth_handoff_requests. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'pending', CHECK (1) | Status field for auth_handoff_requests. |
| `pairing_code_hash` | `TEXT` | â€” | â€” | NULLABLE | Pairing code hash field for auth_handoff_requests. |
| `pairing_expires_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Pairing expires at field for auth_handoff_requests. |
| `pairing_attempts` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Pairing attempts field for auth_handoff_requests. |
| `approved_by_user_id` | `UUID` | â€” | â€” | NULLABLE | Approved by user id field for auth_handoff_requests. |
| `approved_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Approved at field for auth_handoff_requests. |
| `consumed_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Consumed at field for auth_handoff_requests. |
| `expires_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT (now() + '00:15:00') | Expires at field for auth_handoff_requests. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |

### `public.customers` (10 columns | 4 indexes)

Normalized customer directory storing full name, Philippine mobile number, team/organization, email, and notes for repeatable order tracking.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, customer_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `customer_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, customer_code), CHECK (1) | Customer code field for customers. |
| `full_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Full name field for customers. |
| `contact_number` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Contact number field for customers. |
| `email` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Email field for customers. |
| `organization` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Organization field for customers. |
| `notes` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Notes field for customers. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.custom_orders` (31 columns | 9 indexes)

Core custom jersey orders including customer link, package type, multi-select colorway (text + GIN-indexed text[]), multi-select design specs (text + GIN-indexed text[]), pricing, verified paid amount, live remaining balance, payment status, fulfillment stage, and edit audit history.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, order_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `order_code` | `VARCHAR` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, order_code), CHECK (1) | Order code field for custom_orders. |
| `client_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Client name field for custom_orders. |
| `sublimation_type` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Sublimation type field for custom_orders. |
| `colorway` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Standard Colorway' | Human-readable multi-select jersey colors for custom order (e.g., 'Navy Blue / Gold'). |
| `printing_option` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Full Sublimation' | Printing option field for custom_orders. |
| `unit_price` | `NUMERIC(10,2)` | â€” | â€” | NOT NULL, CHECK (1) | Unit price field for custom_orders. |
| `total_qty` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Total qty field for custom_orders. |
| `total_amount` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (2) | Total amount field for custom_orders. |
| `amount_paid` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (2) | Amount paid field for custom_orders. |
| `stage` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Order Received', CHECK (2) | Stage field for custom_orders. |
| `specs_verified` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Specs verified field for custom_orders. |
| `jersey_template_url` | `TEXT` | â€” | â€” | NULLABLE | Jersey template url field for custom_orders. |
| `jersey_template_name` | `TEXT` | â€” | â€” | NULLABLE | Jersey template name field for custom_orders. |
| `order_date` | `DATE` | â€” | â€” | NOT NULL, DEFAULT CURRENT_DATE | Order date field for custom_orders. |
| `fulfilled_at` | `TIMESTAMPTZ` | â€” | â€” | CHECK (1) | Fulfilled at field for custom_orders. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `client_contact` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Client contact field for custom_orders. |
| `discount_amount` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Discount amount field for custom_orders. |
| `assigned_staff_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE SET NULL | NULLABLE | Assigned staff id field for custom_orders. |
| `customer_id` | `UUID` | â€” | REFERENCES `customers(id)` ON DELETE SET NULL | NULLABLE | Customer id field for custom_orders. |
| `design_details` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Human-readable multi-select design specs (e.g., 'V-Neck, Chest Crest, Back Print'). |
| `order_notes` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Order notes field for custom_orders. |
| `fulfillment_edit_history` | `JSONB` | â€” | â€” | NOT NULL, DEFAULT '[]' | Fulfillment edit history field for custom_orders. |
| `remaining_balance` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Computed outstanding balance = MAX(0, total - verified paid). |
| `payment_status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Unpaid', CHECK (1) | Computed payment state: Unpaid, Partially Paid, or Fully Paid. |
| `team_name` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Team name field for custom_orders. |
| `color_options` | `TEXT[]` | â€” | â€” | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL text[] array of selected/custom colors (GIN indexed). |
| `design_spec_options` | `TEXT[]` | â€” | â€” | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL text[] array of design specifications (GIN indexed). |

### `public.order_size_items` (8 columns | 3 indexes)

Normalized per-order jersey size breakdown (XS, S, M, L, XL, XXL) enforcing 1 row per size per order via UNIQUE (order_id, size_code).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (order_id, size_code) | Order id field for order_size_items. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace or personal owner UUID referencing owner_profiles(id). |
| `size_code` | `VARCHAR` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (order_id, size_code), CHECK (1) | Size code field for order_size_items. |
| `quantity` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Quantity field for order_size_items. |
| `surcharge_per_piece` | `NUMERIC(10,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Surcharge per piece field for order_size_items. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.order_fulfillment_checklists` (8 columns | 2 indexes)

1:1 fulfillment step checkpoints auto-created via trigger for every custom order (order_reviewed, design_prepared, items_produced, quantities_verified, quality_checked).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `order_id` | `UUID` | **PK** | REFERENCES `custom_orders(id)` ON DELETE CASCADE | NOT NULL | Order id field for order_fulfillment_checklists. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace or personal owner UUID referencing owner_profiles(id). |
| `order_reviewed` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Order reviewed field for order_fulfillment_checklists. |
| `design_prepared` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Design prepared field for order_fulfillment_checklists. |
| `items_produced` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Items produced field for order_fulfillment_checklists. |
| `quantities_verified` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Quantities verified field for order_fulfillment_checklists. |
| `quality_checked` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Quality checked field for order_fulfillment_checklists. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.inventory_items` (19 columns | 6 indexes)

Finished goods stock apparel and completed custom order pickup batches, storing multi-select color_info/color_options[], product_description/specification_options[], pricing, quantities, low-stock threshold, and stock status.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, sku_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `sku_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, sku_code), CHECK (1) | Sku code field for inventory_items. |
| `item_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Item name field for inventory_items. |
| `category` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Stock Apparel', CHECK (2) | Category field for inventory_items. |
| `linked_order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE CASCADE | CHECK (1) | Linked order id field for inventory_items. |
| `qty` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Qty field for inventory_items. |
| `unit_price` | `NUMERIC(10,2)` | â€” | â€” | NOT NULL, CHECK (1) | Unit price field for inventory_items. |
| `low_stock_threshold` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 10, CHECK (1) | Low stock threshold field for inventory_items. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'In Stock', CHECK (1) | Status field for inventory_items. |
| `image_url` | `TEXT` | â€” | â€” | NULLABLE | Image url field for inventory_items. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `product_description` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Human-readable multi-select product specifications/details. |
| `product_subcategory` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Stock Jersey' | Product subcategory field for inventory_items. |
| `size_info` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Assorted' | Size info field for inventory_items. |
| `color_info` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Standard' | Human-readable multi-select product colors (e.g., 'Red / Black / Gold'). |
| `color_options` | `TEXT[]` | â€” | â€” | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL text[] array of selected/custom colors (GIN indexed). |
| `specification_options` | `TEXT[]` | â€” | â€” | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL text[] array of product specifications (GIN indexed). |

### `public.inventory_movements` (14 columns | 5 indexes)

Chronological stock movement audit ledger recording restocks, manual adjustments, finished goods sales, and completed custom order releases.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, movement_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `inventory_item_id` | `UUID` | â€” | REFERENCES `inventory_items(id)` ON DELETE SET NULL | NULLABLE | Inventory item id field for inventory_movements. |
| `related_order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Related order id field for inventory_movements. |
| `movement_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, movement_code), CHECK (1) | Movement code field for inventory_movements. |
| `item_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Item name field for inventory_movements. |
| `movement_type` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Movement type field for inventory_movements. |
| `qty_change` | `INTEGER` | â€” | â€” | NOT NULL | Qty change field for inventory_movements. |
| `previous_qty` | `INTEGER` | â€” | â€” | NOT NULL, CHECK (1) | Previous qty field for inventory_movements. |
| `new_qty` | `INTEGER` | â€” | â€” | NOT NULL, CHECK (1) | New qty field for inventory_movements. |
| `reference_code` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Reference code field for inventory_movements. |
| `reason` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Reason field for inventory_movements. |
| `actor_name` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'JM Maker Owner/Manager' | Actor name field for inventory_movements. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |

### `public.payment_verification_links` (12 columns | 5 indexes)

Opaque tokenized customer payment URLs (buyer.html?token=...) tied to a custom order's exact outstanding balance with expiration and revocation controls.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace or personal owner UUID referencing owner_profiles(id). |
| `order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Order id field for payment_verification_links. |
| `token` | `TEXT` | â€” | â€” | NOT NULL, UNIQUE, CHECK (1) | Cryptographically random opaque URL token for buyer.html?token=... |
| `order_code` | `VARCHAR` | â€” | â€” | NOT NULL, CHECK (1) | Order code field for payment_verification_links. |
| `order_label` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Order label field for payment_verification_links. |
| `buyer_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Buyer name field for payment_verification_links. |
| `expected_amount` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, CHECK (1) | Expected amount field for payment_verification_links. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Active', CHECK (1) | Status field for payment_verification_links. |
| `expires_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, CHECK (1) | Expires at field for payment_verification_links. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now(), CHECK (1) | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.payment_proof_submissions` (25 columns | 8 indexes)

Customer-uploaded GCash/Maya/Bank payment screenshots and reference numbers awaiting owner verification (Pending Verification, Approved, or Rejected).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, submission_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `verification_link_id` | `UUID` | â€” | REFERENCES `payment_verification_links(id)` ON DELETE RESTRICT | NOT NULL | Verification link id field for payment_proof_submissions. |
| `order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Order id field for payment_proof_submissions. |
| `submission_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, submission_code), CHECK (1) | Submission code field for payment_proof_submissions. |
| `order_code` | `VARCHAR` | â€” | â€” | NOT NULL, CHECK (1) | Order code field for payment_proof_submissions. |
| `order_label` | `TEXT` | â€” | â€” | NOT NULL | Order label field for payment_proof_submissions. |
| `buyer_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Buyer name field for payment_proof_submissions. |
| `buyer_email` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Buyer email field for payment_proof_submissions. |
| `payment_method` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'GCash', CHECK (1) | Payment method field for payment_proof_submissions. |
| `reference_number` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | External GCash/Maya/Bank payment transaction reference number. |
| `amount` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, CHECK (1) | Amount field for payment_proof_submissions. |
| `payment_date` | `DATE` | â€” | â€” | NOT NULL, DEFAULT CURRENT_DATE | Payment date field for payment_proof_submissions. |
| `proof_image_url` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Proof image url field for payment_proof_submissions. |
| `proof_file_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Proof file name field for payment_proof_submissions. |
| `proof_mime_type` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Proof mime type field for payment_proof_submissions. |
| `proof_file_size_bytes` | `INTEGER` | â€” | â€” | NOT NULL, CHECK (1) | Proof file size bytes field for payment_proof_submissions. |
| `buyer_notes` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Buyer notes field for payment_proof_submissions. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Pending Verification', CHECK (3) | Status field for payment_proof_submissions. |
| `rejection_reason` | `TEXT` | â€” | â€” | CHECK (1) | Rejection reason field for payment_proof_submissions. |
| `verified_by_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE SET NULL | NULLABLE | Verified by id field for payment_proof_submissions. |
| `verified_by_name` | `TEXT` | â€” | â€” | NULLABLE | Verified by name field for payment_proof_submissions. |
| `submitted_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | Submitted at field for payment_proof_submissions. |
| `verified_at` | `TIMESTAMPTZ` | â€” | â€” | CHECK (1) | Verified at field for payment_proof_submissions. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.sales_transactions` (26 columns | 9 indexes)

Authoritative verified revenue ledger for both Custom Orders (downpayments, partial payments, balance settlements, full payments) and Finished Goods walk-in stock sales.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, log_no) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Order id field for sales_transactions. |
| `inventory_item_id` | `UUID` | â€” | REFERENCES `inventory_items(id)` ON DELETE SET NULL | NULLABLE | Inventory item id field for sales_transactions. |
| `payment_proof_id` | `UUID` | â€” | REFERENCES `payment_proof_submissions(id)` ON DELETE SET NULL | UNIQUE | Payment proof id field for sales_transactions. |
| `log_no` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, log_no), CHECK (1) | Log no field for sales_transactions. |
| `or_number` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Or number field for sales_transactions. |
| `order_reference` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Order reference field for sales_transactions. |
| `transaction_date` | `DATE` | â€” | â€” | NOT NULL, DEFAULT CURRENT_DATE | Transaction date field for sales_transactions. |
| `recorded_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | Recorded at field for sales_transactions. |
| `client_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Client name field for sales_transactions. |
| `particulars` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Particulars field for sales_transactions. |
| `qty` | `INTEGER` | â€” | â€” | NOT NULL, CHECK (1) | Qty field for sales_transactions. |
| `unit_price` | `NUMERIC(10,2)` | â€” | â€” | NOT NULL, CHECK (1) | Unit price field for sales_transactions. |
| `payment_type` | `TEXT` | â€” | â€” | NOT NULL, CHECK (2) | Payment type field for sales_transactions. |
| `payment_method` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Cash', CHECK (1) | Payment method field for sales_transactions. |
| `reference_number` | `TEXT` | â€” | â€” | NULLABLE | External GCash/Maya/Bank payment transaction reference number. |
| `payment_proof_image_url` | `TEXT` | â€” | â€” | NULLABLE | Payment proof image url field for sales_transactions. |
| `amount_paid` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, CHECK (1) | Amount paid field for sales_transactions. |
| `balance_remaining` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Balance remaining field for sales_transactions. |
| `remarks` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Remarks field for sales_transactions. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `customer_id` | `UUID` | â€” | REFERENCES `customers(id)` ON DELETE SET NULL | NULLABLE | Customer id field for sales_transactions. |
| `sales_category` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'custom_orders', CHECK (1) | Transaction classification: custom_orders or finished_goods. |
| `is_verified` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT true | Indicates whether payment has been verified and counts toward official revenue. |
| `verified_at` | `TIMESTAMPTZ` | â€” | â€” | DEFAULT now() | Verified at field for sales_transactions. |

### `public.staff_members` (26 columns | 5 indexes)

Staff directory with staff code, role/position, age, PH contact number, complete address, shift schedule, pay basis (Daily Rate / Fixed Weekly / Hourly Rate), salary rate, and active/inactive status.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `auth_user_id` | `UUID` | â€” | REFERENCES `auth.users(id)` ON DELETE SET NULL | UNIQUE | Auth user id field for staff_members. |
| `staff_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_code), CHECK (1) | Staff code field for staff_members. |
| `full_name` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Full name field for staff_members. |
| `email` | `TEXT` | â€” | â€” | NULLABLE | Email field for staff_members. |
| `contact_number` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Contact number field for staff_members. |
| `position_title` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Position title field for staff_members. |
| `role_level` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'staff', CHECK (1) | Role level field for staff_members. |
| `availability_status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'On Duty', CHECK (1) | Availability status field for staff_members. |
| `account_status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Active', CHECK (1) | Account status field for staff_members. |
| `shift_schedule` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Monâ€“Sat 8:00 AM â€“ 5:00 PM' | Shift schedule field for staff_members. |
| `perm_pos` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT true | Perm pos field for staff_members. |
| `perm_orders` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT true | Perm orders field for staff_members. |
| `perm_inventory` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT true | Perm inventory field for staff_members. |
| `perm_payments` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Perm payments field for staff_members. |
| `perm_reports` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Perm reports field for staff_members. |
| `last_login_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Last login at field for staff_members. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `salary_rate` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Salary rate field for staff_members. |
| `salary_period` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Daily', CHECK (1) | Salary period field for staff_members. |
| `age` | `INTEGER` | â€” | â€” | CHECK (1) | Age field for staff_members. |
| `address` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Address field for staff_members. |
| `registered_date` | `DATE` | â€” | â€” | NOT NULL, DEFAULT CURRENT_DATE | Registered date field for staff_members. |
| `pay_basis` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Daily Rate', CHECK (1) | Pay basis field for staff_members. |

### `public.staff_attendance_records` (10 columns | 4 indexes)

Daily staff attendance log (Present, Late, Half Day, Absent, On Leave) with time in/out and remarks, constrained to one entry per staff member per date.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, attendance_date) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, attendance_date) | Staff member id field for staff_attendance_records. |
| `attendance_date` | `DATE` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, attendance_date), DEFAULT CURRENT_DATE | Attendance date field for staff_attendance_records. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Status field for staff_attendance_records. |
| `time_in` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Time in field for staff_attendance_records. |
| `time_out` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Time out field for staff_attendance_records. |
| `remarks` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Remarks field for staff_attendance_records. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.staff_overtime_records` (17 columns | 8 indexes)

Owner-approved overtime entries calculated strictly at P100.00/hr via trigger, linked optionally to attendance and payroll records with approval audit history.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, overtime_date) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, overtime_date) | Staff member id field for staff_overtime_records. |
| `attendance_id` | `UUID` | â€” | REFERENCES `staff_attendance_records(id)` ON DELETE SET NULL | NULLABLE | Attendance id field for staff_overtime_records. |
| `salary_record_id` | `UUID` | â€” | REFERENCES `staff_salary_records(id)` ON DELETE SET NULL | NULLABLE | Salary record id field for staff_overtime_records. |
| `overtime_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, overtime_code) | Overtime code field for staff_overtime_records. |
| `overtime_date` | `DATE` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, staff_member_id, overtime_date) | Overtime date field for staff_overtime_records. |
| `overtime_hours` | `NUMERIC(6,2)` | â€” | â€” | NOT NULL, CHECK (1) | Overtime hours field for staff_overtime_records. |
| `hourly_rate` | `NUMERIC(10,2)` | â€” | â€” | NOT NULL, DEFAULT 100.00, CHECK (1) | Hourly rate field for staff_overtime_records. |
| `overtime_pay` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Computed overtime pay = overtime_hours * hourly_rate (P100/hr). |
| `approval_status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Pending', CHECK (1) | Approval status field for staff_overtime_records. |
| `approved_by_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE SET NULL | NULLABLE | Approved by id field for staff_overtime_records. |
| `approved_at` | `TIMESTAMPTZ` | â€” | â€” | NULLABLE | Approved at field for staff_overtime_records. |
| `reason` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Reason field for staff_overtime_records. |
| `edit_history` | `JSONB` | â€” | â€” | NOT NULL, DEFAULT '[]' | Edit history field for staff_overtime_records. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.staff_salary_records` (29 columns | 7 indexes)

Weekly and period payroll records storing regular pay, approved overtime pay, adjustments, total earned, total paid, remaining balance, attribution month, and finalization lock.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, record_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE CASCADE | NOT NULL | Staff member id field for staff_salary_records. |
| `record_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, record_code) | Record code field for staff_salary_records. |
| `salary_rate` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Salary rate field for staff_salary_records. |
| `salary_period` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Daily', CHECK (1) | Salary period field for staff_salary_records. |
| `period_label` | `TEXT` | â€” | â€” | NOT NULL | Period label field for staff_salary_records. |
| `units_worked` | `NUMERIC(8,2)` | â€” | â€” | NOT NULL, DEFAULT 1, CHECK (1) | Units worked field for staff_salary_records. |
| `total_earned` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (2) | Total earned field for staff_salary_records. |
| `amount_paid` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (2) | Amount paid field for staff_salary_records. |
| `remaining_balance` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Computed outstanding balance = MAX(0, total - verified paid). |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Unpaid', CHECK (1) | Status field for staff_salary_records. |
| `last_payment_date` | `DATE` | â€” | â€” | NULLABLE | Last payment date field for staff_salary_records. |
| `notes` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Notes field for staff_salary_records. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |
| `period_start` | `DATE` | â€” | â€” | NULLABLE | Period start field for staff_salary_records. |
| `period_end` | `DATE` | â€” | â€” | NULLABLE | Period end field for staff_salary_records. |
| `attribution_month` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT to_char((CURRENT_DATE), 'YYYY-MM'), CHECK (1) | Canonical YYYY-MM payroll accounting month based on period_end. |
| `pay_basis` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Daily Rate', CHECK (1) | Pay basis field for staff_salary_records. |
| `present_days` | `NUMERIC(6,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Present days field for staff_salary_records. |
| `absent_days` | `INTEGER` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Absent days field for staff_salary_records. |
| `regular_salary` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Regular salary field for staff_salary_records. |
| `overtime_hours` | `NUMERIC(6,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Overtime hours field for staff_salary_records. |
| `overtime_pay` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Computed overtime pay = overtime_hours * hourly_rate (P100/hr). |
| `adjustments` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0 | Adjustments field for staff_salary_records. |
| `allow_paid_absence` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Allow paid absence field for staff_salary_records. |
| `is_finalized` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Is finalized field for staff_salary_records. |
| `edit_history` | `JSONB` | â€” | â€” | NOT NULL, DEFAULT '[]' | Edit history field for staff_salary_records. |

### `public.staff_salary_payments` (16 columns | 6 indexes)

Individual salary disbursement payments applied against staff_salary_records with idempotency keys to prevent duplicate payouts.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, payment_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `salary_record_id` | `UUID` | â€” | REFERENCES `staff_salary_records(id)` ON DELETE CASCADE | NOT NULL | Salary record id field for staff_salary_payments. |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE CASCADE | NOT NULL | Staff member id field for staff_salary_payments. |
| `payment_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, payment_code) | Payment code field for staff_salary_payments. |
| `salary_period` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Daily', CHECK (1) | Salary period field for staff_salary_payments. |
| `period_label` | `TEXT` | â€” | â€” | NOT NULL | Period label field for staff_salary_payments. |
| `amount_paid` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, CHECK (1) | Amount paid field for staff_salary_payments. |
| `remaining_after` | `NUMERIC(12,2)` | â€” | â€” | NOT NULL, DEFAULT 0, CHECK (1) | Remaining after field for staff_salary_payments. |
| `payment_date` | `DATE` | â€” | â€” | NOT NULL, DEFAULT CURRENT_DATE | Payment date field for staff_salary_payments. |
| `payment_method` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Cash', CHECK (1) | Payment method field for staff_salary_payments. |
| `notes` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Notes field for staff_salary_payments. |
| `recorded_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | Recorded at field for staff_salary_payments. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `reference_note` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Reference note field for staff_salary_payments. |
| `idempotency_key` | `TEXT` | â€” | â€” | NULLABLE | Idempotency key field for staff_salary_payments. |

### `public.staff_tasks` (15 columns | 6 indexes)

Schema-supported staff production task table linked to staff_members, custom_orders, and inventory_items (currently 0 rows; preserved in schema & sync for future workflow assignment).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, task_code) | Workspace or personal owner UUID referencing owner_profiles(id). |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE CASCADE | NOT NULL | Staff member id field for staff_tasks. |
| `linked_order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Linked order id field for staff_tasks. |
| `linked_inventory_item_id` | `UUID` | â€” | REFERENCES `inventory_items(id)` ON DELETE SET NULL | NULLABLE | Linked inventory item id field for staff_tasks. |
| `task_code` | `TEXT` | â€” | â€” | NOT NULL, COMPOSITE UNIQUE (owner_id, task_code), CHECK (1) | Task code field for staff_tasks. |
| `title` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Title field for staff_tasks. |
| `description` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Description field for staff_tasks. |
| `task_type` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Order Production', CHECK (1) | Task type field for staff_tasks. |
| `priority` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Normal', CHECK (1) | Priority field for staff_tasks. |
| `status` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'Pending', CHECK (2) | Status field for staff_tasks. |
| `due_date` | `DATE` | â€” | â€” | NULLABLE | Due date field for staff_tasks. |
| `completed_at` | `TIMESTAMPTZ` | â€” | â€” | CHECK (1) | Completed at field for staff_tasks. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `updated_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp automatically updated on modification via set_updated_at() trigger. |

### `public.notifications` (12 columns | 6 indexes)

System alert center storing unread/read notifications for new orders, payment proof submissions, verified payments, fulfillment milestones, and low/out-of-stock warnings.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace or personal owner UUID referencing owner_profiles(id). |
| `linked_order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Linked order id field for notifications. |
| `linked_inventory_item_id` | `UUID` | â€” | REFERENCES `inventory_items(id)` ON DELETE SET NULL | NULLABLE | Linked inventory item id field for notifications. |
| `linked_payment_proof_id` | `UUID` | â€” | REFERENCES `payment_proof_submissions(id)` ON DELETE SET NULL | NULLABLE | Linked payment proof id field for notifications. |
| `title` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Title field for notifications. |
| `message` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Message field for notifications. |
| `category` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Category field for notifications. |
| `severity` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'info', CHECK (1) | Severity field for notifications. |
| `is_read` | `BOOLEAN` | â€” | â€” | NOT NULL, DEFAULT false | Is read field for notifications. |
| `target_page` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Target page field for notifications. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |

### `public.audit_logs` (14 columns | 6 indexes)

Append-only immutable system activity log protected by trg_audit_logs_immutable (blocks UPDATE and DELETE except during explicit store reset).

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | â€” | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | â€” | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace or personal owner UUID referencing owner_profiles(id). |
| `related_order_id` | `UUID` | â€” | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Related order id field for audit_logs. |
| `module` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Module field for audit_logs. |
| `action` | `TEXT` | â€” | â€” | NOT NULL, CHECK (1) | Action field for audit_logs. |
| `created_at` | `TIMESTAMPTZ` | â€” | â€” | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |
| `staff_member_id` | `UUID` | â€” | REFERENCES `staff_members(id)` ON DELETE SET NULL | NULLABLE | Staff member id field for audit_logs. |
| `related_task_id` | `UUID` | â€” | REFERENCES `staff_tasks(id)` ON DELETE SET NULL | NULLABLE | Related task id field for audit_logs. |
| `actor_name` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'JM Maker Owner/Manager' | Actor name field for audit_logs. |
| `actor_role` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'owner_manager' | Actor role field for audit_logs. |
| `action_type` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT 'system', CHECK (1) | Action type field for audit_logs. |
| `record_affected` | `TEXT` | â€” | â€” | NOT NULL, DEFAULT '' | Record affected field for audit_logs. |
| `previous_value` | `TEXT` | â€” | â€” | NULLABLE | Previous value field for audit_logs. |
| `updated_value` | `TEXT` | â€” | â€” | NULLABLE | Updated value field for audit_logs. |


