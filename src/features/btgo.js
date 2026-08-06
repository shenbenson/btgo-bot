import { discordApi } from '../lib/discord.js';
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

export function formatSlashReply(quote) {
  const { price, prevClose } = quote;
  const delta = price - prevClose;
  const pct = prevClose === 0 ? 0 : (delta / prevClose) * 100;
  const arrow = delta > 0 ? '🟢' : delta < 0 ? '🔴' : '⚪';
  const market = quote.marketOpen === null ? '' : quote.marketOpen ? 'Market open' : 'Market closed';
  const venue = quote.exchange ? ` (${quote.exchange})` : '';

  return [
    `**BTGO** ${arrow}`,
    `Price: **$${price.toFixed(2)}**`,
    `Day change: **${signed(delta)}** (**${signed(pct)}%**)`,
    [market, `As of: ${formatEt(quote.ts)}${venue}`].filter(Boolean).join(' · '),
    `-# ${sourceLabel(quote)}`,
  ].join('\n');
}

export function formatDailyPost(quote) {
  const { price: close, prevClose } = quote;
  const delta = close - prevClose;
  const pct = prevClose === 0 ? 0 : (delta / prevClose) * 100;
  const arrow = delta > 0 ? '🟢' : delta < 0 ? '🔴' : '⚪';

  const today = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date());

  return [
    `📈 **BTGO Daily Close Report — ${today}**`,
    `${arrow} Close: **$${close.toFixed(2)}**`,
    `Change vs prior close: **${signed(delta)}** (**${signed(pct)}%**)`,
    `Previous close: **$${prevClose.toFixed(2)}**`,
    `-# ${sourceLabel(quote)}`,
  ].join('\n');
}

export async function postDailyUpdate(env) {
  const quote = await getQuote(env);
  const content = formatDailyPost(quote);
  await discordApi(
    `/channels/${env.DISCORD_BTGO_CHANNEL_ID}/messages`,
    { method: 'POST', body: JSON.stringify({ content }) },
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

function formatEt(ts) {
  return `${new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts * 1000))} ET`;
}

function signed(n) {
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
}
