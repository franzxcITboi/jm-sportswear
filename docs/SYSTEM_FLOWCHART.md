# JM Maker Sportswear — Updated Website System Flowcharts

This document presents the updated system flowcharts for the **JM Maker Point-of-Sale (POS) and Business Management System**, reflecting the live architecture deployed on Vercel (`jm-maker-sportswear-ph.vercel.app`) and Supabase PostgreSQL (`22` lowercase plural `snake_case` tables, `3` reporting views, `14` migrations, and the `auth-otp` Gmail SMTP Edge Function).

---

## 1. Owner Authentication (Six-Digit Gmail SMTP OTP, Password & Multi-Contact Security)

```mermaid
flowchart TD
    Start(["Start: Open JM Maker Website"]) --> Tab{"Select Sign-In Method"}

    Tab -- "Email Code (6-Digit OTP)" --> EmailIn[/"Enter Registered Owner Gmail<br/>Click 'Send Verification Code'"/]
    EmailIn --> LimChk{"Locked Out (1m-30m) or<br/>30-Min Resend Cooldown?"}
    LimChk -- "Yes" --> ShowTimer["Show Live Countdown<br/>(Cooldown Never Blocks Valid Code Entry)"] --> EnterOtp
    LimChk -- "No" --> EdgeOtp["Edge Function (auth-otp):<br/>Generate CSPRNG 6-Digit OTP<br/>Store Salted SHA-256 Hash (5-Min Expiry)"]
    EdgeOtp --> Smtp["Send Branded Email via Gmail SMTP<br/>(smtp.gmail.com:465 SSL/TLS)"]
    Smtp --> SmtpOk{"SMTP Delivery<br/>Succeeded?"}
    SmtpOk -- "No" --> SmtpErr["Show Error (No False Cooldown)"] --> EmailIn
    SmtpOk -- "Yes (Start 30m Cooldown)" --> ReadMail[/"Owner Reads 6-Digit Code in Gmail<br/>(PC or Mobile Phone — Zero Mobile Login)"/]
    ReadMail --> EnterOtp[/"Enter 6 Digits in PC 6-Box OTP Grid<br/>Click 'Verify Code & Sign In'"/]
    EnterOtp --> ValOtp{"Hash Matches, Unused<br/>& Within 5 Minutes?"}
    ValOtp -- "No" --> FailOtp["Progressive Lockout:<br/>1m -> 5m -> 10m -> 15m -> 30m"] --> EnterOtp
    ValOtp -- "Yes" --> MintSess["Consume OTP, Reset Lockout<br/>Exchange token_hash via verifyOtp()<br/>Create Genuine PC Supabase Session"] --> Dash

    Tab -- "Password Sign In" --> PwdIn[/"Enter Gmail & Password<br/>(or Forgot Password 6-Digit Reset OTP)"/]
    PwdIn --> PwdOk{"Valid & Not Locked?"}
    PwdOk -- "No" --> FailPwd["Progressive Lockout (1m-30m)"] --> PwdIn
    PwdOk -- "Yes" --> Dash["Authenticated Owner Dashboard (dashboard.html)"]
```

---

## 2. Custom Orders POS, Dedicated Customer Name, Payment Proofs & Fulfillment

```mermaid
flowchart TD
    PosForm[/"Custom Orders & POS:<br/>Customer Name * + Team/Org (Optional) + +63 Mobile *<br/>Template, Apparel Package, Sizes XS-XXL, Discount, Notes"/] --> CustSync["Reuse or Create Customer in customers Table"]
    CustSync --> SaveOrd["Save custom_orders & order_size_items<br/>Auto-Generate Tokenized Buyer Payment Link"]
    SaveOrd --> PaySplit{"Payment Path"}

    PaySplit -- "Manual Owner Payment" --> ManPay["record_order_payment RPC<br/>(Cash / GCash / Bank / Maya)"]
    PaySplit -- "Buyer Payment Link" --> Buyer["Buyer Opens buyer.html?token=... (No Login)<br/>Uploads Receipt Screenshot & Ref #"]
    Buyer --> ProofSub["submit_tokenized_payment_proof RPC<br/>(Pending Verification)"]
    ProofSub --> OwnerDec{"Owner Review"}
    OwnerDec -- "Reject" --> Rej["reject_payment_proof RPC<br/>Record Reason & Re-Activate Link"] --> Buyer
    OwnerDec -- "Approve" --> App["approve_payment_proof RPC<br/>Credit Order & Log Verified Sale"]

    ManPay --> Sync["Live Sync: Remaining = Total - Paid<br/>Status: PAID / PARTIALLY PAID / TO PAY"]
    App --> Sync
    Sync --> Receipt[/"Generate Vertical Portrait Receipt<br/>(Customer Name, Team, Item, Payment History)"/]
    Sync --> Fulfill["Independent 5-Stage Fulfillment:<br/>Received -> Production -> QC -> Ready -> Released"]
```

---

## 3. Finished Goods Inventory, Verified Sales Reports & Two-Panel Staff Monitoring

```mermaid
flowchart LR
    subgraph Inventory ["Finished Goods & Verified Reports"]
      Inv["Finished Goods Only<br/>(Raw Materials Excluded)"] --> InvAct{"Restock or Sale?"}
      InvAct -- "Restock" --> Rst["Update Qty & inventory_movements"]
      InvAct -- "Walk-In Sale" --> WSale["record_walk_in_stock_sale RPC<br/>Deduct Stock & Log sales_transactions"]
      WSale --> Rep["Verified Sales Reports<br/>(Category Units Filter + 4-Sheet Excel .xlsx)"]
    end

    subgraph Staff ["Two-Panel Staff Monitoring & Payroll"]
      StTab{"Select Panel"} -- "Panel 1" --> P1["Quick-Jump Nav:<br/>Profiles | Daily Attendance | Overtime ₱100/hr | Log"]
      P1 --> OtDec{"Approve or Discard OT?"}
      OtDec -- "Approve" --> OtAdd["Immediately Add OT Pay (Hrs x ₱100)<br/>to Monthly Earned & Remaining Unpaid"]
      OtDec -- "Discard" --> OtSub["Immediately Subtract OT Pay<br/>(Zero Double-Counting)"]
      StTab -- "Panel 2" --> P2["Weekly Payroll Calculator<br/>Regular + Approved OT + Adjustments<br/>Cross-Month Attributed to period_end"]
      P2 --> PayRpc["record_staff_salary_payment_v2 RPC<br/>Idempotent Partial/Full Payouts"]
    end
```
