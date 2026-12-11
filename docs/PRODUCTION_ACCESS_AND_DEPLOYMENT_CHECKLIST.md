# JM Maker Sportswear — Production Access & Deployment Checklist

Deployment architecture, hosting configuration, production hardening, rollback instructions, and presentation-day access checklist.

---

## 1. Current Deployment Status & Hosting Profile

| Field | Current Verified State |
| --- | --- | --- |
| **Current Run Mode** | Vercel static hosting connected to Supabase Cloud; local Vite is used for development |
| **Hosting Platform** | Vercel |
| **Hosting Project Name** | `jm-maker-sportswear` |
| **Production URL** | `https://jm-maker-sportswear-ph.vercel.app` |
| **Preview / Staging URL** | Vercel-generated preview deployments |
| **Connected Git Repo & Branch** | `https://github.com/franzxcITboi/jm-sportswear.git` (`main`) |
| **Framework Preset** | Vite (multi-page static app) |
| **Build Command** | `npm run build` |
| **Output Directory** | `dist` |
| **Node.js Version** | Verified on `v26.13.0`; project requires Node.js 22.12 or newer |
| **Entry HTML Pages Built** | `index.html`, `dashboard.html`, `buyer.html` (defined in `vite.config.ts`) |
| **Custom Domain / DNS / SSL** | Vercel HTTPS hostname; no separate custom domain recorded |

Production routes (`/`, `/index.html`, `/dashboard.html`, and `/buyer.html`) returned HTTP 200 on 2026-12-11. The local production build and TypeScript check also passed on that date.

---

## 2. Required Production Environment Variables

Configure these exact two variables inside your hosting provider's **Project Settings → Environment Variables** (for both Production and Preview environments):

| Environment Variable | Value Source | Public / Secret |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | `https://sarlozgvoktmwrksxnst.supabase.co` *(Supabase → Project Settings → Data API)* | Public endpoint |
| `VITE_SUPABASE_ANON_KEY` | Publishable / `anon` public key from *Supabase → Project Settings → API Keys* | Public (RLS-enforced) |

> **NEVER** add `service_role`, `sb_secret_`, or Database Password to hosting frontend `VITE_*` variables!

---

## 3. Supabase Production Configuration Checklist

The following production state was verified on 2026-12-11. Repeat these checks after schema or hosting changes:

- [x] **Migrations 001–023:** The Phase 10 report confirms migrations `202612110022` and `202612110023` are recorded in the linked production project. Migration `202612110023` was applied and registered after the normal push was blocked by remote-only migration history; do not repair or replay migration history blindly.
- [x] **Row Level Security and grants:** The report confirms RLS is enabled on all 23 public tables and validates selected authenticated/anonymous grants. Anonymous access is intentionally scoped for buyer payment-proof uploads; it is not equivalent to unrestricted table access.
- [ ] **Realtime Replication:** Confirm the required operational tables remain enabled under **Database → Publications → `supabase_realtime`** after any project restore or migration.
- [ ] **Authentication → URL Configuration Updated:**
  - **Site URL:** Set to your production HTTPS URL (e.g., `https://your-app.vercel.app`).
  - **Additional Redirect URLs:** Add:
    - `https://your-app.vercel.app/index.html`
    - `https://your-app.vercel.app/dashboard.html`
    - `https://your-app.vercel.app/buyer.html`
    - `http://localhost:5173/**` *(keep for local dev)*
- [ ] **Authentication → Sign In / Providers → Email:**
  - **Enable Email provider:** **ON**
  - **Confirm email:** **OFF** for classroom/defense demo; switch to **ON** for real shop production rollout.
- [ ] **Buyer Link Base URL Verification:** `paymentAdapter.buildVerificationUrl(token)` uses `window.location.origin`; test a generated link and confirm it points to `https://jm-maker-sportswear-ph.vercel.app/buyer.html?token=...` (not `localhost`).

---

## 4. Remaining Production Hardening (Before General Customer Use)

The demo site is live. Complete these additional steps before using it with real customers:

- [x] **Remove Demo Credentials from `README.md`:** The README now contains setup and deployment instructions without publishing a default password or PIN.
- [ ] **Harden `OWNER_SECURITY_PIN` (`src/services/authService.ts` lines 28–29 & `index.html` lines 165, 210):** Remove the PIN hint from HTML placeholders/error messages, disable public Owner self-registration (or move invite validation to a Supabase Edge Function), and rotate the PIN.
- [x] **Disable Local Fallback Password in Production Builds:** Production builds clear legacy local credentials and require Supabase authentication; browser-local authentication is limited to development builds.
- [ ] **Provision Cloud Staff Auth Accounts:** For multi-device staff usage in production, create real `auth.users` accounts linked to `staff_members.auth_user_id` rather than local passwords.
- [ ] **Enable 2FA on All Admin Accounts:** Turn on 2FA on GitHub, Google, Supabase, and your hosting account, and store recovery codes in a password manager.

---

## 5. Custom Domain, DNS & Renewal Tracker (Optional Future Step)

If JM Maker Sportswear later purchases a custom domain (e.g., `jmmakersportswear.ph` or `.com`), record non-secret operational info here and credentials in your password manager:

| Item | Record Value |
| --- | --- |
| **Domain Name** | `[None yet]` |
| **Registrar** | `[e.g., Cloudflare Registrar / Namecheap / GoDaddy]` |
| **DNS Records** | `A` / `CNAME` pointing to hosting provider per dashboard instructions |
| **SSL Certificate** | Automatic HTTPS (Let's Encrypt / Edge SSL) — verify `HTTPS Redirect = ON` |
| **Registration / Renewal Date** | `[YYYY-MM-DD — set calendar reminder 30 days prior]` |
| **Auto-Renew Enabled?** | `[ ] Yes` |

---

## 6. Deployment & Rollback Steps

### Deploying Updates
1. Verify locally:
   ```powershell
   npx --yes -p typescript tsc --noEmit
   npm run build
   ```
2. Push to `main`:
   ```powershell
   git add .
   git commit -m "Release description"
   git push origin main
   ```
3. Watch the hosting dashboard build turn **Ready** and run a quick smoke test on `/index.html`, `/dashboard.html`, and a test `/buyer.html?token=...` link.

### Instant Rollback if a Deployment Fails
- **Hosting Dashboard Rollback (Fastest — ~10 seconds):** Open **Deployments** in Vercel / Netlify / Cloudflare Pages → locate the last green deployment → click **Promote to Production / Rollback**.
- **Git Revert Rollback:** Run `git revert <bad-commit-hash> && git push origin main` to trigger a clean rebuild of the previous working commit.

---

## 7. Final Capstone Presentation & Handoff Sign-Off

- [ ] Latest commit pushed to `https://github.com/franzxcITboi/jm-sportswear.git` (`main`)
- [ ] All groupmates' laptops ran `git pull origin main && npm install` and have `.env.local` configured
- [ ] Supabase project `jm-maker-sportswear` (`sarlozgvoktmwrksxnst`) is **Active** (not paused)
- [ ] Owner/Manager login tested end-to-end on live Supabase (`index.html` → `dashboard.html`)
- [ ] Fresh JSON backup downloaded and copied to USB + secondary laptop
- [ ] Print-ready documentation (`docs/SYSTEM_EXPLANATION_PAPER.html`) exported to PDF for defense
- [ ] All master account passwords, DB password, and 2FA recovery codes stored safely in a password manager
