"""Firstrade realized PnL replayed from actual fills (account history).

Why not Firstrade's own realized figure: it is tax-basis. A loss re-bought
within 30 days (wash sale) is reported as 0 and added to the replacement
lot's cost, so losses move to later days, and the latest day's figures are
published before that adjustment is applied. Here every day is plain cash:

    realized = cash from the day's fills + change in cost of what is held

so a symbol that starts and ends the day flat needs no lot matching at all.
Only shares held overnight need a rule, and it is the one Firstrade itself
follows: first in, first out (checked against its realized lots: an older one
was never closed after a newer one).

The history has dates but no times, and the API returns a day's rows in
random order. So when only part of a day's buys are kept overnight, which
ones is inferred from Firstrade's own lots (see _kept_from_day); if that
isn't possible the day's average price is used and the row is `estimated`.
"""
from collections import defaultdict
from functools import lru_cache

MAX_COMBOS = 20000  # give up enumerating (and use the average) beyond this
EPS = 1e-6


def normalize_history(items):
    """Raw /app/api/account/history items -> only what the replay needs.
    Descriptions (wire references etc.) are deliberately dropped."""
    out = []
    for r in items or []:
        if not r.get("reportDate"):
            continue
        out.append({
            "date": str(r["reportDate"])[:10],
            "type": (r.get("transStr") or "").upper(),
            "short": (r.get("accountType") or "").lower() == "short",
            "symbol": (r.get("symbol") or "").strip().upper().replace(".", "-"),
            "quantity": r.get("quantity") or 0,
            "price": r.get("tradePrice") or 0,
            "amount": r.get("amount") or 0,
        })
    return out


def _is_fill(r):
    return bool(r["symbol"] and r["quantity"] and r["price"])


def _is_transfer(r):
    return r["type"].startswith(("DEPOSIT", "WITHDRAW"))


def cash_summary(history):
    """Net money moved in, and everything that is neither a fill nor a
    transfer (dividends, interest, fees; internal moves net to zero)."""
    return {
        "net_deposits": round(sum(r["amount"] for r in history if _is_transfer(r)), 2),
        "income": round(sum(r["amount"] for r in history if not _is_fill(r) and not _is_transfer(r)), 2),
    }


def _combos(fills, need):
    """Every way to keep `need` shares of a day's opening fills under FIFO:
    some whole fills (the last ones) plus at most one partly closed fill.
    fills: [(qty, unit)]. Returns a set of sorted tuples, or None if there
    are too many to try."""
    found, steps = set(), 0

    def walk(i, left, whole):
        nonlocal steps
        steps += 1
        if steps > MAX_COMBOS:
            return
        if left < EPS:
            found.add(tuple(sorted(fills[j] for j in whole)))
            return
        for j, (qty, unit) in enumerate(fills):
            if j not in whole and qty > left + EPS:
                found.add(tuple(sorted([fills[k] for k in whole] + [(left, unit)])))
        for j in range(i, len(fills)):
            if fills[j][0] <= left + EPS:
                walk(j + 1, left - fills[j][0], whole + (j,))

    walk(0, need, ())
    return None if steps > MAX_COMBOS else found


def _fit(combo, lots, carries):
    """Best assignment of the broker's lots to one combination of fills.
    lots: [(qty, unit, washed)]; a washed lot's unit cost includes a loss
    per share carried over from an earlier lot (one of `carries`).
    Returns (misfit in dollars, unit price per lot) or None."""
    units = [u for _, u in combo]

    def miss(lot, unit):
        gap = lot[1] - unit
        if not lot[2]:
            return abs(gap)
        return min(abs(gap - c) for c in carries)

    @lru_cache(maxsize=None)
    def best(i, room):
        if i == len(lots):
            return 0.0, ()
        top = None
        for j, r in enumerate(room):
            if r + EPS < lots[i][0]:
                continue
            rest = best(i + 1, room[:j] + (round(r - lots[i][0], 6),) + room[j + 1:])
            if rest is None:
                continue
            cost = lots[i][0] * miss(lots[i], units[j]) + rest[0]
            if top is None or cost < top[0]:
                top = (cost, (units[j],) + rest[1])
        return top

    return best(0, tuple(q for q, _ in combo))


def _kept_from_day(fills, need, side, date, broker_lots, position):
    """Which of the day's opening fills are still held at the close.
    Returns ([[qty, unit], ...] oldest first, estimated)."""
    total = sum(q for q, _ in fills)
    average = [[need, sum(q * u for q, u in fills) / total]]
    if abs(total - need) < EPS and len({u for _, u in fills}) == 1:
        return average, False
    combos = _combos(fills, need)
    if not combos:
        return average, True

    # Lots Firstrade opened that day and closed on a later one.
    later = sorted((r for r in broker_lots
                    if r["open_date"] == date and r["close_date"] > date and r["quantity"] * side > 0),
                   key=lambda r: r["close_date"])
    if later and abs(sum(abs(r["quantity"]) for r in later) - need) < EPS:
        # A short lot's opening side is its proceeds, which are never adjusted.
        lots = [(abs(r["quantity"]), (r["cost"] if side > 0 else r["proceeds"]) / abs(r["quantity"]),
                 bool(side > 0 and r.get("washed"))) for r in later]
        carries = [0.0] + [r["disallowed"] / abs(r["quantity"]) for r in broker_lots if r.get("disallowed")]
        ranked = []
        for combo in combos:
            fit = _fit(combo, lots, carries)
            if fit:
                ranked.append((fit[0], sum(q * u for q, u in combo), fit[1]))
        if ranked:
            ranked.sort(key=lambda x: x[0])
            top = ranked[0]
            # Unsure if it fits badly, or something with another cost fits as well.
            rivals = [x for x in ranked[1:] if x[0] - top[0] < 0.01 * need and abs(x[1] - top[1]) > 5]
            return [[lot[0], unit] for lot, unit in zip(lots, top[2])], top[0] > 0.05 * need or bool(rivals)

    costs = {round(sum(q * u for q, u in c), 2): c for c in combos}
    if len(costs) == 1:
        return [list(x) for x in next(iter(costs.values()))], False
    # Still held: the position's cost says which, unless it is wash-adjusted.
    if position and abs(abs(position["quantity"]) - need) < EPS and position.get("cost"):
        near = min(costs, key=lambda c: abs(c - abs(position["cost"])))
        if abs(near - abs(position["cost"])) < 0.05:
            return [list(x) for x in costs[near]], False
    return average, True


def replay(history, broker_lots, positions):
    """Returns (rows, held): one row per symbol per day with something
    closed, and {symbol: signed quantity} left at the end.

    broker_lots: Firstrade's realized lots (symbol, open_date, close_date,
    quantity, cost, proceeds, washed, disallowed), used only to tell which
    fills were held overnight. positions: {symbol: {quantity, cost}}."""
    by_day, by_symbol = defaultdict(list), defaultdict(list)
    for r in history:
        if r["symbol"] and r["quantity"]:
            by_day[(r["date"], r["symbol"])].append(r)
    for r in broker_lots:
        if r.get("open_date") and r.get("close_date") and r["quantity"] and None not in (r["cost"], r["proceeds"]):
            by_symbol[r["symbol"]].append(r)

    held = defaultdict(list)  # symbol -> [[signed qty, unit cost, estimated], ...] oldest first
    rows = []
    for (date, symbol), entries in sorted(by_day.items()):
        lots = held[symbol]
        start = sum(q for q, _, _ in lots)
        # Unpriced share movements: moves between cash and margin net to
        # zero; what remains is a split or stock dividend -- same total cost.
        moved = sum(r["quantity"] for r in entries if not _is_fill(r))
        if abs(moved) > EPS and abs(start) > EPS and (start + moved) * start > 0:
            ratio = (start + moved) / start
            lots = [[q * ratio, u / ratio, e] for q, u, e in lots]
            start += moved
        fills = [r for r in entries if _is_fill(r)]
        end = round(start + sum(r["quantity"] for r in fills), 6)

        keep, unsure = [], False
        if abs(end) > EPS:
            side = 1 if end > 0 else -1
            opening = [r for r in fills if r["quantity"] * side > 0]
            # Leave out buys that covered a short (and vice versa) -- unless
            # the latest day's rows aren't labelled properly yet.
            labelled = [r for r in opening if r["short"] == (side < 0)]
            need = min(abs(end), sum(abs(r["quantity"]) for r in opening))
            if sum(abs(r["quantity"]) for r in labelled) >= need - EPS:
                opening = labelled
            if need > EPS:
                kept, unsure = _kept_from_day(
                    [(abs(r["quantity"]), abs(r["amount"]) / abs(r["quantity"])) for r in opening],
                    need, side, date, by_symbol[symbol], positions.get(symbol))
                keep = [[side * q, u, unsure] for q, u in kept]
            left = abs(end) - need
            for q, u, e in reversed(lots):  # the newest of the older lots stay
                if left < EPS:
                    break
                take = min(left, abs(q)) if q * side > 0 else 0
                if take:
                    keep.insert(0, [side * take, u, e])
                    left -= take

        def side_cost(ls, sign):
            return sum(abs(q) * u for q, u, _ in ls if q * sign > 0)

        # Bought / sold amounts of the closed shares only.
        buy_cost = (sum(-r["amount"] for r in fills if r["quantity"] > 0)
                    + side_cost(lots, 1) - side_cost(keep, 1))
        proceeds = (sum(r["amount"] for r in fills if r["quantity"] < 0)
                    + side_cost(lots, -1) - side_cost(keep, -1))
        closed = sum(r["quantity"] for r in fills if r["quantity"] > 0) + max(start, 0) - max(end, 0)
        if closed > EPS:
            rows.append({
                "date": date, "symbol": symbol, "quantity": round(closed, 6),
                "cost": round(buy_cost, 2), "proceeds": round(proceeds, 2),
                "pnl": round(proceeds - buy_cost, 2), "held": end,
                "estimated": unsure or any(e for _, _, e in lots),
            })
        held[symbol] = keep
    return rows, {s: round(sum(q for q, _, _ in ls), 6) for s, ls in held.items() if ls}
