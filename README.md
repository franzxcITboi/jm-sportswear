# JM Maker Sportswear — Business & Inventory System

Thesis web application for JM Maker Sportswear. The production app is hosted on Vercel and uses Supabase for authentication, PostgreSQL, storage, and real-time synchronization.

- **Production:** [jm-maker-sportswear-ph.vercel.app](https://jm-maker-sportswear-ph.vercel.app)
- **Supabase project:** `jm-maker-sportswear`

## Requirements

- Node.js 22.12 or newer
- npm

## Local Development

```powershell
npm ci
Copy-Item .env.example .env.local
```

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env.local` using the public project URL and publishable/anon key from the Supabase dashboard. Then start the app:

```powershell
npm run dev
```

Open `http://localhost:5173`. If Supabase variables are missing, development can use local browser storage instead of shared cloud data.

## Production Deployment

Vercel builds this Vite multi-page app from the `main` branch:

| Setting | Value |
| --- | --- |
| Framework | Vite |
| Build command | `npm run build` |
| Output directory | `dist` |
| Supabase environment variables | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` |

Set the two Supabase variables in Vercel's Production and Preview environments, then redeploy. They are public client configuration; never put a Supabase `service_role`, `sb_secret_...`, SMTP password, or database password in a `VITE_*` variable.

The Gmail OTP Edge Function requires SMTP secrets configured in Supabase Edge Function secrets. See [.env.example](./.env.example) for the variable names. Do not commit `.env.local` or real secrets.

Build locally with:

```powershell
npm run build
npx --yes -p typescript tsc --noEmit
```

Database migrations live in `supabase/migrations/`. Before applying migrations to an existing or production project, compare its migration history and take a backup; do not replay SQL blindly.

## Pages

| URL | Purpose |
| --- | --- |
| `/index.html` | Owner/Manager login and account setup |
| `/dashboard.html` | Owner/Manager dashboard |
| `/buyer.html?token=...` | Token-gated buyer payment-proof upload |

## Project Structure

```text
index.html, dashboard.html, buyer.html   # Page entry points
public/images/                           # Logo & showcase photo
src/config/       # Constants and storage keys
src/types/        # TypeScript interfaces
src/store/        # Application state and persistence
src/utils/        # Formatters, calculations, DOM helpers, logging
src/components/   # Shared UI components
src/services/     # Authentication, Supabase, and payment services
src/pages/        # Login, dashboard, and buyer controllers
src/modules/      # Dashboard modules
src/styles/       # Login, buyer, and dashboard stylesheets
supabase/         # Database migrations and Edge Functions
```
