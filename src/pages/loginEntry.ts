// ============================================================================
// JM MAKER SPORTSWEAR — UNIFIED PORTAL LOGIN ENTRY POINT (LOCAL PROTOTYPE)
// Initializes Customer Login (Sign In + Create Account) and Owner Login.
// Routes Customer accounts strictly to ./customer.html and Owner accounts
// strictly to ./dashboard.html. Zero external cloud authentication calls.
// ============================================================================

import { initLocalLoginController } from "./localLoginController";

initLocalLoginController({
  onAuthenticated: (session) => {
    if (session.role === "customer") {
      window.location.href = "./customer.html";
      return;
    }
    window.location.href = "./dashboard.html";
  },
});
