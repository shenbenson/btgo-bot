// Yahoo Finance quote fetch — the primary price feed.
//
// This is the endpoint the `yfinance` Python library wraps, called directly with `fetch`.
// It needs no API key, which is why it goes in front of Twelve Data: the free Twelve Data
// tier is credit-metered, and the /btgo command plus the EOD cron can burn through it.
//
// The tradeoff is that these endpoints are undocumented and carry no SLA — the shape has
// changed before without notice, and Yahoo throttles by IP while Workers egress from shared
// Cloudflare addresses. So nothing here is load-bearing: every failure path returns null and
// lets features/btgo.js fall back to Twelve Data, which is exactly the behaviour that
// shipped before this file existed. That is also why there is no retry on a 429 — retrying
// into a shared egress IP is how one throttled request becomes a storm.

const QUOTE_URL = 'https://query1.finance.yahoo.com/v7/finance/quote';
const CRUMB_URL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';

// fc.yahoo.com answers 404 and sets the session cookie anyway, which is why the status is
// ignored below; the consent-gated finance.yahoo.com is the fallback for when it does not.
const COOKIE_URLS = ['https://fc.yahoo.com/', 'https://finance.yahoo.com/'];

// Yahoo serves a consent interstitial to clients that do not look like browsers, and the
// crumb endpoint hands back an HTML error page instead of a token. A browser UA keeps the
// JSON path open.
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// A single quote can cost four sequential requests (two cookie attempts, crumb, quote), so a
// per-request timeout alone does not bound the call — four slow hops would blow Discord's ~3s
// interaction window on their own and leave nothing for the Twelve Data fallback. The whole of
// fetchYahooQuote is budgeted by TOTAL_BUDGET_MS, and each hop gets the smaller of what is left
// and REQUEST_TIMEOUT_MS. The total is sized to fit a normal cold handshake (~1s) with room to
// spare, so it only bites when Yahoo is genuinely slow.
const REQUEST_TIMEOUT_MS = 1200;
const TOTAL_BUDGET_MS = 2000;

const CREDENTIALS_CACHE_KEY = 'https://cache.internal/yahoo/credentials';
const CREDENTIALS_TTL_SECONDS = 6 * 3600;

const MAX_CRUMB_LENGTH = 64;
const ERROR_BODY_CHARS = 200;

// Collapses Set-Cookie response headers into a request Cookie value. getSetCookie() is the
// only correct reader — get('set-cookie') folds multiple cookies into one comma-joined
// string that cannot be split safely, since Expires values contain commas too.
export function serializeCookies(headers) {
  const raw =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [headers.get('set-cookie')].filter(Boolean);

  const pairs = [];
  for (const entry of raw) {
    // Everything after the first `;` is attributes (Path, Expires, HttpOnly) — a request
    // header carries only the name=value pair.
    const pair = entry.split(';', 1)[0]?.trim();
    if (pair && pair.includes('=')) pairs.push(pair);
  }
  return pairs.join('; ');
}

// `deadline` is a Date.now() timestamp shared by every hop of one fetchYahooQuote call. Once it
// passes there is no time left for the fallback either, so the request is not even attempted.
async function yahooFetch(url, deadline, init = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    console.warn('yahoo: time budget exhausted before', String(url));
    return null;
  }

  try {
    return await fetch(url, {
      ...init,
      // A GET from a Worker whose response the origin marks cacheable is served from
      // Cloudflare's edge cache, keyed by URL — and this URL is byte-identical poll after
      // poll (same symbol, same crumb for six hours). That would replay one response for
      // hours: a 200, well-formed, never falling through to the backup, and never changing
      // price. A quote is the one response that must not come from a cache.
      cache: 'no-store',
      signal: AbortSignal.timeout(Math.min(remaining, REQUEST_TIMEOUT_MS)),
      headers: { 'user-agent': USER_AGENT, ...(init.headers ?? {}) },
    });
  } catch (err) {
    console.error('yahoo fetch failed:', String(url), err);
    return null;
  }
}

// A truncated error body for logging. Never throws — diagnostics must not add failures.
async function errorBody(res) {
  try {
    return (await res.text()).slice(0, ERROR_BODY_CHARS);
  } catch {
    return '<unreadable>';
  }
}

async function fetchCookie(deadline) {
  for (const url of COOKIE_URLS) {
    // `manual` keeps the cookie-setting response itself in hand; following the redirect
    // would hand back the destination's headers instead.
    const res = await yahooFetch(url, deadline, { redirect: 'manual' });
    if (!res) continue;
    const cookie = serializeCookies(res.headers);
    if (cookie) return cookie;
  }
  console.warn('yahoo: no session cookie');
  return null;
}

async function fetchCrumb(cookie, deadline) {
  const res = await yahooFetch(CRUMB_URL, deadline, {
    headers: { cookie, accept: 'text/plain' },
  });
  if (!res) return null;

  if (!res.ok) {
    console.warn(`yahoo: crumb request failed (${res.status})`, await errorBody(res));
    return null;
  }

  const crumb = (await res.text()).trim();
  // A consent page or error HTML comes back 200 here, so the body has to be checked for
  // shape rather than trusted on status alone.
  if (!crumb || crumb.length > MAX_CRUMB_LENGTH || crumb.includes('<')) {
    console.warn('yahoo: crumb response was not a token');
    return null;
  }
  return crumb;
}

// The /v7/finance/quote endpoint wants a session cookie plus a matching crumb token, which
// is two extra requests. The pair is cached so the handshake is not paid on every quote —
// caches.default is per-colo rather than global, so this is a hit rate, not a guarantee.
async function readCachedCredentials() {
  const hit = await caches.default.match(new Request(CREDENTIALS_CACHE_KEY));
  if (!hit) return null;
  try {
    return await hit.json();
  } catch {
    return null;
  }
}

async function cacheCredentials(credentials) {
  const body = new Response(JSON.stringify(credentials), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${CREDENTIALS_TTL_SECONDS}`,
    },
  });
  await caches.default.put(new Request(CREDENTIALS_CACHE_KEY), body).catch(() => {});
}

// `force` is the 401/403 path: the cached pair was accepted when it was written and has
// since stopped working, so the cache must be bypassed rather than read again.
async function getCredentials(deadline, force = false) {
  if (!force) {
    const held = await readCachedCredentials();
    if (held?.cookie && held?.crumb) return held;
  }

  const cookie = await fetchCookie(deadline);
  if (!cookie) return null;
  const crumb = await fetchCrumb(cookie, deadline);
  if (!crumb) return null;

  const fresh = { cookie, crumb };
  await cacheCredentials(fresh);
  return fresh;
}

// One quote request. Returns the row on success, 'stale' when the credentials were
// rejected, and null for every other failure.
async function quoteRequest(symbol, credentials, deadline) {
  const url = new URL(QUOTE_URL);
  url.searchParams.set('symbols', symbol);
  url.searchParams.set('crumb', credentials.crumb);

  const res = await yahooFetch(url, deadline, {
    headers: { accept: 'application/json', cookie: credentials.cookie },
  });
  if (!res) return null;

  if (res.status === 401 || res.status === 403) return 'stale';

  if (!res.ok) {
    console.warn(`yahoo: quote request failed (${res.status})`, await errorBody(res));
    return null;
  }

  try {
    const body = await res.json();
    const rows = body?.quoteResponse?.result;
    // A 200 whose body is not the documented shape is a failure, not an empty answer.
    if (!Array.isArray(rows)) return null;
    // A symbol Yahoo does not know is simply absent from `result` — there is no error for it.
    return rows.find((row) => row?.symbol?.toUpperCase() === symbol.toUpperCase()) ?? null;
  } catch {
    console.warn('yahoo: quote response was not JSON');
    return null;
  }
}

// The latest quote for `symbol` in the shape features/btgo.js formats, or null if Yahoo
// could not answer. Never throws: a null here means "ask the backup".
export async function fetchYahooQuote(symbol) {
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  let credentials = await getCredentials(deadline);
  if (!credentials) return null;

  let row = await quoteRequest(symbol, credentials, deadline);
  if (row === 'stale') {
    // One retry, and only after a successful re-handshake. If the second attempt is
    // rejected too, the problem is not the credentials and Twelve Data takes the request.
    // The retry draws on the same budget, so it only happens if there is time left for it.
    credentials = await getCredentials(deadline, true);
    row = credentials ? await quoteRequest(symbol, credentials, deadline) : null;
  }
  if (!row || row === 'stale') return null;

  return toQuote(symbol, row);
}

// regularMarketPrice rather than postMarketPrice on purpose: the EOD report wants the
// closing print, and the slash command wants the session price, so the regular-session
// figure is right in both cases and the extended-hours one never is.
function toQuote(symbol, row) {
  const price = Number(row.regularMarketPrice);
  if (!Number.isFinite(price) || price === 0) return null;

  // Standing in the current price for a missing previous close would render a real-looking
  // "■ +0.00 (0.00%)" and a grey bar — a fabricated flat day, indistinguishable from a genuine
  // one. Thin tickers are exactly where Yahoo omits this field, so treat it as a miss and let
  // Twelve Data answer instead; that feed throws on a missing previous_close rather than
  // inventing one.
  const prevClose = Number(row.regularMarketPreviousClose);
  if (!Number.isFinite(prevClose) || prevClose === 0) return null;

  return {
    symbol: row.symbol?.toUpperCase() ?? symbol.toUpperCase(),
    price,
    prevClose,
    ts: Number.isFinite(row.regularMarketTime) ? row.regularMarketTime : Math.floor(Date.now() / 1000),
    exchange: row.fullExchangeName ?? row.exchange ?? null,
    // marketState is REGULAR / PRE / POST / CLOSED — only the first is the open session.
    marketOpen: typeof row.marketState === 'string' ? row.marketState === 'REGULAR' : null,
    name: row.shortName ?? row.longName ?? null,
    source: 'yahoo',
  };
}
