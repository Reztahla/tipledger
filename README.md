# TipLedger

An offline-first progressive web app for restaurant servers to log shifts and tips, and to track payouts against what the restaurant still owes them.

Live: https://tipledger.vercel.app (sign-in only; the app has no public sign-up)

## Why I built it

Tips at a restaurant are often paid out later and in pieces, by e-transfer and cash. A spreadsheet loses track of which payout covers which shifts. TipLedger keeps an append-only ledger in integer cents, so the "due back" balance always reconciles and every change is auditable.

## What it does

- **Shifts:** log hours, role (normal or supervisor), tips, cash and notes. Wage rates are snapshotted per shift so later rate changes don't rewrite history.
- **Payouts:** record payouts and allocate them against the balance, either to named shifts or by a carry-forward rule that settles the oldest balance first.
- **Calendar and analytics:** month view, weekly and yearly reports, and a tax-year summary.
- **Schedule sync:** an optional Supabase Edge Function imports planned shifts from a calendar (ICS) feed, so shifts can be pre-filled and checked off after they are worked.
- **Offline use:** drafts are stored in IndexedDB (Dexie) and synced when the connection returns. Installable as a home-screen app on iOS.
- **Backups:** `tools/backup` holds an encrypted Postgres backup and restore-verification tool.

## Stack

- React 19, TypeScript, Vite, TanStack Query, React Router, Zod, ECharts
- Supabase: Postgres with row-level security, SQL functions for every money-changing write, and Edge Functions (Deno)
- Vitest and Testing Library for unit tests, pgTAP for database tests, Playwright and axe for end-to-end and accessibility tests
- Vercel for hosting; GitHub Actions for CI

Design choices worth a look:

- All writes go through `security definer` SQL functions. Browser roles hold no direct table write privileges (`supabase/migrations`).
- Money is stored as integer cents and checked by database constraints. The UI formats it through a single function.
- The database has its own test suite (`supabase/tests/database`) covering row-level security, audit immutability and ledger allocation.

## Run it locally

You need Node 22+ and Docker (for the local Supabase stack).

```bash
npm ci
npx supabase start          # local Postgres, Auth, API on 127.0.0.1:54321
npx supabase db reset       # applies migrations and supabase/seed.sql (synthetic data)
cp .env.example .env.local  # then fill in the two values below
```

Set these in `.env.local`, using the URL and publishable key printed by `npx supabase status`:

```
VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_PUBLISHABLE_KEY=<publishable key from supabase status>
```

Then run `npm run dev` and open http://127.0.0.1:5173. The seed file creates two synthetic users; see `supabase/seed.sql`.

## Checks

```bash
npm run verify      # lint, typecheck, unit tests, production build
npm run test:db     # pgTAP database tests (needs the local Supabase stack)
npm run test:e2e    # Playwright end-to-end tests
```

Note: a few `tools/backup` tests assume a Linux filesystem and fail on macOS, where `/var` is a symlink. They pass in CI on Ubuntu.

## Data

This repository contains no real data. `supabase/seed.sql` and all test fixtures are synthetic. The version running at tipledger.vercel.app is a private deployment with its own Supabase project and credentials, none of which are in this repository.

## Related

- [TipLedger House](https://github.com/Reztahla/tipledger-house-public): the same ledger extended with organizations, where a manager gets read-only access to staff ledgers.

## License

MIT. See [LICENSE](LICENSE).
