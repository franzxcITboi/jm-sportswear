// ============================================================================
// JM MAKER SPORTSWEAR — UNIFIED PORTAL LOGIN ENTRY POINT
// Initializes Customer Login (Sign In + Create Account + One-Time Gmail OTP)
// and Owner Login (2-Step Gmail OTP + Password + 3-Slot Session Limit).
// Routes Customer accounts strictly to ./customer.html and Owner accounts
// strictly to ./dashboard.html.
// ============================================================================

import { initLoginController } from "./loginController";

initLoginController({
  onAuthenticated: (session) => {
    if (session.role === "customer") {
      window.location.href = "./customer.html";
      return;
    }
    if (session.role === "staff") {
      window.location.href = "./staff.html";
      return;
    }
    window.location.href = "./dashboard.html";
  },
});
