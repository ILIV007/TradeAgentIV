// TradeAgent IV — Market State (v6 §1): ONE structured snapshot of the
// whole market per cycle. Every source is fail-soft (a dead source yields
// null fields, never a dead state); prices are the only hard requirement —
// if all price APIs fail, buildMarketState throws and callers stay silent.
import { COINS, COINGECKO_BASE } from './config.js';
import { getCoins, getGlobal, getFearGreed, getBinanceFutures, api } from './data.js';
import { fetchWithTimeout } from './utils.js';
import { kvGetJSON, kvPutJSON } from './store.js';

const safe = (label, fn) => fn().catch((e) => { console.error(`[STATE] ${label}:`, e.message); return null; });
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ── New sources (all free, no key — live-verified 2026-11-02) ──────────

async function getDeribit() {
  // v6.1.30: DVOL only, ONE attempt. The ticker call is gone (OI comes from
  // the CoinGecko /derivatives row in the same build), and api()'s default
  // 3 retries burned up to 6 subrequests per tick on a host that is dead
  // from the Worker (dvol null on every sampled Dec tick). The volatility
  // rows are [ts, open, high, low, close] — close is [4].
  const now = Date.now();
  const dvol = await safe('deribit dvol', () => api(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${now - 86400000}&end_timestamp=${now}&resolution=3600`, {}, 1));
  const rows = dvol?.result?.data || [];
  return { dvol: rows.length ? rows[rows.length - 1][4] : null };
}

// Realized-volatility fallback for DVOL (v6.1.30): annualized stdev of the
// hourly log returns in the 7d BTC sparkline already fetched for the chart
// — zero extra subrequests, and it fills the column honestly (labelled
// RV7d, never DVOL) while Deribit is unreachable from the Worker.
function realizedVol(points) {
  if (!Array.isArray(points) || points.length < 24) return null;
  const rets = [];
  for (let i = 1; i < points.length; i++) {
    if (points[i] > 0 && points[i - 1] > 0) rets.push(Math.log(points[i] / points[i - 1]));
  }
  if (rets.length < 23) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
  // Sparkline spacing is hourly (market_chart days=7): sqrt(24*365) annualizes.
  return sd * Math.sqrt(24 * 365) * 100;
}

async function getMempool() {
  const [fees, hr] = await Promise.all([
    safe('mempool fees', () => api('https://mempool.space/api/v1/fees/recommended', {}, 1)),
    safe('mempool hashrate', () => api('https://mempool.space/api/v1/mining/hashrate/3d', {}, 1)),
  ]);
  return {
    feeFast: fees?.fastestFee ?? null,
    feeHalfHour: fees?.halfHourFee ?? null,
    hashrateEHs: hr?.currentHashrate ? hr.currentHashrate / 1e18 : null,
  };
}

async function getDefi(env) {
  // v6.1.11 CPU diet dropped the DefiLlama stablecoins payload (~435KB
  // parse) and the flagship table printed '—' for Stablecoins 7d ever
  // since. v6.1.30 refills it cheaply: USDT+USDC are ~96% of stablecoin
  // supply, and CoinGecko market_chart (days=7, ~17KB each, one attempt)
  // carries market_caps — for a $1-pegged coin that IS the supply series.
  const key = env?.COINGECKO_API_KEY;
  const chart = (id) => safe(`stable ${id}`, () => api(`${COINGECKO_BASE}/coins/${id}/market_chart?vs_currency=usd&days=7`, key ? { headers: { 'x-cg-demo-api-key': key } } : {}, 1));
  const [chains, usdt, usdc] = await Promise.all([
    safe('defillama chains', () => api('https://api.llama.fi/v2/chains', {}, 1)), chart('tether'), chart('usd-coin'),
  ]);
  const tvl = Array.isArray(chains) ? chains.reduce((a, c) => a + (c.tvl || 0), 0) : null;
  let nowCap = 0, prevCap = 0;
  const capSeries = [usdt, usdc].map((c) => c?.market_caps || []);
  if (capSeries.every((caps) => caps.length >= 2 && caps[0][1] > 0 && caps[caps.length - 1][1] > 0)) {
    for (const caps of capSeries) { nowCap += caps[caps.length - 1][1]; prevCap += caps[0][1]; }
  } // one missing leg is not total stablecoin supply
  return {
    tvl,
    stableSupply: nowCap || null,
    stableDelta7dPct: nowCap && prevCap ? ((nowCap - prevCap) / prevCap) * 100 : null,
  };
}

// ShowMyTrades public calendar (free/keyless, automated use in our own
// product documented; attribution is rendered on the calendar post).
// CAD CPI actual verified live 2026-12-14 against Reuters, so past
// high-impact actuals now reach the watcher (and still land as KV evidence).
const MACRO_URL = 'https://showmytrades.com/api/public/calendar/v1?impact=all&days=14';
const MACRO_FRESH_MS = 60 * 60000;       // source refreshes every 30m; ticks are every 30m
const MACRO_LAST_GOOD_MS = 18 * 3600000; // beyond this a calendar is not presented as current

function macroShape(events, fetchedAt, stale, now) {
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' });
  const ahead = events.filter((e) => e.ts > now && /high/i.test(e.impact || '')).sort((a, b) => a.ts - b.ts).slice(0, 10);
  return {
    today: events.filter((e) => new Date(e.ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' }) === today).sort((a, b) => a.ts - b.ts),
    // A print just before Tehran midnight is no longer "today" an hour later.
    recent: events.filter((e) => e.ts <= now && now - e.ts <= 3 * 3600000 && /high/i.test(e.impact || '')),
    nextHighImpact: ahead[0] || null, ahead,
    source: 'ShowMyTrades', fetchedAt, stale: !!stale,
  };
}

async function getMacro(env) {
  const now = Date.now();
  const cache = await kvGetJSON(env, 'macro:cache:v1');
  const cached = Array.isArray(cache?.events) && cache.events.length && Number.isFinite(cache.fetchedAt) ? cache : null;
  // A pre-actuals cache is refetched, but stays the last-good fallback.
  if (cached?.actuals && now - cached.fetchedAt < MACRO_FRESH_MS) return macroShape(cached.events, cached.fetchedAt, false, now);

  let data = null, error = null;
  try {
    const r = await fetchWithTimeout(MACRO_URL, { headers: { Accept: 'application/json', 'User-Agent': 'TradeAgentIV/4.2' } }, 15000);
    if (!r.ok) error = { kind: 'http', status: r.status, message: (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 160) };
    else {
      try { data = await r.json(); } catch (e) { error = { kind: 'parse', status: r.status, message: e.message }; }
    }
  } catch (e) { error = { kind: 'network', message: e.message }; }

  const raw = Array.isArray(data?.events) ? data.events : null;
  const events = (raw || []).map((e) => { const ts = Number(e.ts) * 1000; return {
    id: String(e.id || ''), title: String(e.title || ''), country: String(e.currency || ''),
    impact: String(e.impact || ''), ts,
    forecast: String(e.forecast || ''), previous: String(e.previous || ''),
    actual: /high/i.test(e.impact || '') && ts <= now ? String(e.actual || '') : '',
  }; }).filter((e) => e.title && e.country && Number.isFinite(e.ts) && e.ts > 0);
  if (!error && !events.length) error = { kind: 'parse', message: raw ? 'empty or invalid events array' : 'missing events array' };

  if (error) {
    await kvPutJSON(env, 'macro:lastError', { ts: now, source: 'ShowMyTrades', ...error, cacheFetchedAt: cached?.fetchedAt || null });
    return cached && now - cached.fetchedAt <= MACRO_LAST_GOOD_MS ? macroShape(cached.events, cached.fetchedAt, true, now) : null;
  }

  // The feed starts 6h in the past: retain only recent-cache events from
  // today that are older than that window. An event inside the fresh
  // window but absent upstream may have been moved or cancelled, and a
  // future cached row is never retained for the same reason.
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' });
  const retained = cached && now - cached.fetchedAt <= MACRO_LAST_GOOD_MS
    ? cached.events.filter((e) => e.ts < now - 6 * 3600000 && new Date(e.ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' }) === today)
    : [];
  const byId = new Map();
  for (const e of [...retained, ...events])
    byId.set(e.id || `${e.title}|${e.ts}`, e);
  const merged = [...byId.values()].sort((a, b) => a.ts - b.ts);
  await kvPutJSON(env, 'macro:cache:v1', { fetchedAt: now, actuals: true, generatedAt: data.generated_at || null, events: merged });
  try { await env?.ALERTS_KV?.delete('macro:lastError'); } catch {}

  const observed = raw.filter((e) => /high/i.test(e.impact || '') && String(e.actual || '') && Number(e.ts) * 1000 <= now)
    .map((e) => ({ id: String(e.id || ''), title: String(e.title || ''), currency: String(e.currency || ''), ts: Number(e.ts) * 1000,
      forecast: String(e.forecast || ''), previous: String(e.previous || ''), actual: String(e.actual), status: e.status || '', confidence: e.confidence || '', observedAt: now }));
  if (observed.length) {
    const prior = (await kvGetJSON(env, 'macro:actualEvidence')) || [];
    const seen = new Map(prior.map((e) => [e.id || `${e.title}|${e.ts}`, e]));
    for (const e of observed) if (!seen.has(e.id || `${e.title}|${e.ts}`)) seen.set(e.id || `${e.title}|${e.ts}`, e);
    await kvPutJSON(env, 'macro:actualEvidence', [...seen.values()].slice(-20));
  }
  return macroShape(merged, now, false, now);
}

const NEWS_FEEDS = [
  ['CoinTelegraph', 'https://cointelegraph.com/rss'],
  ['Decrypt', 'https://decrypt.co/feed'],
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
];
const NEWS_HOT = /hack|exploit|cpi|fomc|federal reserve|rate (cut|hike)|inflation/i;
// Topic words (single source of truth): NEWS_KEEP is built from this list,
// and newsTopic()/newsTopics() report which words a headline matched — the
// flagship validator uses them to require a driver that names a headline
// event. Dec 5 21:00: the filter missed the OpenAI revenue miss, the Trump
// Media margin call and the leveraged-trader liquidation stories (no
// keyword) — and 'war' as a bare substring kept a Kraken story only because
// "Payward" contains it, so the short generic words carry boundaries.
const NEWS_TOPIC_WORDS = ['fed\\w*', 'fomc', '\\bcpi\\b', 'inflation', '\\betfs?\\b', 'sec\\b', 'hack', 'exploit', 'tariff', 'liquidat', 'treasury', '\\boil\\b', '\\bwar\\b', '\\brates?\\b', 'tether', 'usdt', 'buffett', 'berkshire', 'strategy', 'saylor', 'uniswap', '\\buni\\b', 'nvidia', 'huang', 'bitwise', 'fireblocks', 'ripple', 'xrp', 'metaplanet', 'coinbase', 'binance', 'blackrock', 'goldman', 'fidelity', 'grayscale', 'streak', 'quantum', 'openai', 'anthropic', '\\bmargins?\\b', 'leverag', 'outflow', 'inflow', 'payroll', 'job\\w*'];
const NEWS_KEEP = new RegExp(`(${NEWS_TOPIC_WORDS.join('|')})`, 'i');
// Per-word matchers, precompiled: the filter's single regex can't say WHICH
// words a headline matched, and the validator needs all of them.
const TOPIC_RES = NEWS_TOPIC_WORDS.map((frag) => ({
  word: frag.replace(/^\\b/, '').replace(/\\b$/, '').replace(/s\?$/, '').replace(/\\w\*$/, '').replace(/\?$/, ''),
  re: new RegExp(frag, 'i'),
}));
// The topic word that kept this headline (leftmost match), or null — the
// getNews diversity cap groups by this one word per headline.
function newsTopic(title) {
  const text = String(title || '');
  let best = null;
  for (const t of TOPIC_RES) {
    const m = text.match(t.re);
    if (m && (best === null || m.index < best.index)) best = { word: t.word, index: m.index };
  }
  return best ? best.word : null;
}
// Every topic word this headline matches — the flagship validator accepts a
// driver naming ANY of them (a payrolls headline is 'fed' + 'rate' + 'job';
// a driver citing the jobs number covers it).
function newsTopics(title) {
  const out = [];
  for (const t of TOPIC_RES) if (t.re.test(title) && !out.includes(t.word)) out.push(t.word);
  return out;
}

// RSS titles arrive with HTML entities (&#39; in the Dec 5 21:00 state).
const decodeEntities = (t) => t.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function getNews(env = null) {
  const items = [];
  await Promise.all(NEWS_FEEDS.map(async ([src, url]) => {
    try {
      const r = await fetchWithTimeout(url, {}, 10000);
      if (!r.ok) return;
      const xml = await r.text();
      for (const m of xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/g)) {
        const title = decodeEntities(m[1].replace(/<[^>]+>/g, '').trim());
        const ts = Date.parse(m[2]);
        if (title && NEWS_KEEP.test(title) && ts > 0) items.push({ title, src, ts, impact: NEWS_HOT.test(title) ? 'high' : 'normal' });
      }
    } catch (e) { console.error('[STATE] RSS', src, e.message); }
  }));
  // A headline price is only true at publication: undated, future-dated
  // and >36h items are not current-market evidence (10 min of feed clock
  // skew is not future-dating). Dedup the same story across feeds by
  // normalized title before the per-topic cap.
  const now = Date.now();
  // Last-good merge: one dead RSS feed must not erase its still-fresh
  // headlines from the next flagship (Dec 13 counts swung 9 to 1).
  const cached = env ? (await kvGetJSON(env, 'news:lastGood')) || [] : [];
  const words = (t) => new Set(String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 2));
  // All amounts, not just the first: Dec 13 live, the matching exploit
  // figure was the second amount and written '$9.9 million' vs '$9.86M'.
  const amounts = (t) => [...String(t).matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(thousands?|millions?|billions?|trillions?|[kmbt])\b/gi)]
    .map((m) => Number(m[1].replace(/,/g, '')) * { k: 1e3, thousand: 1e3, thousands: 1e3, m: 1e6, million: 1e6, millions: 1e6, b: 1e9, billion: 1e9, billions: 1e9, t: 1e12, trillion: 1e12, trillions: 1e12 }[m[2].toLowerCase()]);
  const sameStory = (a, b) => {
    const wa = words(a.title), wb = words(b.title);
    const common = [...wa].filter((w) => wb.has(w)).length;
    if (common / Math.max(1, new Set([...wa, ...wb]).size) >= 0.65) return true;
    if (!/hack|exploit|breach|drain/i.test(a.title) || !/hack|exploit|breach|drain/i.test(b.title)) return false;
    return amounts(a.title).some((x) => amounts(b.title).some((y) => x && y && Math.abs(x - y) / Math.max(x, y) <= 0.02));
  };
  const fresh = [];
  for (const it of [...items, ...cached].filter((it) => it?.title && it.ts <= now + 10 * 60000 && now - it.ts <= 36 * 3600000).sort((a, b) => b.ts - a.ts))
    if (!fresh.some((x) => sameStory(x, it))) fresh.push(it);
  // Dec 5 21:00: the 8 freshest matches were one cluster (quantum x3) and
  // crowded out other stories. Cap each topic at 2.
  const perTopic = {};
  const capped = fresh.filter((it) => { const t = newsTopic(it.title) || 'misc'; perTopic[t] = (perTopic[t] || 0) + 1; return perTopic[t] <= 2; });
  // Reserve up to two shown slots for the persistent watchlist, which a
  // fresh cluster otherwise crowds out even when it is inside 36h.
  const watchTopics = new Set(['tether', 'usdt', 'strategy', 'saylor', 'buffett', 'berkshire', 'uniswap', 'uni']);
  const watch = [];
  for (const it of capped) {
    const topics = newsTopics(it.title).filter((t) => watchTopics.has(t));
    if (topics.length && !watch.some((w) => newsTopics(w.title).some((t) => topics.includes(t)))) watch.push(it);
    if (watch.length === 2) break;
  }
  const shown = [...watch];
  for (const it of capped) { if (shown.length >= 8) break; if (!shown.includes(it)) shown.push(it); }
  shown.sort((a, b) => b.ts - a.ts);
  const result = [...shown, ...capped.filter((it) => !shown.includes(it))].slice(0, 12);
  if (env && result.length) await kvPutJSON(env, 'news:lastGood', result, 36 * 3600);
  return result;
}

async function getBtcSpark(env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  const data = await api(`${COINGECKO_BASE}/coins/bitcoin/market_chart?vs_currency=usd&days=7`, { headers: { 'x-cg-demo-api-key': key } }, 1);
  const prices = (data?.prices || []).map((p) => p[1]);
  if (prices.length < 8) return null;
  const step = Math.max(1, Math.floor(prices.length / 200));
  return prices.filter((_, i) => i % step === 0);
}

// ── Regime Engine v2 (plan §2): purely computational, no AI ────────────

function computeRegime(s, prev = null) {
  const btc = (s.prices || []).find((c) => c.id === 'bitcoin') || {};
  const btc24 = btc.price_change_percentage_24h ?? null;
  const btc7d = btc.price_change_percentage_7d_in_currency ?? null;
  const fng = s.fearGreed?.now ?? null;
  const fngDelta = (s.fearGreed?.now != null && s.fearGreed?.yday != null) ? s.fearGreed.now - s.fearGreed.yday : 0;
  const funding = s.derivatives?.fundingBtc ?? null;        // % per 8h
  const oiDelta = s.derivatives?.oiDeltaPct ?? null;        // vs prev state
  const dvol = s.derivatives?.dvol ?? null;
  const stableDelta = s.defi?.stableDelta7dPct ?? null;

  const parts = []; // {txt, w} — w = signed contribution
  const add = (txt, w) => { if (w) parts.push({ txt, w }); };
  if (btc7d != null) add(`BTC 7d ${btc7d >= 0 ? '+' : ''}${btc7d.toFixed(1)}%`, clamp(btc7d, -15, 15) * 1.2);
  if (btc24 != null) add(`BTC 24h ${btc24 >= 0 ? '+' : ''}${btc24.toFixed(1)}%`, clamp(btc24, -10, 10) * 1.0);
  if (fng != null) add(`Fear & Greed ${fng}${fngDelta ? ` (${fngDelta >= 0 ? '+' : ''}${fngDelta})` : ''}`, (fng - 50) * 0.35 + clamp(fngDelta, -15, 15) * 0.8);
  if (stableDelta != null) add(`Stablecoin supply 7d ${stableDelta >= 0 ? '+' : ''}${stableDelta.toFixed(2)}%`, clamp(stableDelta, -3, 3) * 3);
  if (funding != null && funding > 0.05) add(`Funding hot at ${funding.toFixed(3)}%`, -8);
  if (funding != null && funding < -0.03) add(`Funding negative at ${funding.toFixed(3)}% (shorts crowded)`, 6);
  if (dvol != null && dvol > 60) add(`${s.derivatives?.dvolKind === 'RV7d' ? 'Realized vol 7d' : 'DVOL'} elevated at ${dvol.toFixed(0)}`, -5);

  const score = Math.round(clamp(50 + parts.reduce((a, p) => a + p.w, 0), 0, 100));
  let label = score >= 62 ? 'RISK_ON' : score <= 38 ? 'RISK_OFF' : 'RANGE';
  if (fng != null && fng <= 15 && btc7d != null && btc7d < -8) label = 'CAPITULATION';
  else if (fng != null && fng >= 82 && btc7d != null && btc7d > 8) label = 'EUPHORIA';
  else if (funding != null && Math.abs(funding) > 0.05 && oiDelta != null && oiDelta > 5) label = 'SQUEEZE_RISK';

  const reasons = parts.sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).slice(0, 3).map((p) => p.txt);
  return { label, score, reasons };
}

// ── Build ────────────────────────────────────────────────────────────────

async function buildMarketState(env, prev = null) {
  const [{ source, data }, globalData] = await Promise.all([getCoins(env), getGlobal(env)]);
  // v6.1.27: F&G rides in the /global response already fetched above —
  // getFearGreed reads the field from it with zero extra fetches.
  const fear = await getFearGreed(env, globalData);
  const [futBtc, futEth, futSol, deribit, onchain, defi, macro, news, btcSpark] = await Promise.all([
    safe('futures BTC', () => getBinanceFutures('BTCUSDT', env)),
    safe('futures ETH', () => getBinanceFutures('ETHUSDT', env)),
    safe('futures SOL', () => getBinanceFutures('SOLUSDT', env)),
    safe('deribit', getDeribit),
    safe('mempool', getMempool),
    safe('defillama', () => getDefi(env)),
    safe('macro', () => getMacro(env)),
    safe('news', () => getNews(env)),
    safe('btc spark', () => getBtcSpark(env)),
  ]);

  const g = globalData?.data || {};
  // Deribit is dead from the Worker (dvol null on every sampled Dec tick);
  // OI comes from the CoinGecko /derivatives row fetched in this same
  // build, and DVOL falls back to 7d realized vol from the sparkline.
  const oiUsd = futBtc?.openInterest ?? null;
  const rv = deribit?.dvol == null ? realizedVol(btcSpark) : null;
  const prevOi = prev?.derivatives?.oiUsd ?? null;
  const builtAt = Date.now();
  const prevAgeMs = Number.isFinite(prev?.ts) ? builtAt - prev.ts : null;
  const recentPrev = prevAgeMs != null && prevAgeMs > 0 && prevAgeMs <= 2 * 3600000;
  const s = {
    ts: builtAt,
    source,
    prices: data,
    global: {
      marketCap: g.total_market_cap?.usd ?? null,
      volume24h: g.total_volume?.usd ?? null,
      btcDominance: g.market_cap_percentage?.btc ?? null,
    },
    fearGreed: {
      now: fear?.data?.[0] ? parseInt(fear.data[0].value) : null,
      yday: fear?.data?.[1] ? parseInt(fear.data[1].value) : null,
      label: fear?.data?.[0]?.value_classification || null,
    },
    derivatives: {
      fundingBtc: futBtc?.fundingRate ?? null,
      fundingEth: futEth?.fundingRate ?? null,
      fundingSol: futSol?.fundingRate ?? null,
      oiUsd,
      oiDeltaPct: recentPrev && oiUsd && prevOi ? ((oiUsd - prevOi) / prevOi) * 100 : null,
      oiDeltaHours: recentPrev && oiUsd && prevOi ? prevAgeMs / 3600000 : null,
      dvol: deribit?.dvol ?? rv,
      dvolKind: deribit?.dvol != null ? 'DVOL' : (rv != null ? 'RV7d' : null),
    },
    onchain,
    defi,
    macro,
    news: news || [],
    btcSpark,
  };
  s.regime = computeRegime(s, prev);
  return s;
}

// Key BTC levels derived from the hourly 7d sparkline (real data only).
function sparkLevels(points) {
  if (!Array.isArray(points) || points.length < 8) return null;
  const last24 = points.slice(-24);
  const mm = (a) => ({ high: Math.max(...a), low: Math.min(...a) });
  return { h24: mm(last24).high, l24: mm(last24).low, h7: mm(points).high, l7: mm(points).low };
}

export { buildMarketState, computeRegime, sparkLevels, realizedVol, getMacro as getMacroEvents, getNews, newsTopic, newsTopics };
