"""Read-only view of the stock inventory across accounts, for the 庫存 tab.

Three sources, merged into one list (each row tagged with its `account`
and `currency` -- totals are per currency, TWD and USD never summed):
  - 永豐: the Sinopac account, read live through the quote service.
  - Manually entered fills (db.manual_trades) for brokers without an API,
    e.g. 中信. Holdings, average cost and realized PnL are replayed from
    those fills on the fly -- nothing derived is stored.
  - Firstrade (USD): a snapshot pushed in from the user's own logged-in
    browser by the Tampermonkey bridge (tools/firstrade-bridge.user.js)
    calling Firstrade's web-app JSON API. Quantities/costs come from that
    snapshot; the price is re-marked from this app's own quotes (Alpaca
    live / settled close) so unrealized PnL keeps moving between syncs.

Display only -- deliberately NOT wired into the pair strategy's position
state (lite_position_override).
"""
import re
from collections import defaultdict
from datetime import datetime
from zoneinfo import ZoneInfo

import db
import fetch
import firstrade_ledger
import sinopac_quote

SINOPAC_ACCOUNT = "永豐"
FIRSTRADE = "Firstrade"

# Taiwan fee/tax model, same as the backtests (see CLAUDE.md): broker fee
# 0.1425% x discount on both sides, securities tax on the sell side only --
# 0.3% for stocks, 0.1% for ETFs. Used to estimate a fill's fee when it
# isn't entered, and the would-be selling cost behind unrealized PnL (so it
# reads net of fees/tax, like Sinopac's own figure).
FEE_RATE = 0.001425
# Fallback for an account with no discount on file (db.manual_accounts,
# editable from the 庫存 page).
DEFAULT_FEE_DISCOUNT = 0.2
TAX_STOCK, TAX_ETF = 0.003, 0.001


def _resolve_symbol(code):
    """Sinopac reports a bare code ('2327'); the app keys everything by
    Yahoo symbol ('2327.TW' / '5483.TWO'). Returns (symbol_or_None, name)."""
    for suffix in (".TW", ".TWO"):
        info = db.get_symbol(code + suffix)
        if info:
            return info["symbol"], info["name"]
    return None, code


def _is_etf(symbol):
    return symbol.split(".")[0].startswith("00")


def account_discount(account):
    return db.manual_account_discounts().get(account, DEFAULT_FEE_DISCOUNT)


def estimate_fee(symbol, side, shares, price, discount):
    """Fee (+ tax on a sell) for one fill at broker-fee `discount` (0.6 =
    6折), rounded down like brokers do, with a NT$1 floor on the fee."""
    amount = shares * price
    fee = max(1, int(amount * FEE_RATE * discount))
    if side == "sell":
        fee += int(amount * (TAX_ETF if _is_etf(symbol) else TAX_STOCK))
    return fee


def resolve_or_register(code):
    """'2330' / '2330.TW' / '6274.TWO' -> (yahoo_symbol, name), registering
    the symbol (with its full price history) if the app doesn't know it yet.
    TSE vs OTC (.TW vs .TWO) comes from Sinopac's contract info rather than
    guessing -- guessing .TW for an OTC stock is exactly how earlier
    data-less duplicate registrations crept in. Raises ValueError if the
    code can't be resolved or has no price data."""
    code = code.strip().upper()
    if "." in code:
        candidates = [code]
        bare = code.split(".")[0]
    else:
        bare = code
        info = sinopac_quote.get_contract_info(bare)
        if info and info.get("exchange") in ("TSE", "OTC"):
            candidates = [bare + (".TW" if info["exchange"] == "TSE" else ".TWO")]
        else:
            candidates = [bare + ".TW", bare + ".TWO"]

    for symbol in candidates:
        known = db.get_symbol(symbol)
        if known:
            return symbol, known["name"]
    # Stop at yesterday: mid-session, yfinance's bar for today is a live
    # price, not a close. daily_close settles today like any other TW symbol.
    today = datetime.now(ZoneInfo("Asia/Taipei")).strftime("%Y-%m-%d")
    for symbol in candidates:
        rows = [r for r in fetch.fetch_history(symbol, period="max") if r["date"] < today]
        if not rows:
            continue
        info = sinopac_quote.get_contract_info(bare) or {}
        name = info.get("name") or bare
        db.upsert_symbol(symbol, name, "TW", "etf" if _is_etf(symbol) else "stock", "TWD")
        db.upsert_prices(symbol, rows)
        return symbol, name
    raise ValueError(f"找不到 {code} 的價格資料")


def replay_manual(trades=None):
    """Replay manual fills in date order with moving-average cost (how TW
    brokers compute 成本均價): a buy adds shares*price + fee to the cost
    pool; a sell removes the average cost of the shares sold, and realizes
    (proceeds - fee/tax) - that cost.

    Returns (open_lots, realized): open_lots maps (account, symbol) ->
    {"shares", "cost"}; realized is one dict per sell. Raises ValueError on a
    sell larger than the position at that point."""
    trades = db.list_manual_trades() if trades is None else trades
    lots = defaultdict(lambda: {"shares": 0.0, "cost": 0.0})
    realized = []
    for t in sorted(trades, key=lambda t: (t["date"], t["id"] or 0)):
        lot = lots[(t["account"], t["symbol"])]
        if t["side"] == "buy":
            lot["shares"] += t["shares"]
            lot["cost"] += t["shares"] * t["price"] + t["fee"]
        else:
            if t["shares"] > lot["shares"] + 1e-9:
                raise ValueError(
                    f"{t['date']} 賣出 {t['symbol']} {t['shares']:g} 股，但當時 {t['account']} 只持有 {lot['shares']:g} 股"
                )
            avg = lot["cost"] / lot["shares"]
            cost_out = avg * t["shares"]
            proceeds = t["shares"] * t["price"] - t["fee"]
            lot["shares"] -= t["shares"]
            lot["cost"] -= cost_out
            if lot["shares"] < 1e-9:
                lot["shares"], lot["cost"] = 0.0, 0.0
            realized.append({
                "account": t["account"], "date": t["date"], "symbol": t["symbol"],
                "quantity": t["shares"], "sell_price": t["price"],
                "buy_cost": cost_out, "sell_cost": proceeds, "pnl": proceeds - cost_out,
            })
    return {k: v for k, v in lots.items() if v["shares"] > 0}, realized


def _manual_positions():
    lots, _ = replay_manual()
    discounts = db.manual_account_discounts()
    out = []
    for (account, symbol), lot in lots.items():
        info = db.get_symbol(symbol) or {}
        quote = db.latest_quote(symbol)
        last = quote["price"] if quote else None
        qty, cost = lot["shares"], lot["cost"]
        value = qty * last if last is not None else None
        pnl = None
        if value is not None:
            sell_cost = estimate_fee(
                symbol, "sell", qty, last, discounts.get(account, DEFAULT_FEE_DISCOUNT)
            )
            pnl = value - sell_cost - cost
        out.append({
            "account": account,
            "currency": "TWD",
            "code": symbol.split(".")[0],
            "symbol": symbol,
            "name": info.get("name", symbol),
            "quantity": qty,
            "avg_cost": round(cost / qty, 2),
            "last_price": last,
            "cost": round(cost, 2),
            "market_value": round(value, 2) if value is not None else None,
            "pnl": round(pnl, 2) if pnl is not None else None,
            "pnl_pct": round(pnl / cost * 100, 2) if (pnl is not None and cost) else None,
            "day_change_pct": quote["change_pct"] if quote else None,
        })
    return out


def _sinopac_positions():
    raw = sinopac_quote.get_positions(unit="Share")
    positions = []
    for r in raw:
        qty = r.get("quantity") or 0
        if qty == 0:
            continue
        symbol, name = _resolve_symbol(r["code"])
        avg_cost, last = r.get("price"), r.get("last_price")
        cost = round(qty * avg_cost, 2) if avg_cost is not None else None
        value = round(qty * last, 2) if last is not None else None
        pnl = r.get("pnl")
        quote = db.latest_quote(symbol) if symbol else None
        positions.append({
            "account": SINOPAC_ACCOUNT,
            "currency": "TWD",
            "code": r["code"],
            "symbol": symbol,
            "name": name,
            "quantity": qty,
            "avg_cost": avg_cost,
            "last_price": last,
            "cost": cost,
            "market_value": value,
            # Sinopac's own figure -- net of estimated fees/tax, so it
            # won't equal market_value - cost.
            "pnl": pnl,
            "pnl_pct": round(pnl / cost * 100, 2) if (pnl is not None and cost) else None,
            "day_change_pct": quote["change_pct"] if quote else None,
        })
    return positions


# --- Firstrade (snapshot pushed in by the browser bridge) -------------------

def _ft_date(s):
    """Firstrade's '20261127' -> '2026-11-27' (None/blank passes through)."""
    s = str(s or "")
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) == 8 and s.isdigit() else (s or None)


def _ft_close_time(value):
    """Only accept an explicit order update clock time. Never infer it from the row order."""
    clock = str(value or "").strip()
    if not re.fullmatch(r"(?:[01]\d|2[0-3])(?::[0-5]\d(?::[0-5]\d)?|[0-5]\d[0-5]\d)", clock):
        return None
    if ":" not in clock:
        return f"{clock[:2]}:{clock[2:4]}:{clock[4:]}"
    return clock


def _ft_symbol(sym):
    """Firstrade 'BRK.B' -> this app's Yahoo-style 'BRK-B'."""
    return (sym or "").strip().upper().replace(".", "-")


def normalize_firstrade(raw):
    """Keep only what this app shows from the bridge's raw API responses --
    {'positions': [...], 'realized': [...], 'balances': {...}, 'history':
    [...], 'history_from': date} straight from /app/api/positions items,
    /app/api/gain-loss/realized items, /app/api/balances and
    /app/api/account/history items. Account numbers are dropped here. Raises
    ValueError on a payload that doesn't look like those responses."""
    if not isinstance(raw, dict) or not isinstance(raw.get("positions"), list):
        raise ValueError("payload 缺少 positions")
    positions = []
    for p in raw["positions"]:
        qty = p.get("quantity")
        if not p.get("symbol") or not qty:
            continue
        positions.append({
            "symbol": _ft_symbol(p["symbol"]),
            "name": p.get("companyName") or p["symbol"],
            "quantity": qty,
            "unit_cost": p.get("unitCost"),
            "cost": p.get("cost"),
            "last": p.get("last"),
            "sec_type": p.get("secType"),
        })
    realized = []
    for r in raw.get("realized") or []:
        if not r.get("symbol"):
            continue
        realized.append({
            "symbol": _ft_symbol(r["symbol"]),
            "name": r.get("description") or r["symbol"],
            "quantity": r.get("quantity"),
            "open_date": _ft_date(r.get("openDate")),
            "close_date": _ft_date(r.get("closeDate")),
            "order_update_et": _ft_close_time(r.get("orderUpdateET")),
            "cost": r.get("cost"),
            "proceeds": r.get("netProcess"),
            "pnl": r.get("gl"),
            "term": r.get("termFlag"),
            # Wash sale: `washed` lots may carry an earlier lot's loss in
            # their cost, `disallowed` is the loss this lot passes on.
            "washed": str(r.get("wsIndicator") or 0).strip("0.") != "",
            "disallowed": float(r.get("wsDisallowed") or 0),
        })
    b = raw.get("balances") or {}
    balances = {k: b.get(k) for k in ("cashBalance", "totalAccountValue") if b.get(k) is not None}
    data = {"positions": positions, "realized": realized, "balances": balances}
    # Absent from bridge scripts older than 1.3.
    if raw.get("history_from"):
        data["history"] = firstrade_ledger.normalize_history(raw.get("history"))
        data["history_from"] = raw["history_from"]
    return data


def keep_older_history(data, previous):
    """The bridge reads this year and last year only; carry over anything
    older from the previous snapshot (modifies `data`)."""
    if "history" in data and previous and previous.get("history"):
        older = [r for r in previous["history"] if r["date"] < data["history_from"]]
        data["history"] = older + data["history"]
        if older:
            data["history_from"] = previous["history_from"]


def register_us_symbols(symbols, names):
    """Make sure each US symbol exists in the app (history from Yahoo), so
    it gets quotes and settled closes like any other. Returns the ones
    that couldn't be registered."""
    today_et = datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d")
    failed = []
    for sym in symbols:
        if db.get_symbol(sym):
            continue
        try:
            rows = [r for r in fetch.fetch_history(sym, period="max") if r["date"] < today_et]
        except Exception:  # noqa: BLE001
            rows = []
        if not rows:
            failed.append(sym)
            continue
        db.upsert_symbol(sym, names.get(sym) or sym, "US", "stock", "USD")
        db.upsert_prices(sym, rows)
    return failed


def _firstrade_positions(snap):
    out = []
    for p in snap["data"]["positions"]:
        sym = p["symbol"]
        info = db.get_symbol(sym)
        quote = db.latest_quote(sym) if info else None
        last = quote["price"] if quote else p.get("last")
        qty, cost = p["quantity"], p.get("cost")
        value = qty * last if last is not None else None
        # Firstrade charges no commission and the US has no securities
        # tax, so unlike the TW rows there's no selling cost to net out.
        pnl = value - cost if (value is not None and cost is not None) else None
        out.append({
            "account": FIRSTRADE,
            "currency": "USD",
            "code": sym,
            "symbol": sym if info else None,
            "name": (info or {}).get("name") or p["name"],
            "quantity": qty,
            "avg_cost": p.get("unit_cost"),
            "last_price": last,
            "cost": round(cost, 2) if cost is not None else None,
            "market_value": round(value, 2) if value is not None else None,
            "pnl": round(pnl, 2) if pnl is not None else None,
            # abs(): a short position has negative quantity and cost, and
            # its % must still carry the sign of its PnL.
            "pnl_pct": round(pnl / abs(cost) * 100, 2) if (pnl is not None and cost) else None,
            "day_change_pct": quote["change_pct"] if quote else None,
        })
    return out


def _totals_by_currency(rows, keys):
    out = {}
    for r in rows:
        t = out.setdefault(r.get("currency") or "TWD", {k: 0.0 for k in keys})
        for k in keys:
            t[k] += r.get(k) or 0
    return {c: {k: round(v, 2) for k, v in t.items()} for c, t in out.items()}


def build_holdings():
    """All accounts merged. A failing source (Sinopac service down, key
    without 帳務 permission, a bad manual ledger) doesn't hide the others --
    it's reported in `errors` alongside whatever did load. Totals are per
    currency -- TWD and USD are never summed together."""
    positions, errors = [], []
    try:
        positions += _sinopac_positions()
    except RuntimeError as e:
        errors.append(f"{SINOPAC_ACCOUNT}：{e}")
    try:
        positions += _manual_positions()
    except ValueError as e:
        errors.append(f"手動紀錄：{e}")
    ft = db.get_broker_snapshot(FIRSTRADE)
    if ft:
        positions += _firstrade_positions(ft)
    positions.sort(key=lambda p: (p["currency"] != "TWD", -(p["market_value"] or 0)))

    totals = _totals_by_currency(positions, ("cost", "market_value", "pnl"))
    for cur, t in totals.items():
        # % of gross cost -- shorts would otherwise net the base down (or negative)
        gross = sum(abs(p["cost"] or 0) for p in positions if p["currency"] == cur)
        t["pnl_pct"] = round(t["pnl"] / gross * 100, 2) if gross else None
    return {
        "positions": positions,
        "errors": errors,
        "accounts": sorted({p["account"] for p in positions}),
        "totals": totals,
        "firstrade": {"synced_at": ft["synced_at"], "balances": ft["data"].get("balances")} if ft else None,
    }


def _firstrade_realized(data, begin_date, end_date):
    """(rows, summary) for build_realized. From actual fills when the
    snapshot has the account history, else Firstrade's own tax-basis lots."""
    reported = [r for r in data["realized"]
                if r["close_date"] and begin_date <= r["close_date"] <= end_date]
    names = {r["symbol"]: r["name"] for r in data["realized"]}
    names.update({p["symbol"]: p["name"] for p in data["positions"]})
    summary = {"basis": "reported", "reported_pnl": round(sum(r["pnl"] or 0 for r in reported), 2)}

    if data.get("history"):
        positions = {p["symbol"]: p for p in data["positions"]}
        rows, held = firstrade_ledger.replay(data["history"], data["realized"], positions)
        cash = firstrade_ledger.cash_summary(data["history"])
        value = (data.get("balances") or {}).get("totalAccountValue")
        deposits = cash["net_deposits"]
        summary.update({
            "basis": "fills",
            "income": cash["income"],
            "net_deposits": deposits,
            "account_value": value,
            "account_pnl": round(value - deposits, 2) if value is not None else None,
            "account_pnl_pct": round((value - deposits) / deposits * 100, 2) if value is not None and deposits > 0 else None,
            # Traded today but not in the account history yet.
            "pending": sorted(s for s in {*held, *positions}
                              if abs(held.get(s, 0) - (positions[s]["quantity"] if s in positions else 0)) > 1e-6),
        })
        rows = [r for r in rows if begin_date <= r["date"] <= end_date]
    else:
        rows = [{"date": r["close_date"], "time": r.get("order_update_et"),
                 **{k: r[k] for k in ("symbol", "quantity", "cost", "proceeds", "pnl")}} for r in reported]

    out = []
    for r in rows:
        info = db.get_symbol(r["symbol"])
        qty = r["quantity"]
        out.append({
            **r,
            "account": FIRSTRADE,
            "currency": "USD",
            "code": r["symbol"],
            "symbol": r["symbol"] if info else None,
            "name": (info or {}).get("name") or names.get(r["symbol"]) or r["symbol"],
            "sell_price": round(r["proceeds"] / abs(qty), 4) if (r["proceeds"] is not None and qty) else None,
            "pnl_pct": round(r["pnl"] / r["cost"] * 100, 2) if (r["pnl"] is not None and r["cost"]) else None,
        })
    return out, summary


def build_realized(begin_date, end_date):
    trades, errors = [], []
    totals = {}

    account_totals = {}

    def add_total(account, cur, buy_cost, sell_cost, pnl):
        for group in (totals, account_totals.setdefault(account, {})):
            t = group.setdefault(cur, {"buy_cost": 0.0, "sell_cost": 0.0, "pnl": 0.0})
            t["buy_cost"] += buy_cost or 0
            t["sell_cost"] += sell_cost or 0
            t["pnl"] += pnl or 0

    try:
        raw = sinopac_quote.get_realized_pnl(begin_date, end_date)
        sinopac_rows = []
        for r in raw["trades"]:
            symbol, name = _resolve_symbol(r["code"])
            ratio = r.get("pr_ratio")
            sinopac_rows.append({
                "account": SINOPAC_ACCOUNT,
                "currency": "TWD",
                "date": r.get("date"),
                "code": r["code"],
                "symbol": symbol,
                "name": name,
                "quantity": r.get("quantity"),
                "sell_price": r.get("price"),
                "pnl": r.get("pnl"),
                "pnl_pct": round(ratio * 100, 2) if ratio is not None else None,
            })
        trades += sinopac_rows
        total = (raw["summary"] or {}).get("total") or {}
        add_total(SINOPAC_ACCOUNT, "TWD", total.get("buy_cost"), total.get("sell_cost"),
                  total.get("pnl") or sum(t["pnl"] or 0 for t in sinopac_rows))
    except RuntimeError as e:
        errors.append(f"{SINOPAC_ACCOUNT}：{e}")

    try:
        _, realized = replay_manual()
        for r in realized:
            if not (begin_date <= r["date"] <= end_date):
                continue
            info = db.get_symbol(r["symbol"]) or {}
            trades.append({
                "account": r["account"],
                "currency": "TWD",
                "date": r["date"],
                "code": r["symbol"].split(".")[0],
                "symbol": r["symbol"],
                "name": info.get("name", r["symbol"]),
                "quantity": r["quantity"],
                "sell_price": r["sell_price"],
                "cost": round(r["buy_cost"], 2),
                "proceeds": round(r["sell_cost"], 2),
                "pnl": round(r["pnl"], 2),
                "pnl_pct": round(r["pnl"] / r["buy_cost"] * 100, 2) if r["buy_cost"] else None,
            })
            add_total(r["account"], "TWD", r["buy_cost"], r["sell_cost"], r["pnl"])
    except ValueError as e:
        errors.append(f"手動紀錄：{e}")

    ft, ft_summary = db.get_broker_snapshot(FIRSTRADE), None
    if ft:
        rows, ft_summary = _firstrade_realized(ft["data"], begin_date, end_date)
        trades += rows
        for r in rows:
            add_total(FIRSTRADE, "USD", r["cost"], r["proceeds"], r["pnl"])

    trades.sort(key=lambda t: (t["date"] or "", t.get("time") or ""), reverse=True)
    for group in (totals, *account_totals.values()):
        for t in group.values():
            t["pnl_pct"] = round(t["pnl"] / t["buy_cost"] * 100, 2) if t["buy_cost"] else None
            for k in ("buy_cost", "sell_cost", "pnl"):
                t[k] = round(t[k], 2)
    return {
        "begin_date": begin_date,
        "end_date": end_date,
        "trades": trades,
        "errors": errors,
        "totals": totals,
        "account_totals": account_totals,
        "firstrade_synced_at": ft["synced_at"] if ft else None,
        "firstrade": ft_summary,
    }
