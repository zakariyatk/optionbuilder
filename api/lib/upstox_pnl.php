<?php
declare(strict_types=1);

require_once __DIR__ . '/upstox.php';

/**
 * Live P&L from the Upstox account for the P&L Report: open and closed-today
 * positions (F&O, intraday and delivery trades), long-term holdings and funds,
 * read with today's Upstox login (account APIs don't accept the analytics token).
 *
 * Upstox has no API for past P&L statements here, so this is the account as it
 * stands now: today's realised P&L plus open positions. Earlier days come from
 * the history file (auto-saved days and uploaded tradebooks).
 */

/**
 * The P&L page's segment for an exchange (NSE, NFO, MCX…) or an Upstox
 * instrument key's segment prefix (NSE_EQ, NSE_FO, MCX_FO…): equity (cash),
 * F&O (equity and currency derivatives) or commodity.
 */
function ob_pnl_segment(string $exchange): string
{
    $x = strtoupper($exchange);
    return match (true) {
        in_array($x, ['NFO', 'BFO', 'CDS', 'BCD', 'NSE_FO', 'BSE_FO', 'NCD_FO', 'BCD_FO'], true) => 'fo',
        in_array($x, ['MCX', 'NCO', 'NCDEX', 'MCX_FO', 'NSE_COM'], true) => 'commodity',
        default => 'equity',
    };
}

/** Segment of an Upstox row: its instrument key's prefix is exact; the exchange name is the fallback. */
function ob_upstox_row_segment(array $row): string
{
    $key = (string) ($row['instrument_token'] ?? $row['instrument_key'] ?? '');
    $prefix = str_contains($key, '|') ? strstr($key, '|', true) : '';
    return ob_pnl_segment($prefix !== '' ? $prefix : (string) ($row['exchange'] ?? ''));
}

/** Upstox product codes as the page shows them. */
function ob_upstox_product(string $p): string
{
    return match (strtoupper($p)) {
        'D' => 'Delivery',
        'I' => 'Intraday',
        'CO' => 'Cover order',
        'MTF' => 'MTF',
        default => $p,
    };
}

function ob_upstox_pnl(): array
{
    $positions = ob_upstox_get('/portfolio/short-term-positions')['data'] ?? [];
    $holdings = ob_upstox_get('/portfolio/long-term-holdings')['data'] ?? [];
    try {
        $funds = ob_upstox_funds(ob_upstox_get('/user/get-funds-and-margin')['data'] ?? []);
    } catch (ObNotAuthenticated $e) {
        throw $e;
    } catch (Throwable) {
        // Funds are a nice-to-have here (Upstox serves them only 5:30 AM to midnight); P&L still shows.
        $funds = null;
    }

    $sym = static fn(array $r): string => strtoupper((string) ($r['tradingsymbol'] ?? $r['trading_symbol'] ?? ''));

    // Holdings first: shares sold from them today are settled against their cost below.
    $holdingBy = [];
    foreach ($holdings as $x) {
        $holdingBy[strtoupper((string) ($x['exchange'] ?? '')) . ':' . $sym($x)] = $x;
    }

    $pos = [];
    $t = ['pnl' => 0.0, 'realised' => 0.0, 'unrealised' => 0.0, 'm2m' => 0.0];
    foreach ($positions as $p) {
        $row = ob_upstox_position_pnl($p, $holdingBy);
        foreach ($t as $k => $_) {
            $t[$k] += $row[$k];
        }
        $pos[] = $row;
    }

    $hold = [];
    $h = ['invested' => 0.0, 'current' => 0.0, 'pnl' => 0.0, 'dayChange' => 0.0];
    foreach ($holdings as $x) {
        // Settled + T1 (bought yesterday, not yet delivered), minus what was sold
        // today: that sale is booked as realised P&L in positions, not here.
        $qty = (int) ($x['quantity'] ?? 0) + (int) ($x['t1_quantity'] ?? 0) - (int) ($x['cnc_used_quantity'] ?? 0);
        if ($qty <= 0) {
            continue;
        }
        $avg = (float) ($x['average_price'] ?? 0);
        $last = (float) ($x['last_price'] ?? 0);
        $close = (float) ($x['close_price'] ?? 0);
        $row = [
            'symbol' => $sym($x),
            'exchange' => (string) ($x['exchange'] ?? ''),
            'quantity' => $qty,
            'average' => $avg,
            'last' => $last,
            'invested' => round($avg * $qty, 2),
            'current' => round($last * $qty, 2),
            'pnl' => round(($last - $avg) * $qty, 2),
            'dayChange' => $close > 0 ? round(($last - $close) * $qty, 2) : 0.0,
            'dayChangePct' => $close > 0 ? round(($last - $close) / $close * 100, 2) : 0.0,
        ];
        foreach ($h as $k => $_) {
            $h[$k] += $row[$k];
        }
        $hold[] = $row;
    }

    usort($pos, static fn(array $a, array $b): int => [$a['quantity'] === 0, $a['symbol']] <=> [$b['quantity'] === 0, $b['symbol']]);
    usort($hold, static fn(array $a, array $b): int => $b['current'] <=> $a['current']);

    return [
        'positions' => $pos,
        'holdings' => $hold,
        'funds' => $funds,
        'totals' => [
            'positions' => array_map(static fn(float $v): float => round($v, 2), $t),
            'holdings' => array_map(static fn(float $v): float => round($v, 2), $h),
        ],
        'at' => (int) round(microtime(true) * 1000),
    ];
}

/**
 * Funds per segment from /user/get-funds-and-margin: equity (which also funds
 * F&O) and commodity. Since Upstox merged the two, commodity reads as zeros, so
 * an all-zero segment is treated as not in use.
 *
 * @return array{equity: ?array, commodity: ?array}
 */
function ob_upstox_funds(array $data): array
{
    $one = static function (mixed $seg): ?array {
        if (!is_array($seg)) {
            return null;
        }
        $available = (float) ($seg['available_margin'] ?? 0);
        $used = (float) ($seg['used_margin'] ?? 0);
        if ($available == 0 && $used == 0) {
            return null;
        }
        return [
            'available' => round($available, 2),
            'used' => round($used, 2),
            'openingBalance' => round((float) ($seg['notional_cash'] ?? 0), 2),
            'collateral' => 0.0,
        ];
    };
    return ['equity' => $one($data['equity'] ?? null), 'commodity' => $one($data['commodity'] ?? null)];
}

/**
 * One net position's P&L from its buy / sell values rather than Upstox's own
 * `realised` / `unrealised` fields, so closed and open parts split the same way
 * for every product:
 *
 *   P&L        = (sell value − buy value) + net qty × LTP × multiplier
 *   unrealised = net qty × (LTP − average price) × multiplier   (the open part)
 *   realised   = P&L − unrealised                               (the closed part)
 *   today/M2M  = (day sell value − day buy value)
 *                + (net qty × LTP − overnight qty × yesterday's close) × multiplier
 *
 * A delivery sale from holdings has no buy side today, so it is realised
 * against the holding's average cost instead of against the LTP.
 *
 * @param array<string,array> $holdingBy "EXCHANGE:SYMBOL" => Upstox holding
 */
function ob_upstox_position_pnl(array $p, array $holdingBy): array
{
    $f = static fn(string $k): float => (float) ($p[$k] ?? 0);
    $m = $f('multiplier') ?: 1.0;
    $qty = (int) ($p['quantity'] ?? 0);
    $last = $f('last_price');
    $avg = $f('average_price');
    $symbol = strtoupper((string) ($p['tradingsymbol'] ?? $p['trading_symbol'] ?? ''));
    $exchange = (string) ($p['exchange'] ?? '');
    $segment = ob_upstox_row_segment($p);
    $buyQty = (int) ($p['day_buy_quantity'] ?? 0) + (int) ($p['overnight_buy_quantity'] ?? 0);
    $sellQty = (int) ($p['day_sell_quantity'] ?? 0) + (int) ($p['overnight_sell_quantity'] ?? 0);

    $hasValues = isset($p['buy_value']) || isset($p['sell_value']);
    $pnl = $hasValues ? ($f('sell_value') - $f('buy_value')) + $qty * $last * $m : $f('pnl');
    $unrealised = $qty !== 0 ? $qty * ($last - $avg) * $m : 0.0;
    $realised = $pnl - $unrealised;

    $hasDay = isset($p['day_buy_value']) || isset($p['day_sell_value']);
    $m2m = $hasDay
        ? ($f('day_sell_value') - $f('day_buy_value')) + ($qty * $last - (int) ($p['overnight_quantity'] ?? 0) * $f('close_price')) * $m
        : $pnl;

    // Sold from holdings today (delivery, nothing bought): profit is against the holding's cost.
    $holding = $holdingBy[strtoupper($exchange) . ':' . $symbol] ?? null;
    $soldFromHolding = false;
    if ($holding !== null && $segment === 'equity' && strtoupper((string) ($p['product'] ?? '')) === 'D' && $qty < 0 && $buyQty === 0) {
        $sold = -$qty;
        $cost = (float) ($holding['average_price'] ?? 0);
        $close = (float) ($holding['close_price'] ?? 0);
        $realised = $sold * ($f('sell_price') - $cost);
        $unrealised = 0.0;
        $pnl = $realised;
        // Today's part: the sale against yesterday's close.
        $m2m = $close > 0 ? $sold * ($f('sell_price') - $close) : $m2m;
        $soldFromHolding = true;
    }

    return [
        'symbol' => $symbol,
        'exchange' => $exchange,
        'segment' => $segment,
        'product' => ob_upstox_product((string) ($p['product'] ?? '')),
        // A sale from holdings closes that quantity, so show it as closed.
        'quantity' => $soldFromHolding ? 0 : $qty,
        'buyQty' => $buyQty,
        'buyAvg' => $f('buy_price'),
        'sellQty' => $sellQty,
        'sellAvg' => $f('sell_price'),
        'average' => $soldFromHolding ? (float) ($holding['average_price'] ?? 0) : $avg,
        'last' => $last,
        'multiplier' => $m,
        'pnl' => round($pnl, 2),
        'realised' => round($realised, 2),
        'unrealised' => round($unrealised, 2),
        'm2m' => round($m2m, 2),
    ];
}

/**
 * Today's charges and taxes per segment (brokerage, STT / CTT, exchange and
 * SEBI fees, GST, stamp duty), from Upstox's brokerage calculator run on each of
 * today's completed orders. Null when it can't be worked out.
 *
 * @return array<string, float>|null segment => charges
 */
function ob_upstox_today_charges(): ?array
{
    $orders = ob_upstox_get('/order/retrieve-all')['data'] ?? [];
    $out = ['equity' => 0.0, 'fo' => 0.0, 'commodity' => 0.0];
    $done = array_values(array_filter(
        is_array($orders) ? $orders : [],
        static fn($o): bool => is_array($o) && strtolower((string) ($o['status'] ?? '')) === 'complete' && (int) ($o['filled_quantity'] ?? 0) > 0
    ));
    // One calculator call per order: past this many, the estimate isn't worth the wait.
    if (count($done) > 60) {
        return null;
    }
    foreach ($done as $o) {
        $c = ob_upstox_get('/charges/brokerage', [
            'instrument_token' => (string) $o['instrument_token'],
            'quantity' => (int) $o['filled_quantity'],
            'product' => (string) ($o['product'] ?? 'D'),
            'transaction_type' => (string) ($o['transaction_type'] ?? 'BUY'),
            'price' => (float) ($o['average_price'] ?? 0),
        ]);
        $out[ob_upstox_row_segment($o)] += (float) ($c['data']['charges']['total'] ?? 0);
    }
    return array_map(static fn($v) => round($v, 2), $out);
}
