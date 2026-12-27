"""Fetch the latest ABB share price (and the FX rate to the contribution currency)
from Yahoo Finance and write price.json. Runs on a schedule in GitHub Actions."""
import json
import sys
import time
import urllib.request
from datetime import datetime, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "."
UA = {"User-Agent": "Mozilla/5.0 (portfolio-price-bot)"}


def chart(symbol, rng="2y"):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range={rng}&interval=1d"
    last_err = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
                res = json.load(r)["chart"]["result"][0]
            meta = res["meta"]
            closes = res["indicators"]["quote"][0]["close"]
            hist = []
            for ts, c in zip(res.get("timestamp", []), closes):
                if c is not None:
                    d = datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")
                    hist.append([d, round(c, 4)])
            return meta, hist
        except Exception as e:  # network hiccup or rate limit: wait and retry
            last_err = e
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"{symbol}: {last_err}")


def iso(meta):
    return datetime.fromtimestamp(meta.get("regularMarketTime", time.time()), timezone.utc).isoformat()


def fx_rate(base, quote):
    """Rate base->quote with daily history. Some crosses (e.g. CHFEGP) have no
    history on Yahoo, so fall back to base->USD x USD->quote."""
    meta, hist = chart(f"{base}{quote}=X")
    if len(hist) >= 30:
        return meta.get("regularMarketPrice"), iso(meta), hist
    to_usd = (1.0, None, None) if base == "USD" else None
    if to_usd is None:
        m1, h1 = chart(f"{base}USD=X")
        to_usd = (m1.get("regularMarketPrice"), m1, dict(h1))
    m2, h2 = chart(f"{quote}=X")  # USD -> quote
    rate = round(to_usd[0] * m2.get("regularMarketPrice"), 6)
    if to_usd[2] is None:
        return rate, iso(m2), h2
    hist, last = [], None
    usd_q = dict(h2)
    for d in sorted(set(to_usd[2]) | set(usd_q)):
        a = to_usd[2].get(d) or (last and last[0])
        b = usd_q.get(d) or (last and last[1])
        if a and b:
            last = (a, b)
            hist.append([d, round(a * b, 6)])
    return rate, iso(m2), hist


def main():
    with open(f"{ROOT}/data.json", encoding="utf-8") as f:
        settings = json.load(f)["settings"]
    ticker = settings.get("ticker", "ABBN.SW")
    stock_cur = settings.get("stockCurrency", "CHF")
    cur = settings.get("contributionCurrency", stock_cur)

    meta, hist = chart(ticker)
    market_time = datetime.fromtimestamp(meta.get("regularMarketTime", time.time()), timezone.utc)
    # previous close = last daily close before the current trading day
    prev = None
    if hist:
        prev = hist[-2][1] if hist[-1][0] == market_time.strftime("%Y-%m-%d") and len(hist) > 1 else hist[-1][1]
    out = {
        "symbol": ticker,
        "currency": meta.get("currency", stock_cur),
        "price": meta.get("regularMarketPrice"),
        "previousClose": prev,
        "marketTime": market_time.isoformat(),
        "updated": datetime.now(timezone.utc).isoformat(),
        "history": hist,
    }
    if cur != stock_cur:
        rate, fx_time, fx_hist = fx_rate(stock_cur, cur)
        out["fx"] = {"pair": f"{stock_cur}{cur}", "rate": rate, "time": fx_time}
        out["fxHistory"] = fx_hist

    if not out["price"]:
        raise SystemExit("No price returned; keeping the old price.json")
    with open(f"{ROOT}/price.json", "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    print(f"{ticker} = {out['price']} {out['currency']}", out.get("fx", ""))


if __name__ == "__main__":
    main()
