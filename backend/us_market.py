"""US market background job: live quotes for tracked US symbols while the
session is open, and settling every US symbol's daily close after it --
the US counterpart of quote_tracker.py + daily_close.py, on Alpaca instead
of Sinopac.

All timing comes from Alpaca's own clock/calendar, so DST, exchange
holidays and early closes (e.g. 13:00 the day after Thanksgiving) need no
modelling here. Every date written is the US/Eastern session date, which
is what Yahoo's US daily rows are keyed by too.

  - live (session open): poll tracked US symbols every 15s -> today's row,
    is_final=False (same contract as quote_tracker's TW rows).
  - settle (session closed): the most recent completed session's close
    for every US symbol from Alpaca's whole-market (SIP) daily bars, once
    they're queryable (close + 16 min). Indices (^GSPC...) aren't on
    Alpaca, and older gaps (the PC was off for days) are refetched from
    yfinance -- same split as daily_close.backfill_gaps.
"""
import asyncio
import logging
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import alpaca_quote
import db
import fetch

logger = logging.getLogger("us_market")

ET = ZoneInfo("America/New_York")
POLL_INTERVAL_SECONDS = 15
CLOSED_CHECK_SECONDS = 300  # notices close+16min / a new session without waking more than needed
MAX_CLOSED_SLEEP_SECONDS = 3600  # asyncio's clock stops while the PC sleeps -- recompute hourly
ERROR_RETRY_SECONDS = 60
SETTLE_DELAY = timedelta(minutes=16)  # SIP bars aren't queryable for the last 15 min on the free plan
CALENDAR_LOOKBACK_DAYS = 10


def list_us_symbols():
    with db.get_conn() as conn:
        return [r["symbol"] for r in conn.execute(
            "SELECT symbol FROM symbols WHERE market = 'US' AND source = 'yahoo' ORDER BY symbol"
        ).fetchall()]


def tracked_us_symbols():
    us = set(list_us_symbols())
    return [s for s in db.list_tracked_symbols() if s in us]


def poll_live():
    """One pass: tracked US symbols' live price -> today's (ET) row."""
    symbols = [s for s in tracked_us_symbols() if alpaca_quote.to_alpaca(s)]
    if not symbols:
        return []
    live = alpaca_quote.get_live(symbols)
    today = datetime.now(ET).strftime("%Y-%m-%d")
    updated = []
    for sym, q in live.items():
        if q["session_date"] != today:
            continue  # yesterday's last trade before today's first one prints
        db.upsert_prices(sym, [{
            "date": today, "open": q["open"], "high": q["high"], "low": q["low"],
            "close": q["price"], "adj_close": q["price"], "volume": q["volume"],
            "is_final": False,
            "quote_time": datetime.now(ET).isoformat(timespec="seconds"),
        }])
        updated.append(sym)
    db.mark_symbols_polled(updated)
    return updated


def last_completed_session(now=None):
    """The latest session date whose closing data is queryable (close + 16
    min has passed), or None."""
    now = now or datetime.now(ET)
    start = (now.date() - timedelta(days=CALENDAR_LOOKBACK_DAYS)).isoformat()
    sessions = alpaca_quote.get_calendar(start, now.date().isoformat())
    for s in reversed(sessions):
        close_at = datetime.combine(date.fromisoformat(s["date"]),
                                    datetime.strptime(s["close"], "%H:%M").time(), tzinfo=ET)
        if now >= close_at + SETTLE_DELAY:
            return s["date"]
    return None


def settle(now=None):
    """Bring every US symbol's settled closes up to the last completed
    session. Cheap no-op once everything is current, so it's safe to call
    every few minutes. Returns {'alpaca': [...], 'yfinance': [...],
    'failed': [...]}."""
    now = now or datetime.now(ET)
    target = last_completed_session(now)
    result = {"alpaca": [], "yfinance": [], "failed": []}
    if not target:
        return result
    behind = {s: db.last_final_price_date(s) for s in list_us_symbols()}
    behind = {s: d for s, d in behind.items() if (d or "") < target}
    if not behind:
        return result

    # Only one session behind -> Alpaca's SIP bar for it (one batch call).
    # Further behind -> yfinance below, which also brings proper adj_close
    # for the gap the way every other multi-day refetch in the app does.
    prev_ok = {s for s, d in behind.items() if d and _sessions_between(d, target) == 1}
    alpaca_syms = [s for s in prev_ok if alpaca_quote.to_alpaca(s)]
    if alpaca_syms:
        try:
            bars = alpaca_quote.get_daily_bars(alpaca_syms, target, target)
        except RuntimeError:
            logger.exception("us_market: alpaca bars failed")
            bars = {}
        for sym, rows in bars.items():
            rows = [r for r in rows if r["date"] == target]
            if rows:
                r = rows[0]
                db.upsert_prices(sym, [{**r, "adj_close": r["close"], "is_final": True, "quote_time": None}])
                result["alpaca"].append(sym)

    for sym in behind:
        if sym in result["alpaca"]:
            continue
        last = behind[sym]
        try:
            rows = fetch.fetch_history(sym, start=last) if last else fetch.fetch_history(sym, period="max")
        except Exception as e:  # noqa: BLE001
            result["failed"].append({"symbol": sym, "error": str(e)})
            continue
        # Never past the last completed session -- a mid-session yfinance
        # bar is a live price, not a close.
        rows = [r for r in rows if r["date"] <= target]
        if rows and db.upsert_prices(sym, rows):
            result["yfinance"].append(sym)

    if result["alpaca"] or result["yfinance"] or result["failed"]:
        logger.info("us_market: settled %s through %s: %s", len(behind), target,
                    {k: len(v) for k, v in result.items()})
    return result


_calendar_dates = {}  # (start, end) -> [dates], tiny per-run memo


def _sessions_between(after, through):
    """Number of sessions in (after, through]."""
    key = (after, through)
    if key not in _calendar_dates:
        sessions = alpaca_quote.get_calendar(after, through)
        _calendar_dates[key] = [s["date"] for s in sessions if after < s["date"] <= through]
    return len(_calendar_dates[key])


def status():
    """For the UI: is the US regular session open right now."""
    try:
        clock = alpaca_quote.get_clock()
        return {"ok": True, "open": clock["is_open"], "next_open": clock["next_open"], "next_close": clock["next_close"]}
    except RuntimeError as e:
        return {"ok": False, "open": False, "error": str(e)}


async def run_forever():
    if not alpaca_quote.configured():
        logger.warning("us_market: Alpaca not configured -- US live quotes/settling disabled")
        return
    # Catch up once at startup even if the session is open right now --
    # otherwise days missed while the PC was off wait until today's close.
    try:
        await asyncio.to_thread(settle)
    except Exception:  # noqa: BLE001
        logger.exception("us_market: startup settle failed")
    while True:
        try:
            clock = await asyncio.to_thread(alpaca_quote.get_clock)
            if clock["is_open"]:
                await asyncio.to_thread(poll_live)
                delay = POLL_INTERVAL_SECONDS
            else:
                await asyncio.to_thread(settle)
                until_open = (datetime.fromisoformat(clock["next_open"]) - datetime.now(ET)).total_seconds()
                delay = max(1.0, min(CLOSED_CHECK_SECONDS, until_open, MAX_CLOSED_SLEEP_SECONDS))
        except Exception:  # noqa: BLE001
            logger.exception("us_market: loop error")
            delay = ERROR_RETRY_SECONDS
        await asyncio.sleep(delay)
