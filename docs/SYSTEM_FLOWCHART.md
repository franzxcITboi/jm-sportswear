# JM Maker Sportswear — Web Application System Flowcharts

This document presents the official system flowcharts for the overhauled **Point of Sale and Inventory System with Staff Attendance Monitoring and Analytics for JM Maker Sportswear** (Owner-Only Access with Two-Step OTP Verification).

---

## 1. Master Web Application Flowchart (End-to-End Navigation)

```mermaid
flowchart TD
    Start(["Start: Open Web Application"]) --> AuthCheck{"Valid Owner Session<br/>& Pre-Login OTP Verified?"}
    AuthCheck -- No --> OtpPop["Pre-Login Verification Pop-Up<br/>Select Gmail OTP or +63 Mobile OTP"]
    OtpPop --> SendOtp["Generate & Send 6-Digit OTP<br/>(5-Min Expiry, 30s Cooldown)"]
    SendOtp --> VerifyOtp{"6-Digit OTP Valid?"}
    VerifyOtp -- No --> OtpPop
    VerifyOtp -- Yes --> LoginPage["Owner Sign-In Page (index.html)"]
    LoginPage --> LoginChoice{"Owner Action"}
    LoginChoice -- "Sign In" --> Step1["Enter Owner Gmail & Password"]
    Step1 --> CredValid{"Credentials Valid?"}
    CredValid -- No --> LockCheck{"5 Failed Attempts?"}
    LockCheck -- Yes --> Lockout["15-Second Lockout"] --> LoginPage
    LockCheck -- No --> LoginPage
    CredValid -- Yes --> Dash

    LoginChoice -- "Create Owner Account" --> RegForm["Enter Name, Gmail, +63 Mobile,<br/>Preferred 2FA & Password"]
    RegForm --> RegOtp["Verify Gmail or +63 Mobile via 6-Digit OTP"]
    RegOtp --> Dash

    LoginChoice -- "Forgot Password" --> ForgotModal["Select Gmail OTP or +63 Mobile OTP"]
    ForgotModal --> ForgotOtp["Verify 6-Digit OTP & Set New Password"] --> LoginPage

    AuthCheck -- Yes --> Dash["Dashboard (Adviser Diagram Layout)<br/>Top: Revenue Graph | Custom Orders<br/>Bottom: Finished Goods Monitoring"]

    Dash --> Nav{"Collapsible Sidebar / Header Menu"}

    Nav --> ModInv["Finished Goods Inventory<br/>(+ Restock Products Pop-Up Modal)"]
    Nav --> ModPos["Custom Orders & POS<br/>(Auto Payment Link + Generate Receipt)"]
    Nav --> ModFulfill["Order Fulfillment<br/>(Editable 4-Step Workflow + Edit Log)"]
    Nav --> ModPay["Payment Proofs<br/>(Auto-Generated Links + Approve/Reject)"]
    Nav --> ModHist["Sales History Ledger<br/>(Search, Period & Type Filters)"]
    Nav --> ModRep["Sales Reports & Analytics<br/>(Daily / Weekly / Monthly / Trend Graphs + Backup)"]
    Nav --> ModStaff["Staff Monitoring<br/>(+ Add Staff Pop-Up + Daily Attendance)"]
    Nav --> ModNotif["Notifications<br/>(Hover/Tap Bell Preview + Full Alert List)"]
    Nav --> ModProfile["Upper-Right Owner Dropdown<br/>(Avatar Customizer, 2FA Settings, Theme, Sign Out)"]

    ModProfile -- "Sign Out + Confirm" --> ClearSess["Clear Session & 2FA Verification"] --> LoginPage
```

---

## 2. Two-Step Verification (2FA OTP) & Restricted Action Security Flow

```mermaid
flowchart LR
    Action["Owner Action<br/>(Login / Register / Reset Password /<br/>Restore Backup / Reset Store Data / 2FA Update)"] --> Choose["Select Verification Channel"]
    Choose --> Gmail["Registered Gmail Address"]
    Choose --> Mobile["Philippine Mobile (+639XXXXXXXXX)<br/>Live +63 Format Validation"]
    Gmail --> Issue["Issue Cryptographic 6-Digit OTP<br/>(5-Minute TTL, Single-Use)"]
    Mobile --> Issue
    Issue --> Input["Owner Enters 6-Digit Code"]
    Input --> Check{"Code Matches &<br/>Not Expired?"}
    Check -- "No (< 5 tries)" --> Retry["Show Remaining Attempts"] --> Input
    Check -- "No (5 tries)" --> Expire["Invalidate Code — Request New OTP"] --> Choose
    Check -- Yes --> Allow(["Grant Access / Execute Action"])
```

---

## 3. Custom Order POS, Automatic Payment Link, Payment Proofs & Receipt Flow

```mermaid
flowchart TD
    NewOrd["Custom Orders & POS:<br/>Enter Team Name, +63 Mobile, Specs, Sizes & Discount"] --> PayMethod{"Initial Payment Method"}
    PayMethod -- Cash --> HideRef["Hide Reference # Field"]
    PayMethod -- "GCash / Bank / Maya" --> ShowRef["Show Reference # Field"]
    HideRef --> ConfirmOrd["Confirmation Pop-Up:<br/>'Are you sure you want to place this order?'"]
    ShowRef --> ConfirmOrd
    ConfirmOrd -- Cancel --> NewOrd
    ConfirmOrd -- Confirm --> SaveOrd["Save Custom Order & Record Initial Payment"]
    SaveOrd --> AutoLink["Automatically Generate Unique Tokenized<br/>Payment Link (buyer.html?token=jm_...)"]

    AutoLink --> ShareLink["Owner Copies & Shares Link with Customer"]
    ShareLink --> BuyerPortal["Customer Opens Link (No Login)<br/>Uploads Receipt Screenshot & Ref #"]
    BuyerPortal --> OwnerReview["Owner Reviews Proof in Payment Proofs<br/>(Confirmation Pop-Up)"]
    OwnerReview -- Reject --> Reactivate["Re-activate Link & Notify Customer to Resubmit"] --> BuyerPortal
    OwnerReview -- Approve --> Credit["Verify & Credit Payment to Order & Sales History"]

    SaveOrd --> GenReceipt["Owner Clicks 'Generate Receipt'"]
    Credit --> GenReceipt
    GenReceipt --> PaidCheck{"Verified Paid >= Total Amount?"}
    PaidCheck -- Yes --> ReceiptPaid["Official Receipt — Status: PAID<br/>(Print / Save .html / Copy Summary)"]
    PaidCheck -- No --> ReceiptToPay["Official Receipt — Status: TO PAY<br/>(Displays Remaining Balance Due)"]
```

---

## 4. Editable 4-Step Order Fulfillment & Finished Goods Restocking Flow

```mermaid
flowchart TD
    subgraph Fulfillment ["Editable 4-Step Order Fulfillment"]
        S1["Step 1: Order Received<br/>(Verify Specs)"] -->|"Confirm Pop-Up"| S2["Step 2: Production<br/>(Design & Print Checklist)"]
        S2 -->|"Confirm Pop-Up<br/>Stage Completed Custom"| S3["Step 3: Quality Inspection<br/>(Qty & QC Checklist)"]
        S3 -->|"Confirm Pop-Up<br/>Fire Ready Alert"| S4["Step 4: Ready for Release"]
        S4 --> BalCheck{"Order Status = PAID?"}
        BalCheck -- No --> BlockRel["Block Release — Prompt Payment Verification"]
        BalCheck -- Yes --> Rel["Released & Completed<br/>(Clear Pickup Staging)"]

        EditBtn["Owner Clicks 'Edit Steps'"] --> EditModal["Edit Stage, Checkpoints, Notes & Reason"]
        EditModal -->|"Confirm Pop-Up"| SaveEdit["Save Changes + Append to Modification History"]
    end

    subgraph Inventory ["Finished Goods Restocking (Modal Pop-Up)"]
        InvPage["Finished Goods Page"] --> ClickRestock["Click '+ Restock Products'"]
        ClickRestock --> RestockPop["Restock Products Pop-Up Modal"]
        RestockPop --> Mode{"Add New or Restock Existing?"}
        Mode -- "Add New" --> NewProd["Enter Name, Category, Specs, Size, Color, Qty, Price"]
        Mode -- "Update Existing" --> ExistProd["Select Product & Enter Quantity to Stock"]
        NewProd --> ConfStock["Confirmation Pop-Up"]
        ExistProd --> ConfStock
        ConfStock -- Confirm --> UpdateInv["Update Stock Qty, Status & Movement Ledger"]
    end
```

---

## 5. Staff Attendance Monitoring & Graphical Sales Reports Flow

```mermaid
flowchart LR
    subgraph Staff ["Staff Monitoring (Owner-Only, Attendance-First)"]
        AddBtn["Click '+ Add Staff'"] --> StaffPop["Pop-Up Form:<br/>Name, Position, +63 Mobile, Shift, Status"]
        StaffPop -->|"Confirm Pop-Up"| Dir["Save to Staff Directory<br/>(No Website Login for Staff)"]
        Dir --> DailyAtt["Select Date & Mark Attendance<br/>(Present / Late / Half Day / Absent / On Leave + Time In/Out)"]
        DailyAtt -->|"Confirm Pop-Up"| AttLog["Save to Attendance Records & Printable Report"]
    end

    subgraph Reports ["Sales Reports & Graphs"]
        Filter["Select Reporting Period:<br/>Daily / Weekly / Monthly / Overall Trends / Custom"] --> Calc["Aggregate Verified Transactions"]
        Calc --> Graphs["Render Responsive SVG Bar & Sales Trend Graphs"]
        Graphs --> Export["Export CSV / Print PDF"]
        Calc --> Backup["Backup & Recovery<br/>(OTP Verified for Restore / Reset)"]
    end
```
