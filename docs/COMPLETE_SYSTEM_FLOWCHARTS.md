# JM Maker Sportswear Management System — Complete System Flowcharts

> [!NOTE]
> Every flowchart in this document was generated directly from the live production codebase (`index.html`, `dashboard.html`, `buyer.html`, `src/pages/*`, `src/modules/*`, `src/services/*`, `supabase/functions/auth-otp/index.ts`) and live Supabase PostgreSQL database (`sarlozgvoktmwrksxnst`, 22 `public` tables, Migrations `0001`–`0016`). Unimplemented or future features are explicitly separated from implemented functionality.

---

## Standard Flowchart Symbol Legend

| Symbol | Mermaid Shape | Meaning in System |
|---|---|---|
| **Oval (Stadium)** | `(["Label"])` | Start / End of workflow |
| **Rectangle** | `["Label"]` | System Process / Action |
| **Diamond** | `{"Condition?"}` | Decision / Validation Branch (`YES` / `NO`) |
| **Parallelogram** | `[/"Input / Output"/]` | User Input or System Display / Print / Export Output |
| **Cylinder** | `[("Database")]` | Supabase PostgreSQL Table, RPC, or Realtime Channel |
| **Arrow** | `-->` | Directional Process Flow |

---

## 1. Overall System Flowchart

Complete end-to-end architecture from site entry through two-step Gmail OTP + Password authentication, the Main Dashboard (including the four KPI summary panels relocated from Sales History), all nine operational modules, the token-gated Buyer Payment Portal, central Supabase PostgreSQL with 17-table Realtime synchronization, and Sign Out.

```mermaid
flowchart LR
    START(["START: User Opens Website"]) --> ENTRY{"Entry URL?"}

    ENTRY -- "index.html / dashboard.html" --> AUTH_CHK{"Valid Supabase\nOwner Session?"}
    ENTRY -- "buyer.html?token=..." --> BUYER_PORTAL["Token-Gated Buyer\nPayment Proof Portal\n(No Login Required)"]

    AUTH_CHK -- "NO" --> LOGIN_MOD["Two-Step Owner Login\nStep 1: 6-Digit Gmail OTP\nStep 2: Email + Password\n(or Register / Forgot Password)"]
    LOGIN_MOD --> AUTH_OK{"Authenticated\nOwner/Manager?"}
    AUTH_OK -- "NO" --> LOGIN_MOD
    AUTH_OK -- "YES" --> HYDRATE

    AUTH_CHK -- "YES" --> HYDRATE["Hydrate Shared Store Workspace\nresolveStoreWorkspaceOwnerId()\n+ Fetch 18 Tables + Subscribe Realtime"]
    HYDRATE --> DB_CENTRAL[("Supabase PostgreSQL\n22 Tables + RLS +\n17 Realtime Tables")]
    DB_CENTRAL --> DASH_MAIN["MAIN DASHBOARD (overview)\n4 Relocated KPI Panels:\nTransactions | Units Sold |\nVerified Sales | Pending Balances\n+ Revenue Graph (7D/6M/1Y)\n+ Recent Orders (Jersey Thumbs)\n+ Inventory Monitoring"]

    subgraph MODULES ["9 Authenticated Owner/Manager Workspace Modules"]
        direction TB
        M1["Finished Goods Inventory\nMulti-Select Colors & Specs\n+ Custom Adders + Restock\n+ Stock Movements + Alerts"]
        M2["Custom Orders & POS\nCustomer Info (Green/Red Validation)\nMulti-Select Colorway & Design Specs\nXS-XXL Matrix + Auto Payment Link\n+ Receipt + Landscape Payment History"]
        M3["Order Fulfillment\n4 Stages + Editable Checkpoints\n+ Modification History + Release"]
        M4["Payment Proofs\nAuto Order Links +\nVerify / Reject Buyer Proofs"]
        M5["Sales History Ledger\n12-Col Landscape Table +\nSearch / Category / Type / Date +\nPrint Ledger"]
        M6["Sales Reports\nDaily / Weekly / Monthly /\nTrends / Custom Charts +\nExcel / CSV / Print + Backup"]
        M7["Staff Monitoring\nLandscape Staff Overview +\nDaily Attendance + Overtime P100/hr +\nWeekly Payroll & Monthly Summary"]
        M8["Notifications & Alerts\nTopbar Bell Preview +\nOrders / Payments / Fulfillment /\nLow-Stock Alerts"]
    end

    DASH_MAIN --> M1
    DASH_MAIN --> M2
    DASH_MAIN --> M3
    DASH_MAIN --> M4
    DASH_MAIN --> M5
    DASH_MAIN --> M6
    DASH_MAIN --> M7
    DASH_MAIN --> M8

    M1 <--> DB_CENTRAL
    M2 <--> DB_CENTRAL
    M3 <--> DB_CENTRAL
    M4 <--> DB_CENTRAL
    M5 <--> DB_CENTRAL
    M6 <--> DB_CENTRAL
    M7 <--> DB_CENTRAL
    M8 <--> DB_CENTRAL

    BUYER_PORTAL <--> DB_CENTRAL
    BUYER_PORTAL --> BUYER_END(["END: Proof Submitted /\nStatus Displayed"])

    DASH_MAIN --> LOGOUT_CLICK[/"User Clicks Sign Out\n& Confirms Modal"/]
    LOGOUT_CLICK --> LOGOUT_PROC["Audit Logout + Flush Sync +\nClear Workspace Cache +\nsupabase.auth.signOut()"]
    LOGOUT_PROC --> DB_CENTRAL
    LOGOUT_PROC --> END_NODE(["END: Redirect to index.html"])
```

---

## 2. Authentication, Progressive OTP & Logout Flowchart

Represents the exact two-step authentication flow implemented in `index.html`, `src/pages/loginController.ts`, `src/services/emailOtpService.ts`, `src/services/authRateLimitService.ts`, `src/services/authService.ts`, and `supabase/functions/auth-otp/index.ts`.

```mermaid
flowchart TD
    S(["START: Open index.html"]) --> MODE{"Selected Auth Action?"}

    %% BRANCH A: SIGN IN (STEP 1 OTP -> STEP 2 PASSWORD)
    MODE -- "Owner Sign In" --> IN_EMAIL[/"Enter Registered Owner Gmail\n(Live Green Valid / Red After Blur)"/]
    IN_EMAIL --> CHK_EMAIL{"Valid Email\nFormat?"}
    CHK_EMAIL -- "NO" --> ERR_EMAIL[/"Show Email Validation Error"/] --> IN_EMAIL
    CHK_EMAIL -- "YES" --> REQ_OTP["Click Send Verification Code\nPOST /functions/v1/auth-otp\naction: send_login_otp"]

    REQ_OTP --> CHK_LIMIT{"OTP Request Limit\nReached?\n(Count >= 5 in Window)"}
    CHK_LIMIT -- "YES" --> COOLDOWN[/"Enforce 10-Minute (600s) Cooldown\nShow Live Countdown Timer\nAuto-Reset Counter After 10 Min"/] --> IN_EMAIL
    CHK_LIMIT -- "NO" --> CHK_USER{"Registered User\nin auth.users?"}
    CHK_USER -- "NO" --> ERR_NOUSER[/"Show Error: Account Not Registered\n(Does Not Trigger False Cooldown)"/] --> IN_EMAIL
    CHK_USER -- "YES" --> PROG_EXP["Compute Progressive Expiry:\n1st Request = 3 Minutes\n2nd Request = 5 Minutes\n3rd to 5th Request = 8 Minutes"]

    PROG_EXP --> GEN_OTP["Supersede Any Prior Active OTP\nGenerate Crypto 6-Digit Code\nStore SHA-256 Hash + Salt"]
    GEN_OTP --> DB_OTP[("auth_email_otp_challenges\n+ auth_rate_limits")]
    DB_OTP --> SMTP_SEND["Send Code via Gmail SMTP\n(smtp.gmail.com:465 SSL/TLS)"]
    SMTP_SEND --> SMTP_OK{"SMTP Delivery\nSucceeded?"}
    SMTP_OK -- "NO" --> ERR_SMTP[/"Show Delivery Error\nNo Cooldown Penalty Applied"/] --> IN_EMAIL
    SMTP_OK -- "YES" --> IN_CODE[/"Display Expiry Badge & Request Counter\nUser Enters 6-Digit OTP"/]

    IN_CODE --> VER_OTP["POST /functions/v1/auth-otp\naction: verify_login_otp"]
    VER_OTP --> CHK_LOCK1{"Account Locked\nfrom Failed Attempts?"}
    CHK_LOCK1 -- "YES" --> LOCK_MSG[/"Show Progressive Lockout Timer\n(1m -> 5m -> 10m -> 15m -> 30m)"/] --> IN_CODE
    CHK_LOCK1 -- "NO" --> CHK_EXP{"Has Latest OTP\nExpired or Been\nSuperseded / Used?"}
    CHK_EXP -- "YES" --> ERR_EXP[/"Show Expired/Invalid OTP Error\nClear 6-Digit Grid"/] --> IN_EMAIL
    CHK_EXP -- "NO" --> CHK_MATCH{"SHA-256 OTP Hash\nMatches?"}
    CHK_MATCH -- "NO" --> INC_FAIL1["Increment failed_attempts\nrecord_auth_attempt_outcome(false)"] --> DB_OTP
    INC_FAIL1 --> ERR_BADOTP[/"Show Incorrect Code Error"/] --> IN_CODE
    CHK_MATCH -- "YES" --> MARK_USED["Mark Challenge Consumed\nReset Failed Attempts = 0"] --> DB_OTP
    MARK_USED --> STEP2_UI[/"Unlock Step 2: Password Form\n(Verified Email Locked Read-Only)"/]

    STEP2_UI --> IN_PWD[/"Enter Owner Password\n(+ Optional Remember Email)"/]
    IN_PWD --> SIGNIN_CALL["supabase.auth.signInWithPassword()"]
    SIGNIN_CALL --> PWD_OK{"Credentials Valid?"}
    PWD_OK -- "NO" --> INC_FAIL2["record_auth_attempt_outcome(false)\nApply Progressive Lockout if Threshold Hit"] --> DB_OTP
    INC_FAIL2 --> ERR_PWD[/"Display Invalid Password Error"/] --> IN_PWD
    PWD_OK -- "YES" --> SAVE_SESS["Reset Lockout Counter\nSave OwnerSession & Mark 2FA Verified\nRecord Login in audit_logs"]
    SAVE_SESS --> REDIR_DASH(["Redirect to dashboard.html"])

    %% BRANCH B: FORGOT PASSWORD
    MODE -- "Forgot Password" --> FP_EMAIL[/"Enter Registered Gmail\nSend 6-Digit Reset OTP"/]
    FP_EMAIL --> FP_EDGE["auth-otp: send_recovery_otp\n(Same Max 5 / 10m Cooldown\n& 3m -> 5m -> 8m Expiry)"]
    FP_EDGE --> FP_CODE[/"Enter 6-Digit Reset Code"/]
    FP_CODE --> FP_VER{"verify_recovery_otp\nValid & Unexpired?"}
    FP_VER -- "NO" --> FP_ERR[/"Show Reset Code Error"/] --> FP_EMAIL
    FP_VER -- "YES" --> FP_NEW[/"Enter & Confirm New Password\n(Min 8 Chars)"/]
    FP_NEW --> FP_UPD["supabase.auth.updateUser({ password })"]
    FP_UPD --> FP_DONE[/"Password Updated Successfully"/] --> IN_EMAIL

    %% BRANCH C: NEW OWNER REGISTRATION
    MODE -- "Create Owner Account" --> REG_IN[/"Enter Name, Gmail, PH Mobile,\nPassword & Confirm Password"/]
    REG_IN --> REG_VAL{"All Registration\nFields Valid?"}
    REG_VAL -- "NO" --> REG_ERR[/"Show Field Errors (Red Borders)"/] --> REG_IN
    REG_VAL -- "YES" --> REG_CALL["supabase.auth.signUp()\nTrigger handle_new_owner_user()\nInserts owner_profiles + Verification Method"]
    REG_CALL --> REG_DONE[/"Account Created -> Proceed to Sign In"/] --> IN_EMAIL

    %% BRANCH D: LOGOUT & SESSION MANAGEMENT
    REDIR_DASH --> SESSION_ACTIVE["Active Session on dashboard.html\nBack-Swipe Navigation Guard Active\nSupabase Auth Token Auto-Refresh\n(No Idle Auto-Logout Timer Implemented)"]
    SESSION_ACTIVE --> LOGOUT_BTN[/"User Clicks Sign Out"/]
    LOGOUT_BTN --> LOGOUT_CONF{"Confirm Sign Out\nin Modal?"}
    LOGOUT_CONF -- "NO" --> SESSION_ACTIVE
    LOGOUT_CONF -- "YES" --> LOGOUT_EXEC["Write audit_logs (action_type='logout')\nflushSupabaseStateSync()\nclearCachedStoreWorkspaceOwnerId()\nsupabase.auth.signOut() + Clear localStorage"]
    LOGOUT_EXEC --> LOGOUT_END(["END: Redirect to index.html"])
```

---

## 3. User Roles, Permissions & Dashboard Navigation Flowchart

Strictly reflects the actual implemented account roles and PostgreSQL Row-Level Security (RLS) access boundaries verified in `owner_profiles`, `authService.ts`, `buyerController.ts`, and Migrations `0002`–`0016`.

> [!IMPORTANT]
> **Implemented vs. Future Roles Clarity:**
> - **Implemented:** (1) **Owner / Manager (`owner_profiles.role = 'owner_manager'`, `authenticated`)** — all 5 registered accounts in production currently hold `owner_manager` and share the operational store workspace via `is_authorized_store_admin()`; (2) **Unauthenticated Customer / Buyer (`anon` on `buyer.html?token=...`)** — token-restricted payment proof upload only; (3) **Backend Auth Service (`service_role` Edge Function `auth-otp`)** — exclusive access to OTP & rate-limit tables.
> - **Not Implemented (Future Scope):** Separate **Staff Login Account / Role-Based Staff Portal**. In the current application, `staff_members` records are managed by the Owner/Manager inside Staff Monitoring (though `staff_members.auth_user_id` is reserved as a nullable FK column for future expansion).

```mermaid
flowchart TD
    START(["START: Request Arrives at Application"]) --> ROLE_CHK{"Identify Actor &\nSupabase Role"}

    %% ROLE 1: AUTHORIZED OWNER / MANAGER
    ROLE_CHK -- "Authenticated JWT +\nowner_profiles Row\n(role = owner_manager)" --> R1_AUTH["is_authorized_store_admin() = TRUE\nRole: Owner / Manager"]
    R1_AUTH --> R1_DASH["Redirect to dashboard.html\nHydrate Shared Store Workspace\n+ Personal owner_profiles"]

    subgraph R1_ALLOW ["Owner / Manager Authorized Access"]
        direction TB
        R1_M1["Full Access to All 9 Modules:\nDashboard | Finished Goods | Custom Orders & POS |\nOrder Fulfillment | Payment Proofs | Sales History |\nSales Reports | Staff Monitoring | Notifications"]
        R1_M2["Shared Store CRUD (16 Tables):\nCustomers, Orders, Sizes, Checklists, Inventory,\nMovements, Staff, Attendance, Overtime, Payroll,\nPayment Links, Proofs, Sales, Notifications"]
        R1_M3["Private Account Settings (auth.uid() ONLY):\nOwn owner_profiles (Avatar, Theme, 2FA)\nOwn owner_verification_methods (Max 3 Emails + 3 Phones)"]
        R1_M4["High-Risk Actions Gated by Confirmation / Verification:\nConfirm Payment, Delete Records, Backup Restore, Store Reset"]
    end

    subgraph R1_DENY ["Owner / Manager Restricted Actions (DB Enforced)"]
        direction TB
        R1_X1["Cannot Read/Edit Another Owner's Private\nowner_profiles or owner_verification_methods"]
        R1_X2["Cannot UPDATE or DELETE audit_logs\n(Blocked by trg_audit_logs_immutable)"]
        R1_X3["Cannot Directly Query auth_email_otp_challenges\nor auth_rate_limits (RLS Enabled, 0 Public Policies)"]
    end

    R1_DASH --> R1_ALLOW
    R1_DASH --> R1_DENY
    R1_ALLOW --> R1_OUT(["Sign Out -> Flush Sync -> index.html"])

    %% ROLE 2: BUYER / CUSTOMER (TOKEN-GATED)
    ROLE_CHK -- "Unauthenticated (anon)\non buyer.html?token=..." --> R2_TOK{"Valid, Active,\nUnexpired Token?"}
    R2_TOK -- "NO" --> R2_ERR[/"Show Invalid / Expired / Revoked\nLink Message"/] --> R2_END(["END"])
    R2_TOK -- "YES" --> R2_ALLOW["Authorized Buyer Actions (RPC Only):\n1. resolve_payment_verification_link(token)\n2. Upload Receipt Screenshot + Ref #\n3. submit_tokenized_payment_proof(...)"]
    R2_ALLOW --> R2_DENY["Restricted Buyer Actions:\nBlocked from dashboard.html & All 22 Tables via RLS\nCannot Approve Own Payment or View Other Orders"]
    R2_DENY --> R2_END

    %% ROLE 3: BACKEND EDGE FUNCTION
    ROLE_CHK -- "Edge Function auth-otp\n(service_role Key)" --> R3_ALLOW["Exclusive Backend Auth Operations:\nManage auth_email_otp_challenges & auth_rate_limits\nSend Gmail SMTP OTPs + Verify Hashes"]
    R3_ALLOW --> R3_END(["JSON Response to Client"])

    %% FUTURE SCOPE CALLOUT
    ROLE_CHK -. "Future Scope (Not Implemented)" .-> R4_FUTURE["Staff Self-Service Login Portal\n(staff_members.auth_user_id column exists\nbut Staff Login UI is NOT implemented)"]
```

---

## 4. Management Modules Flowchart (Products, Customers, Orders, Inventory & Staff)

Shows the exact workflows for **Finished Goods Products**, **Customer Info Validation**, **Custom Orders (POS)**, **Inventory & Low-Stock Monitoring**, and **Staff Management / Attendance / Overtime / Payroll**.

```mermaid
flowchart TD
    DASH(["Main Dashboard\n4 Relocated KPI Panels:\nTransactions | Units Sold |\nVerified Sales | Pending Balances"]) --> PICK_MOD{"Select Management\nModule"}

    %% 1. PRODUCT & INVENTORY MANAGEMENT
    PICK_MOD -- "Finished Goods\n(inventoryModule.ts)" --> INV_VIEW["View Finished Goods Table\n+ Completed Custom Pickups\n+ Collapsible Stock Movement History\n+ Wide Search & Stock Status Filters"]
    INV_VIEW --> INV_ACT{"Inventory Action?"}
    INV_ACT -- "+ Restock / Add New\nor Edit Product" --> INV_FORM[/"Enter Name, Category, Size, Price, Qty, Threshold\nMulti-Select Colors + Custom Color Adder\nMulti-Select Product Specs + Custom Spec Adder\n+ Optional Product Photo Upload"/]
    INV_FORM --> INV_VAL{"Fields Valid?\n(Green Valid /\nRed on Blur/Submit)"}
    INV_VAL -- "NO" --> INV_ERR[/"Highlight Invalid Fields in Red"/] --> INV_FORM
    INV_VAL -- "YES" --> INV_CONF{"Confirm Save\nin Modal?"}
    INV_CONF -- "NO" --> INV_FORM
    INV_CONF -- "YES" --> INV_DB[("UPSERT inventory_items\nTrigger Auto-Syncs color_options[]\n& specification_options[]\n+ INSERT inventory_movements")]
    INV_ACT -- "Quick -1 / Delete" --> INV_DEL_CHK{"Confirm Action?"}
    INV_DEL_CHK -- "YES" --> INV_DB
    INV_ACT -- "Sell Stock Item" --> INV_SALE["Check qty <= available stock\nRPC: record_walk_in_stock_sale()\nDeduct Qty + Insert sales_transactions"] --> INV_DB
    INV_DB --> LOW_CHK{"New Qty <=\nlow_stock_threshold?"}
    LOW_CHK -- "YES" --> LOW_NOTIF["Push Low/Out-of-Stock Alert\nto notifications Table"] --> INV_VIEW
    LOW_CHK -- "NO" --> INV_VIEW

    %% 2. CUSTOMER & CUSTOM ORDER MANAGEMENT
    PICK_MOD -- "Custom Orders & POS\n(posSpecsModule.ts)" --> POS_CAT{"Sale Category?"}
    POS_CAT -- "Finished Goods Tab" --> INV_SALE
    POS_CAT -- "Custom Orders Tab" --> CUST_IN[/"Customer Information Section\nSelect Existing Customer or Enter New:\nFull Name*, Team/Org, PH Mobile (+63)*\n(Green Indicator When Valid;\nRed Only on Missing/Invalid After Blur/Submit)"/]
    CUST_IN --> ORD_IN[/"Order Customization Form:\n1. Apparel Package & Printing Method\n2. Multi-Select Colorway + Custom Colors\n3. Multi-Select Design Specs:\n   V-Neck | Round Neck | Polo Collar |\n   Chest Crest | Back Print + Custom Specs\n4. Size Matrix (XS, S, M, L, XL, XXL)\n5. Discount, Initial Payment & Optional Mockup"/]
    ORD_IN --> ORD_CALC["Auto-Calculate Total Qty,\nGross Total, Net Total & Balance"]
    ORD_CALC --> ORD_VAL{"Required Fields Valid &\nTotal Qty > 0?"}
    ORD_VAL -- "NO" --> ORD_ERR[/"Show Red Validation Messages"/] --> CUST_IN
    ORD_VAL -- "YES" --> ORD_CONF{"Confirm Place /\nUpdate Order?"}
    ORD_CONF -- "NO" --> ORD_IN
    ORD_CONF -- "YES" --> ORD_DB[("UPSERT customers + custom_orders\nTrigger Syncs color_options[],\ndesign_spec_options[], remaining_balance,\npayment_status + Auto-Creates\norder_fulfillment_checklists\n+ UPSERT order_size_items\n+ Auto-Generate payment_verification_links")]
    ORD_DB --> ORD_NEXT{"Next Step?"}
    ORD_NEXT -- "Edit / Update Order" --> ORD_IN
    ORD_NEXT -- "Proceed to Payment" --> GO_PAY(["Go to Payment & Sales Flow"])
    ORD_NEXT -- "Track / Cancel in Fulfillment" --> GO_WF["Order Fulfillment Module\nAdvance Stages / Edit Checkpoints /\nStage Completed Custom Inventory on Ready"]
    GO_WF --> INV_DB

    %% 3. STAFF MANAGEMENT & MONITORING
    PICK_MOD -- "Staff Monitoring\n(staffMonitoringModule.ts)" --> STF_PANEL{"Select Staff Panel"}
    STF_PANEL -- "Panel 1: Staff & Attendance\n(Landscape Overview, No JUMP TO)" --> STF_ACT{"Panel 1 Action?"}
    STF_ACT -- "Add / Edit / Delete Staff" --> STF_FORM[/"Enter Name, Position, Age, PH Address,\nPH Mobile, Pay Basis, Salary Rate\n(Green Valid / Red After Blur)"/]
    STF_FORM --> STF_VAL{"Valid Staff\nDetails?"}
    STF_VAL -- "NO" --> STF_FORM
    STF_VAL -- "YES" --> STF_DB[("CRUD staff_members\n+ Realtime Broadcast to\nAll Authorized Owner Accounts")]
    STF_ACT -- "Mark Daily Attendance" --> ATT_SAVE[("UPSERT staff_attendance_records\n(Present / Late / Half Day / Absent / Leave)")] --> STF_DB
    STF_ACT -- "Record / Approve Overtime" --> OT_SAVE["RPC: approve_staff_overtime()\nRate = P100/hr (Only Approved OT Counts)"] --> STF_DB

    STF_PANEL -- "Panel 2: Payroll & Salary" --> PAY_CALC["RPC: calculate_and_save_weekly_payroll()\nRegular Pay (from Attendance)\n+ Approved OT (hrs x P100) + Adjustments"]
    PAY_CALC --> SAL_DB[("UPSERT staff_salary_records")]
    SAL_DB --> SAL_PAY["RPC: record_staff_salary_payment_v2()\nInsert staff_salary_payments\nUpdate Remaining Salary & Paid Status"]
    SAL_PAY --> STF_DB
```

---

## 5. Payment, Fulfillment, Sales History & Reports Flowchart

Covers both **Direct Counter Payment** and **Tokenized Buyer Payment Proof Verification**, exact payment decision branches, **Order Fulfillment**, the **12-column Landscape Sales History Ledger**, **Sales Reports**, and **Notifications**.

```mermaid
flowchart TD
    START(["START: Order Selected or Payment Initiated"]) --> PAY_SRC{"Payment Channel?"}

    %% CHANNEL A: DIRECT OWNER COUNTER PAYMENT
    PAY_SRC -- "POS Counter Payment\n(Landscape Payment History)" --> CNT_IN[/"Enter Amount, Payment Method\n(Cash / GCash / Maya / Bank Transfer),\nDate, Ref # (Hidden for Cash) & Notes"/]
    CNT_IN --> CNT_VAL{"Amount > 0 &\n<= Remaining Balance &\nNo Duplicate Ref #?"}
    CNT_VAL -- "NO" --> CNT_ERR[/"Show Validation Error\n(Red Border)"/] --> CNT_IN
    CNT_VAL -- "YES" --> CNT_CONF{"Confirm Record\nPayment?"}
    CNT_CONF -- "NO" --> CNT_IN
    CNT_CONF -- "YES" --> CNT_RPC["RPC: record_order_payment()\nAtomic DB Transaction"]

    %% CHANNEL B: TOKENIZED BUYER PAYMENT PROOF
    PAY_SRC -- "Shareable Buyer Link\n(buyer.html?token=...)" --> LINK_RES["RPC: resolve_payment_verification_link(token)"]
    LINK_RES --> LINK_OK{"Link Active &\nNot Expired/Revoked?"}
    LINK_OK -- "NO" --> LINK_ERR[/"Show Unavailable Link Notice"/] --> END_FAIL(["END"])
    LINK_OK -- "YES" --> BUY_IN[/"Buyer Uploads Receipt Image\n(JPG/PNG/WEBP <= 5MB),\nRef # & Optional Notes"/]
    BUY_IN --> BUY_VAL{"Image & Ref #\nValid?"}
    BUY_VAL -- "NO" --> BUY_ERR[/"Show Upload Validation Error"/] --> BUY_IN
    BUY_VAL -- "YES" --> BUY_RPC["RPC: submit_tokenized_payment_proof()\nInsert payment_proof_submissions\n(status = Pending Verification)\n+ Notify Owner"]
    BUY_RPC --> OWN_REV["Owner Opens Payment Proofs Module\nInspects Screenshot & Reference #"]
    OWN_REV --> VER_DEC{"Owner Verifies\nPayment Received?"}
    VER_DEC -- "NO (Reject)" --> REJ_RPC["Enter Reason (>= 5 chars)\nRPC: reject_payment_proof()\nRe-open Link for Buyer Resubmission"] --> DB_PAY
    VER_DEC -- "YES (Confirm Payment)" --> APP_RPC["Confirm Modal ->\nRPC: approve_payment_proof()\nAtomic Transaction + Idempotency Guard"]

    %% SHARED VERIFIED PAYMENT LEDGER & BALANCE BRANCHING
    CNT_RPC --> DB_PAY[("Supabase PostgreSQL:\nsales_transactions\ncustom_orders\npayment_proof_submissions\npayment_verification_links\nnotifications + audit_logs")]
    APP_RPC --> DB_PAY

    DB_PAY --> BAL_CALC["Trigger + RPC Recompute:\nVerified Amount Paid = SUM(Verified Payments)\nRemaining Balance = MAX(0, Total - Paid)"]
    BAL_CALC --> FULL_CHK{"Full Payment or\nPartial Payment?\n(Remaining Balance == 0?)"}
    FULL_CHK -- "YES: Balance = P0.00" --> ST_PAID["Status = PAID (Fully Paid)\nClose Active Payment Link\nEnable PAID Portrait Receipt"]
    FULL_CHK -- "NO: Balance > P0.00" --> ST_PART["Status = PARTIALLY PAID\nAuto-Update Payment Link Expected Amount\nto Exact Remaining Balance"]

    ST_PAID --> PH_DISP[/"Update Landscape Payment History Card\n(Date, Txn ID, Type, Method, Ref #, Amount, VERIFIED)\n+ Buttons: Order Fulfillment -> | Payment Proofs ->"/]
    ST_PART --> PH_DISP

    %% ORDER FULFILLMENT CONNECTION
    PH_DISP --> WF_STAGE["Order Fulfillment Module\n1. Order Received -> 2. Production ->\n3. Quality Inspection -> 4. Ready for Release\n(Stages Completed Custom Inventory) -> 5. Released"]
    WF_STAGE --> DB_PAY

    %% SALES HISTORY LEDGER & SALES REPORTS
    DB_PAY --> LEDGER["Sales History Ledger (salesLogbookModule.ts)\n12 Columns: Transaction ID | Date | Category |\nOrder/Item | Customer | Quantity | Unit Price |\nAmount Paid | Type | Payment Method | Proof | Status"]
    LEDGER --> LED_FILT[/"Apply Wide Search Bar,\nCategory Filter (Custom / Finished Goods),\nPayment Type Filter, Date Filter (All/Today/Week/Month/Year/Custom)"/]
    LED_FILT --> LED_PRINT{"Print Ledger?"}
    LED_PRINT -- "YES" --> PRT_OUT[/"Print Formatted Ledger with Live Balances & Totals"/]
    LED_PRINT -- "NO" --> REPORTS

    DB_PAY --> REPORTS["Sales Reports (salesReportsModule.ts)\nModes: Daily | Weekly | Monthly | Overall Trends | Custom\nSVG Bar & Trend Charts + Category Split"]
    REPORTS --> EXP_ACT{"Export or Backup?"}
    EXP_ACT -- "Excel (.xlsx) / CSV / Print PDF" --> EXP_OUT[/"Generate & Download / Print Report"/]
    EXP_ACT -- "JSON Backup / Restore / Reset" --> BKP_OUT["Owner Verification Gate -> Execute Utility"]

    %% NOTIFICATIONS & DASHBOARD REFRESH
    DB_PAY --> NOTIF_SYS["Notifications & Alerts Center\n(New Orders, Proof Submitted, Payment Verified,\nFulfillment Stage Change, Low/Out of Stock)"]
    DB_PAY --> DASH_SYNC["Main Dashboard Auto-Refreshes:\nTransactions | Units Sold | Verified Sales | Pending Balances"]
```

---

## 6. Database Operations, RLS & Multi-Account Synchronization Flowchart

Illustrates Supabase PostgreSQL as the central store across all 22 tables, showing **CREATE / READ / UPDATE / DELETE** operations, transactional safety, RLS authorization, and **17-table `supabase_realtime`** cross-account synchronization.

```mermaid
flowchart LR
    subgraph ACCT_A ["Authorized Owner Account A (Browser / PC)"]
        UI_A["Dashboard Module Action\n(Add Staff, Create Order,\nEdit Product, Record Payment)"]
        LOC_A["Optimistic Update\n+ localStorage Cache"]
        DEBOUNCE["scheduleSupabaseStateSync()\n350ms Trailing Debounce\n+ Serialized syncQueue\n(or Immediate Transactional RPC)"]
    end

    subgraph ACCT_B ["Authorized Owner Account B (Second Browser / Device)"]
        SUB_B["subscribeToRealtimeStoreChanges()\nChannel: jm-store-sync-<storeOwnerId>\nWatches 17 Operational Tables"]
        HYD_B["Echo Suppression Check\n-> fetchFullSystemStateFromSupabase()\n-> Preserve selectedOrderId\n-> Re-Render Active Module & Badges"]
    end

    subgraph BUYER ["Unauthenticated Buyer Browser (anon)"]
        BUY_UI["buyer.html?token=...\nUpload Payment Proof"]
    end

    subgraph SUPABASE ["Supabase Backend (PostgreSQL + RLS + Edge Functions + Realtime)"]
        RLS_CHK{"RLS & Authorization Check\n1. Shared Tables (16): is_authorized_store_admin()\n2. Private Tables (2): auth.uid() = id / owner_id\n3. Auth Tables (3): service_role ONLY\n4. Buyer RPCs (2): Valid Active Token"}

        CRUD_OP{"Database Operation"}
        OP_C["CREATE (INSERT / UPSERT)\nCustomers, Orders, Sizes, Products,\nStaff, Attendance, OT, Payments, Logs"]
        OP_R["READ (SELECT)\nParallel 18-Table Workspace Fetch\n+ Filtered Reports & Lookups"]
        OP_U["UPDATE\nEdit Products, Orders, Staff,\nFulfillment Checklists, Mark Notifs Read"]
        OP_D["DELETE\nRemove Deleted Staff / Inventory /\nDraft Rows (CASCADE / SET NULL)"]

        TRIG_CHK{"Constraints & Triggers Valid?\nPK / FK / UNIQUE / CHECK\n+ Auto Multi-Select Arrays (text[])\n+ Auto Balance & Payroll Calc\n+ Immutable audit_logs"}

        DB_STORE[("PostgreSQL 22 Tables:\nAuth: owner_profiles, owner_verification_methods,\n  auth_email_otp_challenges, auth_rate_limits, auth_handoff_requests\nCore: customers, custom_orders, order_size_items,\n  order_fulfillment_checklists, inventory_items, inventory_movements\nPay/Sales: payment_verification_links, payment_proof_submissions,\n  sales_transactions\nStaff: staff_members, staff_attendance_records,\n  staff_overtime_records, staff_salary_records, staff_salary_payments, staff_tasks\nSystem: notifications, audit_logs")]

        RT_PUB["supabase_realtime Publication\n(17 Operational Tables Enabled)"]
        ROLLBACK["ROLLBACK Transaction\nLog Error & Display Toast\n(Zero Partial Writes Saved)"]
    end

    UI_A --> LOC_A --> DEBOUNCE --> RLS_CHK
    BUY_UI --> RLS_CHK

    RLS_CHK -- "DENIED" --> ERR_403[/"401 / 403 RLS Rejection\nOperation Blocked"/]
    RLS_CHK -- "ALLOWED" --> CRUD_OP

    CRUD_OP -- "CREATE" --> OP_C --> TRIG_CHK
    CRUD_OP -- "READ" --> OP_R --> DB_STORE
    CRUD_OP -- "UPDATE" --> OP_U --> TRIG_CHK
    CRUD_OP -- "DELETE" --> OP_D --> TRIG_CHK

    TRIG_CHK -- "NO (Violation)" --> ROLLBACK --> UI_A
    TRIG_CHK -- "YES (COMMIT)" --> DB_STORE
    DB_STORE -- "Result Rows" --> UI_A
    DB_STORE -- "WAL Change Event" --> RT_PUB
    RT_PUB -- "WebSocket Push" --> SUB_B --> HYD_B
```
