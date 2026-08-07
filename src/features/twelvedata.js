// Twelve Data quote fetch — the backup price feed.
//
// This was the only feed until Yahoo went in front of it (see features/yahoo.js). It is
// keyed and metered, so it is now only reached when Yahoo declines to answer. Unlike the
// primary this throws rather than returning null: by the time it runs there is nothing left
// to fall back to, so a failure here is the whole request failing and the caller needs to
// hear about it.

export async function fetchTwelveDataQuote(symbol, env) {
  if (!env.TWELVE_DATA_API_KEY) {
    throw new Error('Twelve Data fallback unavailable: TWELVE_DATA_API_KEY is not set');
  }

  const res = await fetch(
    `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`,
    { headers: { Accept: 'application/json' } },
  );

  if (!res.ok) throw new Error(`Twelve Data request failed: ${res.status}`);

  const data = await res.json();
  if (data.code || !data.close || !data.previous_close) {
    throw new Error(data.message || 'Malformed quote response');
  }

  return {
    symbol: data.symbol?.toUpperCase() ?? symbol.toUpperCase(),
    price: Number(data.close),
    prevClose: Number(data.previous_close),
    ts: quoteTime(data),
    exchange: data.exchange ?? null,
    marketOpen: typeof data.is_market_open === 'boolean' ? data.is_market_open : null,
    name: data.name ?? null,
    source: 'twelvedata',
  };
}

// `timestamp` is unix seconds when present; `datetime` is a date or date-time string in the
// exchange's own timezone, which Date.parse reads as UTC — close enough for an "as of" line,
// and the poll time stands in when neither field is usable.
function quoteTime(data) {
  const stamp = Number(data.timestamp);
  if (Number.isFinite(stamp) && stamp > 0) return stamp;

  const parsed = data.datetime ? Date.parse(data.datetime) : NaN;
  if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);

  return Math.floor(Date.now() / 1000);
}
