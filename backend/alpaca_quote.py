"""Thin client for Alpaca's US market data (free "Basic" plan) -- the US
counterpart of sinopac_quote.py. Credentials come from ALPACA_API_KEY /
ALPACA_API_SECRET in the project's .env (or the process environment).

Free-plan facts this is built around (measured 2026-12-01, see
../Alpaca_demo/README.md):
  - feed=iex is real-time but only IEX's own trades. Fine as an intraday
    "last price" for liquid names, but its daily bar isn't the market's:
    IEX volume is a few % of the total, and its close misses the closing
    auction (AAPL 2026-11-30: IEX 352.57 vs official 354.00).
  - feed=delayed_sip is the whole market, 15 minutes late -- used for the
    live row's open/high/low/volume.
  - feed=sip historical bars match Yahoo's closes exactly, but can't reach
    into the last 15 minutes (403) -- so `end` is always clamped.
  - One invalid symbol (e.g. an index like ^GSPC) fails a whole batch with
    400, so indices are filtered out here; unknown tickers are just absent.
  - 200 data requests/min.
"""
import os
import time
from datetime import datetime, timedelta, timezone

import requests

_ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
DATA_URL = "https://data.alpaca.markets"
REQUEST_TIMEOUT = 10
SIP_RECENT_BLACKOUT = timedelta(minutes=16)  # free plan can't query the last 15 min of SIP
CLOCK_CACHE_SECONDS = 30
MAX_SYMBOLS_PER_CALL = 100


def _read_env():
    vals = {}
    try:
        with open(_ENV_PATH, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    vals[k.strip()] = v.strip()
    except OSError:
        pass
    return vals


_env = _read_env()
API_KEY = os.environ.get("ALPACA_API_KEY") or _env.get("ALPACA_API_KEY")
API_SECRET = os.environ.get("ALPACA_API_SECRET") or _env.get("ALPACA_API_SECRET")
# Paper keys start with "PK"; the clock/calendar live on the trading host.
TRADING_URL = "https://paper-api.alpaca.markets" if (API_KEY or "").startswith("PK") else "https://api.alpaca.markets"

_session = requests.Session()
_session.headers.update({"APCA-API-KEY-ID": API_KEY or "", "APCA-API-SECRET-KEY": API_SECRET or ""})
_clock_cache = None  # (fetched_at_monotonic, clock dict)


def configured():
    return bool(API_KEY and API_SECRET)


def _get(url, params=None):
    """GET -> parsed JSON; raises RuntimeError with Alpaca's own message."""
    if not configured():
        raise RuntimeError("Alpaca 未設定（.env 缺 ALPACA_API_KEY / ALPACA_API_SECRET）")
    try:
        r = _session.get(url, params=params, timeout=REQUEST_TIMEOUT)
    except requests.RequestException as e:
        raise RuntimeError(f"連不上 Alpaca：{e}") from e
    if not r.ok:
        try:
            msg = r.json().get("message") or r.text
        except ValueError:
            msg = r.text
        raise RuntimeError(f"Alpaca {r.status_code}: {msg}")
    return r.json()


def to_alpaca(yahoo_symbol):
    """'AAPL' -> 'AAPL', 'BRK-B' -> 'BRK.B'; None for what Alpaca's stock
    endpoints can't serve (indices like ^GSPC, non-US suffixes)."""
    if yahoo_symbol.startswith("^") or "=" in yahoo_symbol or "." in yahoo_symbol:
        return None
    return yahoo_symbol.replace("-", ".")


def _alpaca_map(yahoo_symbols):
    return {a: y for y in yahoo_symbols if (a := to_alpaca(y))}


def get_clock():
    """{'is_open', 'next_open', 'next_close', 'timestamp'} (ISO strings with
    the US/Eastern offset), cached briefly -- every poll loop asks."""
    global _clock_cache
    now = time.monotonic()
    if _clock_cache and now - _clock_cache[0] < CLOCK_CACHE_SECONDS:
        return _clock_cache[1]
    clock = _get(f"{TRADING_URL}/v2/clock")
    _clock_cache = (now, clock)
    return clock


def get_calendar(start, end):
    """Trading sessions between two YYYY-MM-DD dates: [{'date', 'open',
    'close'}...], with exchange holidays absent and early closes (13:00)
    reflected in 'close' -- US/Eastern wall-clock times."""
    return _get(f"{TRADING_URL}/v2/calendar", {"start": start, "end": end})


def get_live(yahoo_symbols):
    """{yahoo_symbol: {'price', 'trade_time', 'session_date', 'open', 'high',
    'low', 'volume'}} for whichever symbols Alpaca has. Price/time are IEX's
    real-time last trade; open/high/low/volume are the 15-min-delayed
    whole-market daily bar (widened to include the live price), falling
    back to IEX's own bar in the first 15 minutes of a session."""
    amap = _alpaca_map(yahoo_symbols)
    out = {}
    syms = list(amap)
    for i in range(0, len(syms), MAX_SYMBOLS_PER_CALL):
        batch = ",".join(syms[i:i + MAX_SYMBOLS_PER_CALL])
        iex = _get(f"{DATA_URL}/v2/stocks/snapshots", {"symbols": batch, "feed": "iex"})
        sip = _get(f"{DATA_URL}/v2/stocks/snapshots", {"symbols": batch, "feed": "delayed_sip"})
        for a, snap in iex.items():
            trade = (snap or {}).get("latestTrade") or {}
            if trade.get("p") is None:
                continue
            price = trade["p"]
            iex_bar = snap.get("dailyBar") or {}
            sip_bar = ((sip.get(a) or {}).get("dailyBar")) or {}
            bar = sip_bar if sip_bar.get("t") == iex_bar.get("t") else iex_bar
            hi, lo = bar.get("h"), bar.get("l")
            out[amap[a]] = {
                "price": price,
                "trade_time": trade.get("t"),
                "session_date": (iex_bar.get("t") or trade.get("t") or "")[:10],
                "open": bar.get("o"),
                "high": max(hi, price) if hi is not None else price,
                "low": min(lo, price) if lo is not None else price,
                "volume": bar.get("v"),
            }
    return out


def get_daily_bars(yahoo_symbols, start, end=None):
    """{yahoo_symbol: [{'date', 'open', 'high', 'low', 'close', 'volume'}]}
    -- whole-market (SIP) daily bars, split-adjusted like Yahoo's `close`,
    for start..end (YYYY-MM-DD). `end` is clamped out of the free plan's
    15-minute SIP blackout."""
    amap = _alpaca_map(yahoo_symbols)
    latest_ok = datetime.now(timezone.utc) - SIP_RECENT_BLACKOUT
    end_ts = latest_ok
    if end:
        end_ts = min(latest_ok, datetime.fromisoformat(end).replace(tzinfo=timezone.utc) + timedelta(days=1))
    out = {y: [] for y in amap.values()}
    syms = list(amap)
    for i in range(0, len(syms), MAX_SYMBOLS_PER_CALL):
        params = {
            "symbols": ",".join(syms[i:i + MAX_SYMBOLS_PER_CALL]), "timeframe": "1Day",
            "start": start, "end": end_ts.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "feed": "sip", "adjustment": "split", "limit": 10000,
        }
        while True:
            data = _get(f"{DATA_URL}/v2/stocks/bars", params)
            for a, bars in (data.get("bars") or {}).items():
                out[amap[a]] += [
                    {"date": b["t"][:10], "open": b["o"], "high": b["h"], "low": b["l"], "close": b["c"], "volume": b["v"]}
                    for b in bars
                ]
            token = data.get("next_page_token")
            if not token:
                break
            params["page_token"] = token
    return out
