"""Daily close-price sweep for every TW-listed symbol in the DB, run
automatically in the background regardless of whether anyone has the app
open.

Before this existed, a symbol's official close only ever got written when
a user happened to click a page's own "更新" button that day (e.g.
/api/pair-strategy/update, scoped to just the symbols that page cares
about). Skip a day -- app never opened -- and the next visit's %change
silently compares against whatever the last *settled* close still on file
was, which can be several days stale. Caught directly: a Friday the app
was never opened left every pair-strategy symbol's prev_close still
pinned to Thursday's close the following Monday, because quote_tracker's
live snapshot for Friday was written (is_final=False) but nothing ever
promoted it to a real close.

Two-stage source strategy, shared with /api/pair-strategy/update (which
calls the same sinopac_sweep/yfinance_sweep below, just scoped to its own
symbol list instead of every TW symbol): Sinopac's own closing snapshot in
the 13:30(+buffer)-14:00 window (fast, but a handful of names -- an
illiquid stock whose service-side snapshot hasn't refreshed, the service
being briefly unreachable -- can slip through), yfinance as the 14:00+
fallback for whatever's still missing.
"""
import asyncio
import logging
from datetime import datetime, timedelta, time as dtime
from zoneinfo import ZoneInfo

import db
import fetch
import sinopac_quote

logger = logging.getLogger("daily_close")

CLOSE_TIME = dtime(13, 30)
# Give Sinopac's own feed a moment to settle right at the closing bell
# before trusting its snapshot as final -- see sinopac_sweep's docstring.
CLOSE_BUFFER = timedelta(seconds=60)
# An index's snapshot stamped exactly 13:30:00 is the pre-auction value;
# TAIEX's official close is only published a few minutes later (seen at
# 13:33). Stocks don't have this lag -- their 13:30 snapshot already is the
# closing-auction price. Caught directly: three days of ^TWII closes stored
# 50-130 points off because the sweep happened to run between 13:31-13:33.
INDEX_PRE_FINAL_STAMP = "13:30:00"
YFINANCE_FALLBACK_TIME = dtime(14, 0)
CHECK_INTERVAL_SECONDS = 300  # only needs to notice the 13:30/14:00 transitions, not track live prices
MIN_LOOKBACK_DAYS = 120  # matches the old pair_strategy_update's own floor -- insurance against gaps
BACKFILL_LOOKBACK_DAYS = 30  # how far back backfill_gaps re-checks a lagging symbol


def sinopac_sweep(symbols, today_str):
    """Fetch+write today's close for whichever of `symbols` are still
    missing it, from Sinopac's snapshot. Returns the list actually
    written.

    Trust is based on *when this is called*, not on the snapshot's own
    last-trade timestamp: an earlier version also required the snapshot's
    own `datetime` to be >= 13:30, which rejected perfectly valid closes
    for any stock that simply stopped trading earlier in the day (that's
    a legitimate final price once the market itself is shut, not a sign
    of stale data). The only thing actually worth guarding against here
    is the quote *service* itself returning something stale/cached from a
    previous day, which the date check below still catches. Callers are
    expected to only call this once it's actually safe to trust a
    snapshot as final (see run_once's CLOSE_BUFFER gate)."""
    missing = [s for s in symbols if db.last_final_price_date(s) != today_str]
    if not missing:
        return []
    try:
        snaps = sinopac_quote.get_snapshots(missing)
    except Exception:  # noqa: BLE001
        logger.exception("daily_close: sinopac snapshot fetch failed")
        return []
    advanced = []
    for symbol in missing:
        snap = snaps.get(symbol)
        if not snap or snap.get("close") is None:
            continue
        stamp = snap.get("datetime") or ""
        snap_date = stamp[:10]
        if snap_date and snap_date != today_str:
            continue  # stale/cached snapshot from a previous day -- not today's close
        if symbol.startswith("^") and stamp[11:19] <= INDEX_PRE_FINAL_STAMP:
            continue  # index close not published yet -- a later sweep picks it up
        db.upsert_prices(symbol, [{
            "date": today_str,
            "open": snap.get("open"), "high": snap.get("high"), "low": snap.get("low"),
            "close": snap["close"], "adj_close": snap["close"], "volume": snap.get("total_volume"),
            "is_final": True, "quote_time": snap.get("datetime"),
        }])
        advanced.append(symbol)
    return advanced


def yfinance_sweep(symbols, today_str, now=None):
    """Fetch+write today's close for whichever of `symbols` are still
    missing it, via yfinance -- the 14:00+ fallback for anything Sinopac's
    snapshot didn't resolve. Returns (advanced, failed)."""
    now = now or datetime.now(ZoneInfo("Asia/Taipei"))
    missing = [s for s in symbols if db.last_final_price_date(s) != today_str]
    if not missing:
        return [], []
    lookback_floor = (now - timedelta(days=MIN_LOOKBACK_DAYS)).strftime("%Y-%m-%d")
    advanced, failed = [], []
    for symbol in missing:
        before = db.last_price_date(symbol)
        try:
            rows = fetch.fetch_history(symbol, start=min(before, lookback_floor)) if before \
                else fetch.fetch_history(symbol, period="max")
            written = db.upsert_prices(symbol, rows)
            if written > 0:
                advanced.append(symbol)
        except Exception as e:  # noqa: BLE001
            failed.append({"symbol": symbol, "error": str(e)})
    return advanced, failed


def run_once(now=None):
    """One check, meant to be called every few minutes -- a no-op outside
    a trading weekday, outside the 13:30(+buffer)-14:00/14:00+ windows, or
    once every TW symbol is already settled for today, so it's safe to
    call as often as you like."""
    now = now or datetime.now(ZoneInfo("Asia/Taipei"))
    if now.weekday() >= 5:
        return
    close_buffered = (datetime.combine(now.date(), CLOSE_TIME) + CLOSE_BUFFER).time()
    if now.time() < close_buffered:
        return

    today_str = now.strftime("%Y-%m-%d")
    symbols = db.list_tw_symbols()

    if now.time() < YFINANCE_FALLBACK_TIME:
        advanced = sinopac_sweep(symbols, today_str)
        if advanced:
            logger.info("daily_close: sinopac closed %d/%d TW symbols", len(advanced), len(symbols))
        return

    advanced, failed = yfinance_sweep(symbols, today_str, now)
    if advanced or failed:
        logger.info(
            "daily_close: yfinance closed %d TW symbols (%d failed)", len(advanced), len(failed)
        )


def _prev_weekday(d):
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def backfill_gaps(now=None):
    """Settle past trading days that never got a close -- the PC/services
    were off that day, the backend was down through the 13:31-14:00 window,
    etc. run_once() only ever looks at *today*, so without this a missed day
    stays missing forever (caught directly: three whole trading days with no
    rows at all, still absent after the services were restarted).

    1. yfinance: refetch each lagging symbol from its last settled close up
       to (not including) today -- today stays the live pipeline's job, and
       a mid-session yfinance row would be a fake "close".
    2. yfinance often lags the most recent session by a day. During today's
       session, Sinopac's own snapshot still knows the previous trading
       day's official close (its reference price: close - change_price), so
       use that for whatever's still missing. Only done when some symbol
       *does* have that day from yfinance -- otherwise the day might be an
       exchange holiday, and writing a reference price under it would
       invent a session that never happened. A later backfill overwrites
       these close-only rows with yfinance's full OHLC once it catches up.
       Caveat: on a stock's ex-dividend date the reference price is the
       previous close MINUS the dividend (seen: 華邦電 110.5 close vs
       108.5 reference), so a row written this way on such a day is low by
       the dividend until yfinance's row replaces it.
    3. Indices: verify the previous close against the reference price.

    Returns {"yfinance": [...], "sinopac_reference": [...], "index_corrected":
    [...]} -- what was written."""
    now = now or datetime.now(ZoneInfo("Asia/Taipei"))
    today_str = now.strftime("%Y-%m-%d")
    target = _prev_weekday(now.date()).isoformat()  # most recent past weekday
    symbols = db.list_tw_symbols()
    result = {"yfinance": [], "sinopac_reference": []}

    behind = [s for s in symbols if (db.last_final_price_date(s) or "") < target]
    for symbol in behind:
        last = db.last_final_price_date(symbol)
        # Reach back a few weeks, not just from `last`: a symbol that's behind
        # now may also have an older hole (e.g. one bad yfinance day) that
        # starting at `last` would never revisit.
        start = min(last, (now - timedelta(days=BACKFILL_LOOKBACK_DAYS)).strftime("%Y-%m-%d")) if last else None
        try:
            rows = fetch.fetch_history(symbol, start=start) if start else fetch.fetch_history(symbol, period="max")
        except Exception:  # noqa: BLE001
            logger.exception("daily_close: backfill fetch failed for %s", symbol)
            continue
        rows = [r for r in rows if r["date"] < today_str]
        if rows and db.upsert_prices(symbol, rows):
            result["yfinance"].append(symbol)

    still = [s for s in symbols if (db.last_final_price_date(s) or "") < target]
    target_is_trading_day = len(still) < len(symbols)  # someone has a real row for it
    in_session_today = now.weekday() < 5 and now.time() >= dtime(9, 1)
    if still and target_is_trading_day and in_session_today:
        try:
            snaps = sinopac_quote.get_snapshots(still)
        except Exception:  # noqa: BLE001
            logger.exception("daily_close: backfill snapshot fetch failed")
            snaps = {}
        for symbol in still:
            snap = snaps.get(symbol)
            if not snap or snap.get("close") is None or snap.get("change_price") is None:
                continue
            if (snap.get("datetime") or "")[:10] != today_str:
                continue  # not today's session -- its reference isn't `target`'s close
            ref = round(snap["close"] - snap["change_price"], 4)
            db.upsert_prices(symbol, [{
                "date": target, "open": None, "high": None, "low": None,
                "close": ref, "adj_close": ref, "volume": None,
                "is_final": True, "quote_time": None,
            }])
            result["sinopac_reference"].append(symbol)

    # 3. Indices only: the previous session's stored close must equal
    #    today's reference price -- an index has no dividends, so unlike a
    #    stock (whose reference drops by the dividend on an ex-date) any
    #    difference means the stored close was wrong (e.g. the pre-auction
    #    value, see INDEX_PRE_FINAL_STAMP). Correct just the close.
    result["index_corrected"] = []
    indices = [s for s in symbols if s.startswith("^")]
    if indices and in_session_today:
        try:
            snaps = sinopac_quote.get_snapshots(indices)
        except Exception:  # noqa: BLE001
            logger.exception("daily_close: index check snapshot fetch failed")
            snaps = {}
        for symbol in indices:
            snap = snaps.get(symbol)
            if not snap or snap.get("close") is None or snap.get("change_price") is None:
                continue
            if (snap.get("datetime") or "")[:10] != today_str:
                continue
            prev = db.last_final_row_before(symbol, today_str)
            if not prev:
                continue
            ref = round(snap["close"] - snap["change_price"], 2)
            if abs(prev["close"] - ref) < 0.005:
                continue
            db.upsert_prices(symbol, [{**prev, "close": ref, "adj_close": ref, "is_final": True}])
            result["index_corrected"].append({"symbol": symbol, "date": prev["date"], "was": prev["close"], "now": ref})

    if result["yfinance"] or result["sinopac_reference"] or result["index_corrected"]:
        logger.info("daily_close: backfilled %s", result)
    return result


async def run_forever():
    # Catch-up runs once at startup and again on each new day once today's
    # session is open (09:01+, so step 2's Sinopac reference is available).
    # Both it and run_once do blocking network I/O for dozens of symbols, so
    # they run in a worker thread instead of stalling the API's event loop.
    last_backfill_day = None
    while True:
        now = datetime.now(ZoneInfo("Asia/Taipei"))
        try:
            due = last_backfill_day is None or (
                last_backfill_day != now.date() and (now.weekday() >= 5 or now.time() >= dtime(9, 1))
            )
            if due:
                await asyncio.to_thread(backfill_gaps)
                last_backfill_day = now.date()
        except Exception:  # noqa: BLE001
            logger.exception("daily_close: backfill failed")
        try:
            await asyncio.to_thread(run_once)
        except Exception:  # noqa: BLE001
            logger.exception("daily_close: sweep failed")
        await asyncio.sleep(CHECK_INTERVAL_SECONDS)
