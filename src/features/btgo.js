import { discordApi } from '../lib/discord.js';
import { moveColor } from '../lib/colors.js';
import { fetchYahooQuote } from './yahoo.js';
import { fetchTwelveDataQuote } from './twelvedata.js';

const SYMBOL = 'BTGO';

const QUOTE_CACHE_KEY = `https://cache.internal/quote/${SYMBOL}`;
const QUOTE_TTL_SECONDS = 30;

const SOURCE_LABELS = {
  yahoo: 'Yahoo Finance',
  twelvedata: 'Twelve Data',
};

// The latest quote: Yahoo first, Twelve Data for whatever Yahoo did not answer.
//
// The 30s cache sits above both feeds rather than inside either, so a burst of /btgo calls
// costs one upstream request no matter which feed served it — and a cached Yahoo quote does
// not send the next caller to the metered backup.
export async function getQuote(env) {
  const cached = await readCachedQuote();
  if (cached) return cached;

  let quote = null;
  try {
    quote = await fetchYahooQuote(SYMBOL);
  } catch (err) {
    // The primary is an unofficial endpoint, so an unhandled throw is a live possibility
    // and must not become an outage — it falls through to the backup like any other miss.
    console.error('yahoo quote threw:', err);
  }

  if (!quote) {
    console.log('yahoo had no quote for', SYMBOL, '— falling back to Twelve Data');
    quote = await fetchTwelveDataQuote(SYMBOL, env);
  }

  await cacheQuote(quote);
  return quote;
}

async function readCachedQuote() {
  const hit = await caches.default.match(new Request(QUOTE_CACHE_KEY));
  if (!hit) return null;
  try {
    return await hit.json();
  } catch {
    return null;
  }
}

async function cacheQuote(quote) {
  const body = new Response(JSON.stringify(quote), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${QUOTE_TTL_SECONDS}`,
    },
  });
  await caches.default.put(new Request(QUOTE_CACHE_KEY), body).catch(() => {});
}

// The /btgo reply. `timestamp` is the quote time, not the render time — Discord renders it
// in each reader's own timezone, which is the one bit of formatting worth handing off.
export function buildQuoteEmbed(quote) {
  const { price, prevClose } = quote;
  const delta = price - prevClose;
  const pct = prevClose === 0 ? 0 : (delta / prevClose) * 100;

  const session =
    quote.marketOpen === null ? null : quote.marketOpen ? 'Market open' : 'Market closed';

  return {
    title: quote.name ? `${SYMBOL} · ${quote.name}` : SYMBOL,
    url: `https://finance.yahoo.com/quote/${encodeURIComponent(SYMBOL)}`,
    color: moveColor(pct),
    fields: [
      { name: 'Price', value: `**$${price.toFixed(2)}**`, inline: true },
      { name: 'Day change', value: changeText(delta, pct), inline: true },
      { name: 'Prev close', value: `$${prevClose.toFixed(2)}`, inline: true },
    ],
    footer: { text: [session, quote.exchange, sourceLabel(quote)].filter(Boolean).join(' · ') },
    timestamp: new Date(quote.ts * 1000).toISOString(),
  };
}

// The 4:05 PM ET close report. Dated in ET in the title because that is the session it
// describes, regardless of where it is being read.
export function buildCloseEmbed(quote) {
  const { price: close, prevClose } = quote;
  const delta = close - prevClose;
  const pct = prevClose === 0 ? 0 : (delta / prevClose) * 100;

  const today = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date());

  return {
    title: `📈 ${SYMBOL} Daily Close — ${today}`,
    url: `https://finance.yahoo.com/quote/${encodeURIComponent(SYMBOL)}`,
    color: moveColor(pct),
    fields: [
      { name: 'Close', value: `**$${close.toFixed(2)}**`, inline: true },
      { name: 'Change', value: changeText(delta, pct), inline: true },
      { name: 'Prev close', value: `$${prevClose.toFixed(2)}`, inline: true },
    ],
    footer: { text: [quote.exchange, sourceLabel(quote)].filter(Boolean).join(' · ') },
    timestamp: new Date(quote.ts * 1000).toISOString(),
  };
}

export async function postDailyUpdate(env) {
  const quote = await getQuote(env);
  await discordApi(
    `/channels/${env.DISCORD_BTGO_CHANNEL_ID}/messages`,
    { method: 'POST', body: JSON.stringify({ embeds: [buildCloseEmbed(quote)] }) },
    env.DISCORD_BOT_TOKEN,
  );
}

// Returns true only at 4:05 PM New York time on weekdays.
export function shouldRunEod(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return (
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(get('weekday')) &&
    get('hour') === '16' &&
    get('minute') === '05'
  );
}

// Which feed served the price. Worth showing: the two disagree on freshness and on how much
// detail they carry, so "why does this look different today" has a visible answer.
function sourceLabel(quote) {
  const label = SOURCE_LABELS[quote.source];
  return label ? `via ${label}` : 'source unknown';
}

// The arrow repeats what the accent bar says, on purpose: the bar is colour alone, and this
// is the same fact in a form that survives a colour-blind reader and a greyscale screenshot.
function changeText(delta, pct) {
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '■';
  return `${arrow} **${signed(delta)}** (${signed(pct)}%)`;
}

function signed(n) {
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
}
