# JM Maker Sportswear Management System — Database Implementation, ERD & Schema Documentation

> [!NOTE]
> Grounded 100% in the **live production Supabase PostgreSQL database** (`sarlozgvoktmwrksxnst`, PostgreSQL 17, Migrations `0001`–`0020` applied): **23 `public` tables** (+ `auth.users`), **2 views** (`v_monthly_sales_summary`, `v_staff_monthly_salary_summary`), **367 columns**, **225 constraints**, **114 indexes** (including 5 GIN indexes for multi-select arrays), **46 SQL functions/RPCs**, **31 triggers**, **100% RLS enabled (23/23)**, and **18 operational tables in `supabase_realtime`**.

---

## 1. Updated Entity Relationship Diagram (ERD)

All **23 live `public` tables** and Supabase `auth.users`, showing Primary Keys (`PK`), Foreign Keys (`FK`), Unique Keys (`UK`), key data types, and exact cardinality (`||--||` 1:1, `||--o{` 1:N optional, `|o--o{` optional parent to many children). Obsolete 0-row tables (`auth_handoff_requests` and `staff_tasks`) and obsolete view `v_staff_performance_summary` were safely removed in Migration `0018` after explicit owner approval.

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

    app_security_settings {
        uuid owner_id PK,FK
        int max_concurrent_sessions
        int session_inactivity_minutes
        timestamptz updated_at
    }

    active_user_sessions {
        uuid id PK
        uuid workspace_owner_id FK
        uuid auth_user_id FK
        text user_email
        text user_display_name
        text session_key UK
        text device_label
        timestamptz last_heartbeat_at
        timestamptz expires_at
        timestamptz revoked_at
        text revoked_reason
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
        text size_info
        text_arr size_options
        text color_info
        text_arr color_options
        text product_description
        text_arr specification_options
        int qty
        numeric unit_price
        int low_stock_threshold
        text status
    }

    inventory_item_sizes {
        uuid id PK
        uuid owner_id FK
        uuid inventory_item_id FK
        text size_code UK
        int qty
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
        text idempotency_key UK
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
        text module
        text action
        text action_type
    }

    %% AUTH, CONCURRENT SESSIONS & OWNERSHIP RELATIONSHIPS
    auth_users ||--|| owner_profiles : "1:1 profile (CASCADE)"
    auth_users |o--o| staff_members : "0..1 future staff login (SET NULL)"
    auth_users ||--o{ active_user_sessions : "1:N active browser slots (CASCADE)"
    owner_profiles ||--|| app_security_settings : "1:1 session policy (CASCADE)"
    owner_profiles ||--o{ active_user_sessions : "workspace active slots (CASCADE)"
    owner_profiles ||--o{ owner_verification_methods : "1:N max 3 emails + 3 phones (CASCADE)"
    owner_profiles ||--o{ customers : "owns workspace (CASCADE)"
    owner_profiles ||--o{ custom_orders : "owns workspace (CASCADE)"
    owner_profiles ||--o{ inventory_items : "owns workspace (CASCADE)"
    owner_profiles ||--o{ inventory_item_sizes : "owns workspace (CASCADE)"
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

    %% PAYMENTS, FINISHED GOODS SIZES & VERIFIED SALES
    custom_orders |o--o{ payment_verification_links : "1:N tokenized links (SET NULL)"
    payment_verification_links ||--o{ payment_proof_submissions : "1:N buyer proofs (RESTRICT)"
    custom_orders |o--o{ payment_proof_submissions : "1:N order proofs (SET NULL)"
    owner_profiles |o--o{ payment_proof_submissions : "1:N verified_by (SET NULL)"
    payment_proof_submissions |o--o| sales_transactions : "1:1 idempotent ledger entry (SET NULL)"
    custom_orders |o--o{ sales_transactions : "1:N installments & settlements (SET NULL)"
    inventory_items ||--o{ inventory_item_sizes : "1:N per-size stock XS-XXL (CASCADE)"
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

    %% ALERTS & IMMUTABLE AUDIT
    custom_orders |o--o{ notifications : "1:N order alerts (SET NULL)"
    inventory_items |o--o{ notifications : "1:N low-stock alerts (SET NULL)"
    payment_proof_submissions |o--o{ notifications : "1:N proof alerts (SET NULL)"
    staff_members |o--o{ audit_logs : "1:N actor log (SET NULL)"
    custom_orders |o--o{ audit_logs : "1:N order log (SET NULL)"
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
7. **Concurrent Active User Session Limiting (`app_security_settings`, `active_user_sessions`)**
   - Enforces a configurable cap on simultaneous authenticated users (default `3`, configurable `1–10`) and automatic inactivity timeout (default `15 min`, configurable `2–120 min`) using transaction-scoped advisory locking (`pg_advisory_xact_lock`) inside `claim_active_session()`.
   - Multi-tab friendly: multiple tabs within the same browser profile share one opaque random `session_key` (never stores passwords, JWTs, or auth tokens) so extra tabs reuse 1 slot instead of exhausting concurrent slots.
   - Direct client `INSERT`/`UPDATE`/`DELETE` are revoked; all mutations flow exclusively through 6 `SECURITY DEFINER` RPCs (`claim_active_session`, `heartbeat_active_session`, `release_active_session`, `get_concurrent_session_status`, `update_concurrent_session_config`, `revoke_active_session_by_id`).
8. **Finished Goods Per-Size Stock Tracking (`inventory_item_sizes`)**
   - `inventory_item_sizes` mirrors `order_size_items` for Finished Goods (`UNIQUE (inventory_item_id, size_code)`), allowing independent stock quantities per size (`XS`, `S`, `M`, `L`, `XL`, `XXL`, plus custom sizes).
   - `restock_inventory_item_by_size()` atomically updates per-size counts, recomputes `inventory_items.qty` / `size_info` / `status`, enforces idempotency via `inventory_movements.idempotency_key`, and writes full stock movement and audit logs in a single transaction.
   - `record_walk_in_stock_sale(..., p_size_code)` supports size-specific deductions when selling Finished Goods.
9. **Immutable Audit Trail & Server-Only Auth Tables**
   - `audit_logs` blocks all `UPDATE` and `DELETE` operations via `trg_audit_logs_immutable`.
   - `auth_email_otp_challenges` and `auth_rate_limits` have RLS enabled with zero `anon`/`authenticated` policies; only the backend `auth-otp` Edge Function (`service_role`) and narrow `SECURITY DEFINER` RPCs can access them.

---

## 2A. Security–Functionality–Usability Triad Architectural Alignment

Per owner confirmation, the **Security–Functionality–Usability Triad** is implemented architecturally across all modules and documented here (without adding a decorative triangle widget to the UI):

| Pillar | System Implementation |
|---|---|
| **Security** | 100% RLS across all 23 `public` tables; advisory-locked concurrent active user limits (default 3, configurable); inactivity expiration & remote revocation; progressive SMTP OTP (`3m -> 5m -> 8m`, 5-request cap + 10m cooldown) & brute-force lockout; zero passwords/JWTs in session logs; immutable `audit_logs`; server-side duplicate reference & idempotency enforcement (`approve_payment_proof`, `restock_inventory_item_by_size`). |
| **Functionality** | Atomic two-step Payment Confirmation modal (`approve_payment_proof` + `revoke_payment_proof_confirmation`); unified filtered Sales History Ledger driving multi-page PDF export, multi-sheet `.xlsx` Excel export, and desktop printing from one identical source; per-size Finished Goods restocking (`inventory_item_sizes`) & size-aware walk-in sales; cross-account Realtime sync across 18 tables. |
| **Usability** | Single-row mobile header with viewport-safe (`position: fixed`) notification & profile popovers; floating fixed toast notifications always visible while scrolled; scroll-safe in-place modal pickers; inline actionable error banners inside modals with Retry / Reject shortcuts; mobile/Messenger WebView PDF download fallbacks; live auto-totaling size grids matching Custom Orders. |

---

## 3. Database Integration Report (Website Modules ↔ Database Tables)

| Website Module / File | Primary Tables Accessed | RPCs Invoked | CRUD Ops | Realtime Sync |
|---|---|---|---|---|
| **Login & Progressive OTP** (`index.html`, `loginController.ts`, `auth-otp`, `sessionLimitService.ts`) | `auth.users`, `owner_profiles`, `owner_verification_methods`, `auth_email_otp_challenges`, `auth_rate_limits`, `app_security_settings`, `active_user_sessions` | `get_auth_limit_status`, `record_verification_send_success`, `record_auth_attempt_outcome`, `find_auth_user_by_email_for_otp`, `claim_active_session` | C / R / U | N/A (Auth Flow) |
| **Main Dashboard** (`overviewModule.ts`, `dashboardController.ts`) | `sales_transactions`, `custom_orders`, `inventory_items`, `order_size_items`, `active_user_sessions` | `get_store_workspace_owner_id`, `claim_active_session`, `heartbeat_active_session`, `release_active_session` | R / Session Heartbeat | Yes (Live auto-refresh) |
| **Finished Goods Inventory** (`inventoryModule.ts`) | `inventory_items`, `inventory_item_sizes`, `inventory_movements`, `sales_transactions`, `notifications`, `audit_logs` | `restock_inventory_item_by_size`, `record_walk_in_stock_sale` | C / R / U / D | Yes (`inventory_items`, `inventory_item_sizes`, `inventory_movements`) |
| **Custom Orders & POS** (`posSpecsModule.ts`) | `customers`, `custom_orders`, `order_size_items`, `order_fulfillment_checklists`, `payment_verification_links`, `sales_transactions`, `inventory_item_sizes`, `notifications`, `audit_logs` | `record_order_payment`, `record_walk_in_stock_sale`, `recalculate_order_payment_status` | C / R / U / D | Yes (All order & payment tables) |
| **Order Fulfillment** (`fulfillmentModule.ts`) | `custom_orders`, `order_fulfillment_checklists`, `inventory_items`, `inventory_movements`, `notifications`, `audit_logs` | (Synced via `syncSystemStateToSupabase`) | R / U | Yes (`custom_orders`, `order_fulfillment_checklists`, `order_size_items`) |
| **Payment Proofs** (`paymentVerificationModule.ts`) | `payment_verification_links`, `payment_proof_submissions`, `custom_orders`, `sales_transactions`, `notifications`, `audit_logs` | `approve_payment_proof`, `reject_payment_proof`, `revoke_payment_proof_confirmation`, `revoke_payment_verification_link` | C / R / U | Yes (`payment_verification_links`, `payment_proof_submissions`, `sales_transactions`) |
| **Buyer Payment Portal** (`buyer.html`, `buyerController.ts`) | `payment_verification_links`, `payment_proof_submissions`, `sales_transactions`, `notifications` (via RPCs only) | `resolve_payment_verification_link`, `submit_tokenized_payment_proof` | R / C (Token-gated) | Triggers Owner Realtime Push |
| **Sales History Ledger** (`salesLogbookModule.ts`, `pdfExport.ts`, `excelExport.ts`) | `sales_transactions`, `custom_orders`, `customers`, `inventory_items` | — | R (Search, Filter, Print, Export PDF, Export `.xlsx`) | Yes (`sales_transactions`) |
| **Sales Reports & Backup** (`salesReportsModule.ts`) | `sales_transactions`, `owner_profiles` (+ full workspace export/restore) | `reset_owner_store_data` (repaired in Migration `0018`) | R / Export / Restore | Yes |
| **Staff Monitoring & Payroll** (`staffMonitoringModule.ts`) | `staff_members`, `staff_attendance_records`, `staff_overtime_records`, `staff_salary_records`, `staff_salary_payments`, `audit_logs` | `approve_staff_overtime`, `calculate_and_save_weekly_payroll`, `record_staff_salary_payment_v2` | C / R / U / D | Yes (All 5 staff tables synced across all accounts) |
| **Notifications & Alerts** (`notificationsModule.ts`) | `notifications` | — | R / U (Mark Read) | Yes (`notifications`) |
| **Owner Profile & Security Modal** (`avatarModal.ts`, `sessionLimitService.ts`) | `owner_profiles`, `owner_verification_methods`, `app_security_settings`, `active_user_sessions` | `add_owner_verification_method`, `update_owner_verification_method`, `initiate_verification_method_challenge`, `confirm_verification_method_challenge`, `get_concurrent_session_status`, `update_concurrent_session_config`, `revoke_active_session_by_id` | C / R / U / D | Yes (`owner_verification_methods`, `active_user_sessions`) |

---

## 4. SQL Implementation & Applied Migrations Summary

All **20 migrations** are versioned in `supabase/migrations/` and applied live on Supabase (`sarlozgvoktmwrksxnst`):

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
| 0015 | `202612080015_shared_workspace_sync_and_progressive_otp.sql` | Shared multi-account workspace (`is_authorized_store_admin()`, `get_store_workspace_owner_id()`), shared RLS, `Asia/Manila` dates, progressive OTP (`3m -> 5m -> 8m`, max 5 requests -> 10m cooldown) |
| 0016 | `202612080016_db_integrity_hardening_and_realtime_sync.sql` | Auto-synced `text[]` multi-select array columns + 4 GIN indexes on `inventory_items` & `custom_orders`, progressive OTP CHECK constraints, Realtime for `order_size_items` & `order_fulfillment_checklists` |
| 0017 | `202612090017_finish_goods_sizes_and_payment_sync.sql` | Added `inventory_items.size_options text[]` + GIN index, `revoke_payment_proof_confirmation` & `revoke_payment_verification_link` RPCs |
| **0018** | **[202612090018_sessions_size_stock_payments_and_cleanup.sql](../supabase/migrations/202612090018_sessions_size_stock_payments_and_cleanup.sql)** | **Added `app_security_settings`, `active_user_sessions` + 6 atomic session RPCs; added `inventory_item_sizes`, `inventory_movements.idempotency_key` + `restock_inventory_item_by_size()` + size-aware `record_walk_in_stock_sale()`; dropped stale `sales_logbook_payment_type_check` & upgraded `approve_payment_proof()` / `submit_tokenized_payment_proof()`; executed owner-approved cleanup dropping 0-row `auth_handoff_requests` (+ 6 RPCs), 0-row `staff_tasks` (+ `v_staff_performance_summary` + `audit_logs.related_task_id`), duplicate `idx_customers_owner_lower_name`, and repaired `reset_owner_store_data()`.** |
| **0019** | **[202612090019_fix_audit_action_types_and_restock_rpc.sql](../supabase/migrations/202612090019_fix_audit_action_types_and_restock_rpc.sql)** | **Extended `chk_audit_logs_action_type` to allow `'security'` and aligned `restock_inventory_item_by_size()` to emit `'inventory_update'`.** |
| **0020** | **[202612090020_fix_claim_active_session_found_bug.sql](../supabase/migrations/202612090020_fix_claim_active_session_found_bug.sql)** | **Replaced PL/pgSQL `FOUND` check after `SELECT count(*)` with explicit `v_has_existing` boolean in `claim_active_session()` so new sessions insert reliably and 4th simultaneous login is strictly blocked.** |

### Approved Database Audit & Safe Cleanup Summary (Migration `0018`)

- **Retained Active Tables (20 existing + 3 new = 23 `public` tables):** `owner_profiles`, `owner_verification_methods`, `auth_email_otp_challenges`, `auth_rate_limits`, `app_security_settings` *(new)*, `active_user_sessions` *(new)*, `customers`, `custom_orders`, `order_size_items`, `order_fulfillment_checklists`, `inventory_items`, `inventory_item_sizes` *(new)*, `inventory_movements`, `payment_verification_links`, `payment_proof_submissions`, `sales_transactions`, `staff_members`, `staff_attendance_records`, `staff_overtime_records`, `staff_salary_records`, `staff_salary_payments`, `notifications`, `audit_logs`.
- **Removed After Explicit Owner Approval (0 historical rows verified prior to drop):**
  1. `public.auth_handoff_requests` + 6 unused `SECURITY DEFINER` RPCs (`create_auth_handoff_request`, `poll_auth_handoff_status`, `claim_auth_handoff_on_origin`, `approve_auth_handoff_from_device`, `complete_same_device_handoff`, `cancel_auth_handoff_request`) — superseded by direct 6-digit Gmail SMTP OTP.
  2. `public.staff_tasks` + dependent view `public.v_staff_performance_summary` + NULL column `public.audit_logs.related_task_id` — 0 UI modules and 0 rows.
  3. Obsolete constraint `sales_logbook_payment_type_check` on `sales_transactions` (blocked `'Partial Payment'`) and duplicate index `idx_customers_owner_lower_name` on `customers`.
  4. Repaired `public.reset_owner_store_data()` to reference `public.sales_transactions`, `public.inventory_item_sizes`, and `public.get_store_workspace_owner_id()`.
- **Supabase-Managed Auth Tables (`auth.*`):** Completely untouched. All production business records preserved 100% intact.

---

## 5. Live Database Audit & Integrity Testing Report

Executed directly against live Supabase PostgreSQL (`sarlozgvoktmwrksxnst`) after Migrations `0018`–`0020` (all write tests wrapped in rolled-back transactions so `0` live rows were mutated):

| Test Category | Test Case & Assertion | Live Result | Status |
|---|---|---|---|
| **Concurrent Session Cap (Slots 1–3)** | `claim_active_session` admits 3 distinct browsers (`activeCount: 1 -> 2 -> 3`) | `allowed = true` for all 3 | **PASS** |
| **Multi-Tab Slot Reuse** | Same browser `session_key` opening Tab 2 calls `claim_active_session` | `reused = true`, `activeCount = 3` (no extra slot used) | **PASS** |
| **4th Simultaneous User Blocked** | 4th distinct browser calls `claim_active_session` while 3/3 active | `allowed = false`, clear limit message + security audit log | **PASS** |
| **Session Heartbeat & Release** | `heartbeat_active_session` returns `active = true`; `release_active_session` frees slot 3; 4th user then admitted | `released = 1`, 4th user `allowed = true` | **PASS** |
| **Configurable Limit Update** | `update_concurrent_session_config(2, 10)` updates workspace cap & inactivity timeout | `success = true` | **PASS** |
| **Size-Specific Restock RPC** | `restock_inventory_item_by_size` adds `{S:10, M:15, L:20, XL:5}` (`+50 pcs`) onto `Bulls` (`75 -> 125 pcs`) | `success = true`, `delta = 50`, `sizeBreakdown` persisted | **PASS** |
| **Restock Idempotency Guard** | Re-submitting same `idempotency_key` (`qa_idem_key_001`) | Blocked (`Duplicate restock prevented`) | **PASS** |
| **Payment Duplicate Ref Diagnostic** | `approve_payment_proof` on pending proof `PAY-2026-0003` (ref `2153454`) | `code = DUPLICATE_REFERENCE`, `conflictingLogNo = TXN-2026-008` | **PASS** |
| **Obsolete Object Cleanup** | Verify `auth_handoff_requests`, `staff_tasks`, `v_staff_performance_summary`, `audit_logs.related_task_id`, `sales_logbook_payment_type_check`, `idx_customers_owner_lower_name` removed | All removed; 23 active tables + 2 views intact | **PASS** |
| **Realtime Publication** | `supabase_realtime` covers all operational tables incl. `active_user_sessions` & `inventory_item_sizes` | `18` tables published (`true`) | **PASS** |
| **Audit Immutability** | Reject `UPDATE` on `audit_logs` via `trg_audit_logs_immutable` | Rejected (`Audit logs are immutable`) | **PASS** |
| **Security Advisors** | Supabase `get_advisors(security)` | `0` ERROR findings; `23/23` tables RLS enabled | **PASS** |

---

## 6. Complete Live Database Schema Documentation (23 Tables / 367 Columns)

Every table and column below mirrors live PostgreSQL `information_schema.columns` and `pg_constraint` after Migrations `0018`–`0020`.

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

### `public.app_security_settings` (4 columns | 1 index)

Workspace-level concurrent session policy controlling maximum simultaneous authenticated users (default `3`, configurable `1–10`) and inactivity auto-expiration window (default `15 min`, configurable `2–120 min`). Direct client writes are revoked; updated exclusively via `update_concurrent_session_config()`.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `owner_id` | `UUID` | **PK** | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Canonical store workspace owner UUID. |
| `max_concurrent_sessions` | `INTEGER` | — | — | NOT NULL, DEFAULT 3, CHECK (1..10) | Maximum simultaneous authenticated user sessions allowed. |
| `session_inactivity_minutes` | `INTEGER` | — | — | NOT NULL, DEFAULT 15, CHECK (2..120) | Minutes of idle inactivity before an active session slot expires automatically. |
| `updated_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | Last modified timestamp maintained by `trg_app_security_settings_updated_at`. |

### `public.active_user_sessions` (12 columns | 4 indexes)

Database-backed active authenticated user session tracker enforced atomically with `pg_advisory_xact_lock`. Stores ONLY opaque random `session_key`, display metadata, and timestamps — never passwords, JWTs, or auth tokens. Published to `supabase_realtime`.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | — | NOT NULL, DEFAULT gen_random_uuid() | Unique session slot UUID. |
| `workspace_owner_id` | `UUID` | — | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Canonical store workspace owner UUID. |
| `auth_user_id` | `UUID` | — | REFERENCES `auth.users(id)` ON DELETE CASCADE | NOT NULL | Authenticated user owning this browser session slot. |
| `user_email` | `TEXT` | — | — | NOT NULL, CHECK (length >= 3) | Display email of the signed-in owner/manager. |
| `user_display_name` | `TEXT` | — | — | NOT NULL, DEFAULT 'JM Maker Owner/Manager' | Display name of the signed-in owner/manager. |
| `session_key` | `TEXT` | — | — | NOT NULL, UNIQUE, CHECK (length >= 16) | Opaque random per-browser identifier shared across tabs of the same browser (multi-tab safe). |
| `device_label` | `TEXT` | — | — | NOT NULL, DEFAULT 'Web Browser' | Human-readable browser/device label (e.g., `Chrome on Windows`). |
| `created_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | Timestamp when the slot was claimed. |
| `last_heartbeat_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | Most recent heartbeat timestamp while user was active. |
| `expires_at` | `TIMESTAMPTZ` | — | — | NOT NULL, CHECK (`expires_at > created_at`) | Automatic server-side slot expiration timestamp. |
| `revoked_at` | `TIMESTAMPTZ` | — | — | NULLABLE | Non-null once slot is released via logout, inactivity expiry, or admin revocation. |
| `revoked_reason` | `TEXT` | — | — | NULLABLE | Reason slot closed (`logout`, `expired_inactivity`, `revoked_by_admin`). |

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

### `public.inventory_items` (20 columns | 7 indexes)

Finished goods stock apparel and completed custom order pickup batches, storing multi-select `size_info`/`size_options[]`, `color_info`/`color_options[]`, `product_description`/`specification_options[]`, pricing, total quantities, low-stock threshold, and stock status.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | — | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | — | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, sku_code) | Workspace owner UUID referencing `owner_profiles(id)`. |
| `sku_code` | `TEXT` | — | — | NOT NULL, COMPOSITE UNIQUE (owner_id, sku_code), CHECK (1) | Unique SKU code per workspace. |
| `item_name` | `TEXT` | — | — | NOT NULL, CHECK (1) | Product name. |
| `category` | `TEXT` | — | — | NOT NULL, DEFAULT 'Stock Apparel', CHECK (2) | `Stock Apparel` (Finished Goods) or `Completed Custom`. |
| `linked_order_id` | `UUID` | — | REFERENCES `custom_orders(id)` ON DELETE CASCADE | CHECK (1) | Linked custom order UUID when category is `Completed Custom`. |
| `qty` | `INTEGER` | — | — | NOT NULL, DEFAULT 0, CHECK (`qty >= 0`) | Total stock quantity across all sizes. |
| `unit_price` | `NUMERIC(10,2)` | — | — | NOT NULL, CHECK (`unit_price >= 0`) | Selling price per piece in PHP. |
| `low_stock_threshold` | `INTEGER` | — | — | NOT NULL, DEFAULT 10, CHECK (`>= 0`) | Threshold below which item status becomes `Low Stock`. |
| `status` | `TEXT` | — | — | NOT NULL, DEFAULT 'In Stock', CHECK (1) | `In Stock`, `Low Stock`, `Out of Stock`, `Pending Release`, or `Released`. |
| `image_url` | `TEXT` | — | — | NULLABLE | Product thumbnail image URL / data URI. |
| `created_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | UTC creation timestamp. |
| `updated_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | Auto-updated modification timestamp. |
| `product_description` | `TEXT` | — | — | NOT NULL, DEFAULT '' | Human-readable multi-select product specifications/details. |
| `product_subcategory` | `TEXT` | — | — | NOT NULL, DEFAULT 'Stock Jersey' | Finished-goods apparel subcategory. |
| `size_info` | `TEXT` | — | — | NOT NULL, DEFAULT 'Assorted' | Human-readable summary of available sizes (e.g., `S, M, L, XL`). |
| `size_options` | `TEXT[]` | — | — | NOT NULL, DEFAULT '{}' | Auto-synced PostgreSQL `text[]` array of sizes (GIN indexed). |
| `color_info` | `TEXT` | — | — | NOT NULL, DEFAULT 'Standard' | Human-readable multi-select product colors (e.g., `Red / Black / Gold`). |
| `color_options` | `TEXT[]` | — | — | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL `text[]` array of colors (GIN indexed). |
| `specification_options` | `TEXT[]` | — | — | NOT NULL, DEFAULT '{}' | Auto-synced deduplicated PostgreSQL `text[]` array of product specs (GIN indexed). |

### `public.inventory_item_sizes` (7 columns | 4 indexes)

Normalized per-size Finished Goods stock breakdown (`XS`, `S`, `M`, `L`, `XL`, `XXL`, and custom sizes) mirroring `order_size_items`. Updated atomically via `restock_inventory_item_by_size()` and deducted by `record_walk_in_stock_sale(..., p_size_code)`. Published to `supabase_realtime`.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | — | NOT NULL, DEFAULT gen_random_uuid() | Unique size-stock row UUID. |
| `owner_id` | `UUID` | — | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace owner UUID. |
| `inventory_item_id` | `UUID` | — | REFERENCES `inventory_items(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (`inventory_item_id`, `size_code`) | Parent Finished Goods product UUID. |
| `size_code` | `TEXT` | — | — | NOT NULL, COMPOSITE UNIQUE (`inventory_item_id`, `size_code`), CHECK (length 1..24) | Size code (e.g., `XS`, `S`, `M`, `L`, `XL`, `XXL`, `3XL`). |
| `qty` | `INTEGER` | — | — | NOT NULL, DEFAULT 0, CHECK (`qty >= 0`) | Available pieces for this specific size. |
| `created_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | UTC creation timestamp. |
| `updated_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | Auto-updated modification timestamp. |

### `public.inventory_movements` (15 columns | 6 indexes)

Chronological stock movement audit ledger recording restocks (with per-size deltas and idempotency protection), manual adjustments, finished goods sales, and completed custom order releases.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | — | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | — | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL, COMPOSITE UNIQUE (owner_id, movement_code) | Workspace owner UUID. |
| `inventory_item_id` | `UUID` | — | REFERENCES `inventory_items(id)` ON DELETE SET NULL | NULLABLE | Associated Finished Goods item UUID. |
| `related_order_id` | `UUID` | — | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Associated Custom Order UUID (when applicable). |
| `movement_code` | `TEXT` | — | — | NOT NULL, COMPOSITE UNIQUE (owner_id, movement_code), CHECK (1) | Sequential movement code (`MOV-YYYY-NNNN`). |
| `item_name` | `TEXT` | — | — | NOT NULL, CHECK (1) | Snapshot of product name at time of movement. |
| `movement_type` | `TEXT` | — | — | NOT NULL, CHECK (1) | `Initial Stock`, `Restock`, `Manual Adjustment`, `Walk-In Sale`, `Custom Completed`, or `Order Released`. |
| `qty_change` | `INTEGER` | — | — | NOT NULL | Signed piece delta (`+` restock, `-` sale/deduction). |
| `previous_qty` | `INTEGER` | — | — | NOT NULL, CHECK (`>= 0`) | Total quantity immediately before movement. |
| `new_qty` | `INTEGER` | — | — | NOT NULL, CHECK (`>= 0`) | Total quantity immediately after movement. |
| `reference_code` | `TEXT` | — | — | NOT NULL, DEFAULT '' | SKU, transaction ID, or order code reference. |
| `reason` | `TEXT` | — | — | NOT NULL, DEFAULT '' | Movement note including per-size delta breakdown (e.g., `S:+10, M:+15`). |
| `actor_name` | `TEXT` | — | — | NOT NULL, DEFAULT 'JM Maker Owner/Manager' | Owner/manager who executed the movement. |
| `idempotency_key` | `TEXT` | — | — | NULLABLE, PARTIAL UNIQUE (`owner_id`, `idempotency_key`) WHERE NOT NULL | Prevents duplicate restock submissions on retries or double-clicks. |
| `created_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | UTC timestamp when the record was created. |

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

### `public.audit_logs` (13 columns | 5 indexes)

Append-only immutable system activity log protected by `trg_audit_logs_immutable` (blocks `UPDATE` and `DELETE` except during explicit store reset). Legacy `related_task_id` column was dropped in Migration `0018`, and `action_type` was extended with `'security'` in Migration `0019`.

| Column Name | Data Type | PK | Foreign Key | Constraints | Description |
|---|---|---|---|---|---|
| `id` | `UUID` | **PK** | — | NOT NULL, DEFAULT gen_random_uuid() | Unique UUID primary key. |
| `owner_id` | `UUID` | — | REFERENCES `owner_profiles(id)` ON DELETE CASCADE | NOT NULL | Workspace owner UUID. |
| `related_order_id` | `UUID` | — | REFERENCES `custom_orders(id)` ON DELETE SET NULL | NULLABLE | Linked custom order UUID when applicable. |
| `module` | `TEXT` | — | — | NOT NULL, CHECK (1) | Module name (e.g., `Concurrent Session Limit`, `Payment Verification`). |
| `action` | `TEXT` | — | — | NOT NULL, CHECK (1) | Human-readable audit description. |
| `created_at` | `TIMESTAMPTZ` | — | — | NOT NULL, DEFAULT now() | UTC timestamp when the log entry was created. |
| `staff_member_id` | `UUID` | — | REFERENCES `staff_members(id)` ON DELETE SET NULL | NULLABLE | Linked staff UUID when applicable. |
| `actor_name` | `TEXT` | — | — | NOT NULL, DEFAULT 'JM Maker Owner/Manager' | Display name of the actor who performed the operation. |
| `actor_role` | `TEXT` | — | — | NOT NULL, DEFAULT 'owner_manager' | Role of the actor. |
| `action_type` | `TEXT` | — | — | NOT NULL, DEFAULT 'system', CHECK (`login`, `logout`, `order_update`, `task_update`, `inventory_update`, `price_change`, `payment`, `backup`, `staff_admin`, `security`, `system`) | Event classification. |
| `record_affected` | `TEXT` | — | — | NOT NULL, DEFAULT '' | Human-readable affected record identifier. |
| `previous_value` | `TEXT` | — | — | NULLABLE | Value before change. |
| `updated_value` | `TEXT` | — | — | NULLABLE | Value after change. |


