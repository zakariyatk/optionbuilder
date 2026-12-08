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
- **Coverage:** SPY trading days from 2024-04-01 to 2026-07-27 (partial: the
  download for later days is still to be finished). The database records about 19 strikes on 3 expiries per day,
  and which ones changes from day to day, so a contract often has no quote on
  some days of its life. The backtester flags those days instead of filling
  them in.

Refresh or fetch another symbol with:

    NODE_USE_ENV_PROXY=1 node scripts/fetch-dolthub-options.mjs SPY 2024-04-01 2026-12-31 frontend/public/sample-data/spy-options-dolthub.csv

(`NODE_USE_ENV_PROXY=1` only matters behind an HTTPS proxy.)
