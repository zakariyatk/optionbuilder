# AddStock · ADD DOTS

*Your Stocks. Your Strategy.*

A workspace for building and analysing NSE options strategies: live option chains
via Upstox, payoff graphs at expiry and on any target date, position Greeks,
broker margin, and a daily market report with image and Instagram export.

Live at <https://optionbuilder.adddots.com/>.

## Features

- **Strategy Builder** – add legs from the chain (B / S), from 9 one-click templates
  (spreads, straddles, strangles, iron condor / butterfly) or by hand; options,
  futures and stock legs (covered calls).
- **Payoff chart** – expiry and Black-Scholes target-date curves, breakevens, zoom/pan.
- **Backtesting** – below the payoff chart: rebuilds the strategy on every chosen
  historical expiry (same side, lots, % or points from spot, expiry in sequence) from
  traded prices of expired NSE contracts (Upstox Expired Instruments API, needs Upstox
  Plus), or from an imported CSV (any market, including the US). Expiry, target, stop,
  time and per-leg premium exits; brokerage, charges and slippage; stats, equity /
  annual / monthly / drawdown / trade charts, and a trade table with CSV / Excel export.
  Never substitutes model prices: missing trades are skipped or flagged.
- **Risk metrics** – max profit / loss, risk:reward, net credit/debit, live Upstox
  SPAN + exposure margin (or a labelled estimate), and Delta / Gamma / Theta / Vega.
- **Saved strategies** – the working strategy survives reloads; name and save up to 50.
- **Option chain** – ITM / ATM shading, unusual-activity detection (OI walls, volume
  surges, build-ups), IV and volume columns, manual-premium mode when offline.
- **P&L Report** – live P&L of your Zerodha positions and holdings, with CSV export.
- **Daily Report** – max-OI support/resistance for the monthly and December expiries,
  PCR, FII/DII flows, global cues with an India-centric sentiment read, condensed
  news; export as PNG/JPG or a 7-slide Instagram carousel (with Google Drive upload).
- Light / dark theme, mobile layout, keyboard and screen-reader friendly.

## Project layout

```
frontend/        React 19 + TypeScript + Vite + Tailwind v4 (the app)
  src/api/         typed client for the PHP backend
  src/domain/      pure logic: Black-Scholes, payoff, Greeks, chain analysis, templates (unit-tested)
  src/components/  UI
  src/features/    Daily Report, Instagram carousel
  src/store/       strategy state (zustand, persisted)
  mock/            offline backend with recorded market data for `npm run dev:mock`
api/             PHP 8.1+ backend: auth, Upstox OAuth, chain, margin, report data
deploy/          web-root .htaccess (security headers, caching)
scripts/         release packaging
```

## Develop

Requires Node 20+.

```bash
cd frontend
npm install
npm run dev:mock     # full UI on recorded data — no PHP, broker or market hours needed
npm run dev          # against a real backend (see below)
```

Open <http://localhost:5173/>. In mock mode any password opens the app.

To run against the real PHP backend locally:

```bash
# from the repo root, with PHP 8.1+ installed
php -S localhost:8080 -t . api/index.php
```

`npm run dev` proxies `/api` to `VITE_API_PROXY` (default
`http://localhost:8080`). With no password configured the backend allows
requests from localhost only.

### Quality checks

```bash
npm run typecheck   # TypeScript, strict
npm run lint        # ESLint
npm test            # Vitest — pricing, payoff, Greeks, chain analysis, templates
```

## Configure

Copy `api/config.example.php` and fill it in. Best location is **above the web
root** as `optionbuilder-config.php` (on Hostinger: `/home/<user>/domains/<domain>/optionbuilder-config.php`, next to `public_html`),
where it can never be served. `api/config.php` also works (blocked by `.htaccess`),
or point `OB_CONFIG_FILE` at it.

**Supabase sign-in (recommended).** Set `supabase_url`, `supabase_key` (the
project's publishable or anon key, never the secret one) and `allowed_emails`.
The login page then offers **Continue with Google** only (on the web, in the
Windows app and in the Android app), and the password login is switched off. The
backend checks each Supabase access token with Supabase and only lets in the
listed addresses, so the project can be shared with other apps. Note that Google
sign-in creates a Supabase user the first time someone signs in, even when the
allowlist then refuses them.

In the Supabase dashboard:
- Authentication → Sign In / Providers → **Google**: enable it with a Google Cloud
  OAuth client (Web application) whose redirect URI is
  `https://<project-ref>.supabase.co/auth/v1/callback`.
- Authentication → URL Configuration → **Redirect URLs**: add
  `https://optionbuilder.adddots.com/**`, `addstock://auth/callback` (Windows app)
  and `http://localhost:5173/**` for development.

To try it with the mock backend, set `MOCK_SUPABASE_URL` and `MOCK_SUPABASE_KEY`
before `npm run dev:mock`.

**Upstox without the daily login (optional).** Upstox access tokens die at
03:30 IST, so Connect is needed once per trading day. Set
`upstox_analytics_token` to a read-only Analytics Token (Upstox Developer Apps
→ Analytics → Generate Token, valid one year) and quotes, charts, the option
chain, OI and the daily report stay live without it. Broker margin still
needs Connect; until then the app shows its margin estimate.

**Zerodha for the account side (optional).** Market data — quotes, charts,
the option chain, OI and the daily report — always comes from Upstox. Set
`kite_api_key` and `kite_api_secret` (Kite Developer → your app; the free
Personal plan is enough) and the account APIs move to Zerodha: today that is
broker margin, from `/margins/basket`. Register
`https://<your-domain>/api/auth/zerodha/callback` as the Kite app's Redirect
URL, and click **Connect Zerodha** in the header once a day (Kite logins end at
06:00 IST). With the Upstox analytics token set, that is the only daily login.
Legs carry Upstox instrument keys, so `api/lib/kite.php` matches each to its
Zerodha contract by underlying, expiry, strike and type.

**P&L Report** (Invest → P&L Report, `#pnl`) also reads the Zerodha account:
positions (realised, unrealised, M2M) and holdings (P&L against average cost,
today's change), refreshed every 15 s, with a CSV download. It is built from
Kite's `/portfolio/positions` and `/portfolio/holdings`; historical statements
(tax P&L, past years) exist only in Zerodha Console, which has no API.

**Password (fallback).** Used only while Supabase sign-in is not set up. Store a
password **hash**, not the password:

```bash
php -r "echo password_hash('your-password', PASSWORD_DEFAULT), PHP_EOL;"
```

## Release & deploy

```bash
cd frontend
npm run release
```

This type-checks, lints, tests, builds, and assembles `release/optionbuilder/`.
Upload its contents to `public_html/opbuilder/`, the folder of the
`optionbuilder.adddots.com` subdomain (pushes to `main` deploy there
automatically). The release never contains
`config.php` or anything from `api/data/`, so the live token and config on the
server are left alone.

The server needs PHP 8.1+ with cURL, and `api/data/` (or your `data_dir`) writable.

## Security model

- Google sign-in through Supabase, limited to an email
  allowlist, the token checked server-side with Supabase, or a single shared password
  (bcrypt hash supported) when Supabase is not set up. Sessions expire after 12 h,
  5 failed logins per IP lock that IP out for 15 minutes.
- The backend refuses remote requests if no login method is configured.
- Upstox OAuth uses a `state` parameter bound to the session.
- POST routes require `X-Requested-With` and a same-origin `Origin` (CSRF), on top
  of `SameSite=Lax` session cookies.
- CSP, `X-Frame-Options: DENY`, `nosniff` and a strict referrer policy on all pages.
- Broker token and cache live in `api/data/` (blocked from the web) or a `data_dir`
  outside the web root.

*AddStock is an analysis tool, not investment advice.*
