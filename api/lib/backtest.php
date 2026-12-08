<?php
declare(strict_types=1);

require_once __DIR__ . '/upstox.php';
require_once __DIR__ . '/cache.php';

/**
 * Historical data for the strategy backtester, from Upstox's Expired
 * Instruments API (expired NSE option and futures contracts with their
 * traded candles). Upstox serves these on the Upstox Plus plan only; without
 * it every call answers UDAPI1149, which the app reports as such.
 *
 * Nothing here is modelled or filled in: candles are passed through as
 * traded. Expired data never changes, so it is cached for a long time.
 */

const OB_BT_TTL_EXPIRED = 30 * 86400;
const OB_BT_INTERVALS = ['day' => ['days', 1, 360], '30minute' => ['minutes', 30, 85]];

final class ObUpstoxPlusRequired extends RuntimeException {}
final class ObUpstoxRateLimited extends RuntimeException {}

/** GET from Upstox, telling "needs Upstox Plus" and "slow down" apart from other failures. */
function ob_bt_get(string $path, array $params = [], string $base = OB_UPSTOX_API): array
{
    $url = $base . $path . ($params ? '?' . http_build_query($params) : '');
    $res = ob_http_request('GET', $url, ob_upstox_headers(true), null, 30);
    if ($res['status'] === 401) {
        ob_upstox_unauthorized();
    }
    if (str_contains((string) $res['body'], 'UDAPI1149')) {
        throw new ObUpstoxPlusRequired('Upstox serves expired contracts on the Upstox Plus plan only');
    }
    if ($res['status'] === 429) {
        throw new ObUpstoxRateLimited('Upstox rate limit reached');
    }
    if ($res['status'] < 200 || $res['status'] >= 300) {
        $json = json_decode((string) $res['body'], true);
        $msg = $json['errors'][0]['message'] ?? null;
        throw new RuntimeException("Upstox $path failed ({$res['status']})" . (is_string($msg) ? ": $msg" : ''));
    }
    $json = json_decode((string) $res['body'], true);
    return is_array($json) ? $json : [];
}

/** Every expired expiry Upstox has for a symbol, ascending (YYYY-MM-DD). */
function ob_bt_expiries(string $symbol): array
{
    $key = ob_resolve_instrument_key($symbol);
    return ob_cached("bt:expiries:$key", function () use ($key): array {
        $json = ob_bt_get('/expired-instruments/expiries', ['instrument_key' => $key]);
        $out = [];
        foreach (($json['data'] ?? []) as $d) {
            if (is_string($d) && preg_match('/^\d{4}-\d{2}-\d{2}/', $d)) {
                $out[substr($d, 0, 10)] = true;
            }
        }
        $out = array_keys($out);
        sort($out);
        return $out;
    }, 12 * 3600);
}

/** Expired option (and futures) contracts on one expiry. */
function ob_bt_contracts(string $symbol, string $expiry): array
{
    $key = ob_resolve_instrument_key($symbol);
    return ob_cached("bt:contracts:$key:$expiry", function () use ($key, $expiry): array {
        $out = [];
        $add = static function (array $rows) use (&$out, $expiry): void {
            foreach ($rows as $c) {
                $type = (string) ($c['instrument_type'] ?? '');
                $ik = (string) ($c['instrument_key'] ?? '');
                if ($ik === '' || !in_array($type, ['CE', 'PE', 'FUT'], true)) {
                    continue;
                }
                $out[] = [
                    'key' => $ik,
                    'type' => $type,
                    'strike' => $type === 'FUT' ? 0 : (float) ($c['strike_price'] ?? 0),
                    'expiry' => $expiry,
                    'lotSize' => isset($c['lot_size']) ? (int) $c['lot_size'] : null,
                    'name' => (string) ($c['trading_symbol'] ?? $ik),
                ];
            }
        };
        $add(ob_bt_get('/expired-instruments/option/contract', ['instrument_key' => $key, 'expiry_date' => $expiry])['data'] ?? []);
        // Weekly expiries have no futures; a failure there must not lose the options.
        try {
            $add(ob_bt_get('/expired-instruments/future/contract', ['instrument_key' => $key, 'expiry_date' => $expiry])['data'] ?? []);
        } catch (ObUpstoxRateLimited $e) {
            throw $e;
        } catch (ObNotAuthenticated $e) {
            throw $e;
        } catch (Throwable) {
        }
        return $out;
    }, OB_BT_TTL_EXPIRED);
}

/** Upstox candle rows ([iso, o, h, l, c, v, oi]) → [t, o, h, l, c, d] keyed by t; d is the exchange date. */
function ob_bt_rows(array $json): array
{
    $out = [];
    foreach (($json['data']['candles'] ?? []) as $c) {
        if (!is_array($c) || count($c) < 5) {
            continue;
        }
        $t = strtotime((string) $c[0]);
        if ($t === false) {
            continue;
        }
        $out[$t] = [$t, (float) $c[1], (float) $c[2], (float) $c[3], (float) $c[4], substr((string) $c[0], 0, 10)];
    }
    return $out;
}

/**
 * [from, to] split into windows of at most $days, so each request stays
 * inside Upstox's per-request history limit.
 *
 * @return list<array{0:string,1:string}>
 */
function ob_bt_windows(string $from, string $to, int $days): array
{
    $out = [];
    $start = new DateTimeImmutable($from);
    $end = new DateTimeImmutable($to);
    while ($start <= $end) {
        $stop = $start->modify('+' . ($days - 1) . ' days');
        if ($stop > $end) {
            $stop = $end;
        }
        $out[] = [$start->format('Y-m-d'), $stop->format('Y-m-d')];
        $start = $stop->modify('+1 day');
    }
    return $out;
}

/** Traded candles of expired contracts between two dates. */
function ob_bt_candles(array $keys, string $from, string $to, string $interval): array
{
    [, , $window] = OB_BT_INTERVALS[$interval];
    $out = [];
    foreach ($keys as $k) {
        $out[$k] = ob_cached("bt:candles:$k:$interval:$from:$to", function () use ($k, $from, $to, $interval, $window): array {
            $rows = [];
            foreach (ob_bt_windows($from, $to, $window) as [$a, $b]) {
                $rows += ob_bt_rows(ob_bt_get('/expired-instruments/historical-candle/' . rawurlencode($k) . "/$interval/$b/$a"));
            }
            ksort($rows);
            return array_values($rows);
        }, OB_BT_TTL_EXPIRED);
    }
    return $out;
}

/** The underlying's candles (index or stock) between two dates. Past windows are cached for long. */
function ob_bt_underlying(string $symbol, string $from, string $to, string $interval): array
{
    [$unit, $n, $window] = OB_BT_INTERVALS[$interval];
    $key = ob_resolve_instrument_key($symbol);
    $today = (new DateTimeImmutable('now', new DateTimeZone('Asia/Kolkata')))->format('Y-m-d');
    $rows = [];
    foreach (ob_bt_windows($from, $to, $window) as [$a, $b]) {
        $rows += ob_cached("bt:under:$key:$interval:$a:$b", function () use ($key, $unit, $n, $a, $b): array {
            return ob_bt_rows(ob_upstox_get('/historical-candle/' . rawurlencode($key) . "/$unit/$n/$b/$a", [], OB_UPSTOX_API_V3));
        }, $b < $today ? OB_BT_TTL_EXPIRED : 300);
    }
    ksort($rows);
    return array_values($rows);
}

/** Routes under /api/backtest/. Answers and exits, or returns when the path isn't one of them. */
function ob_backtest_route(string $path): void
{
    if (!str_starts_with($path, '/api/backtest/')) {
        return;
    }
    $symbol = strtoupper(ob_query('symbol') ?? '');
    if (!preg_match('/^[A-Z0-9&_\-]{1,20}$/', $symbol)) {
        ob_error('An NSE symbol is required', 400);
    }
    $date = static fn(?string $v): bool => $v !== null && (bool) preg_match('/^\d{4}-\d{2}-\d{2}$/', $v);
    $interval = ob_query('interval') ?? 'day';
    if (!isset(OB_BT_INTERVALS[$interval])) {
        ob_error('interval must be day or 30minute', 400);
    }
    if (!ob_has_market_data()) {
        ob_error('NOT_AUTHENTICATED', 401);
    }

    try {
        if ($path === '/api/backtest/expiries') {
            ob_json(['source' => 'upstox', 'expiries' => ob_bt_expiries($symbol)]);
        }
        if ($path === '/api/backtest/contracts') {
            $expiry = ob_query('expiry');
            if (!$date($expiry)) {
                ob_error('expiry (YYYY-MM-DD) is required', 400);
            }
            ob_json(['contracts' => ob_bt_contracts($symbol, $expiry)]);
        }
        $from = ob_query('from');
        $to = ob_query('to');
        if (!$date($from) || !$date($to) || $from > $to) {
            ob_error('from and to (YYYY-MM-DD, from ≤ to) are required', 400);
        }
        if ($path === '/api/backtest/underlying') {
            ob_json(['bars' => ob_bt_underlying($symbol, $from, $to, $interval)]);
        }
        if ($path === '/api/backtest/candles') {
            $keys = array_values(array_unique(array_filter(explode(',', ob_query('keys') ?? ''))));
            if (!$keys || count($keys) > 8) {
                ob_error('1 to 8 contract keys are required', 400);
            }
            foreach ($keys as $k) {
                if (!preg_match('/^[A-Z_]{2,12}\|[\w\- ]{1,40}(\|[\w\-]{1,20})?$/', $k)) {
                    ob_error('Invalid contract key', 400);
                }
            }
            ob_json(['bars' => ob_bt_candles($keys, $from, $to, $interval)]);
        }
    } catch (ObUpstoxPlusRequired $e) {
        ob_error('UPSTOX_PLUS_REQUIRED', 403, $e->getMessage());
    } catch (ObUpstoxRateLimited $e) {
        header('Retry-After: 5');
        ob_error('RATE_LIMITED', 429, $e->getMessage());
    } catch (ObNotAuthenticated) {
        ob_error('NOT_AUTHENTICATED', 401);
    } catch (Throwable $e) {
        ob_error('Failed to fetch historical data', 502, $e->getMessage());
    }
    ob_error('Not found: ' . $path, 404);
}
