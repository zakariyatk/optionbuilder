# Sample historical option data

`spy-options-dolthub.csv`: end-of-day SPY option quotes for the Backtesting
section's **Load SPY sample data** button (US builder).

- **Source:** DoltHub, `post-no-preference/options` (table `option_chain`) for
  the option quotes and `post-no-preference/stocks` (table `ohlcv`) for SPY's
  daily close: <https://www.dolthub.com/repositories/post-no-preference/options>
- **License:** Creative Commons Attribution-ShareAlike 4.0 International
  (CC BY-SA 4.0), <https://creativecommons.org/licenses/by-sa/4.0/>. This file
  is an adapted extract (reformatted, mid price added) and is shared under the
  same license.
- **Columns:** `date, expiry, type (CE/PE), strike, mid, bid, ask, underlying`.
  `mid` is the mid of the end-of-day bid and ask: a real quote, not a trade
  and not a model price. The app labels results built on it as quote-based.
- **Coverage:** SPY, 2024-04-01 to 2026-12-07: 95,807 quotes on 675 trading
  days, 613 of them with option data (DoltHub has none for the rest). Each day
  holds about 19 strikes on 3-4 expiries between roughly 11 and 60 days out,
  so enter trades at least 11 days before expiry (the app offers 14).
- **Sparse per-contract quotes:** DoltHub records a rolling grid of strikes
  (about ±20% of spot) on a rolling set of expiries, both re-centred daily, so
  a contract held for a month is typically quoted on only 1-3 days of its life.
  Entries always fill at the contract's own quote. On a later day with no quote
  of its own, the backtester values it from that day's quoted chain: implied
  volatility at the same moneyness and expiry (forward from put-call parity,
  interpolated across strikes and in total variance across expiries), never
  below intrinsic. Re-pricing a whole hidden expiry this way matches its real
  quotes to a median $0.14 (1.1%). Trades marked this way are flagged.
  (Carrying the last quote forward instead, as earlier versions did, froze each
  position at its entry price: drawdowns and stops never showed, e.g. through
  April 2025, and profit factors read in the hundreds.)
- **Gaps:** no option data 2024-07-30 to 2024-08-09, so the August and
  September 2024 monthly cycles are skipped.

Refresh or fetch another symbol with:

    NODE_USE_ENV_PROXY=1 node scripts/fetch-dolthub-options.mjs SPY 2024-04-01 2026-12-31 frontend/public/sample-data/spy-options-dolthub.csv

(`NODE_USE_ENV_PROXY=1` only matters behind an HTTPS proxy.)
