// TradeAgent IV — market data: price failover, movers, futures, global, trending, F&G.
import { COINS, COIN_IDS, BINANCE_MAP, SYMBOL_TO_ID, CMC_SYMBOLS, COINGECKO_BASE, CMC_BASE, FNG_URL, EMOTION_STATES } from './config.js';
import { fetchWithTimeout, fmt } from './utils.js';
import { kvGetJSON, kvPutJSON } from './store.js';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 5. EMOTION ENGINE
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function calculateEmotionState(data) {
  const btc = data.btcChange || 0;
  const eth = data.ethChange || 0;
  const fng = data.fearGreed ?? null;
  const dom = data.btcDominanceChange || 0;
  
  let score = btc * 2.5 + eth * 1.5 + (fng == null ? 0 : (fng - 50) * 1.2) + dom * 2;
  
  let state, intensity;
  if (score <= -60) { state = 'PANIC'; intensity = Math.min(100, Math.abs(score)); }
  else if (score <= -20) { state = 'FEAR'; intensity = Math.min(100, Math.abs(score) * 1.5); }
  else if (score <= 15) { state = 'NEUTRAL'; intensity = 30 + Math.abs(score); }
  else if (score <= 45) { state = 'MOMENTUM'; intensity = Math.min(100, 50 + score); }
  else if (score <= 70) { state = 'BREAKOUT'; intensity = Math.min(100, 60 + score); }
  else { state = 'FOMO'; intensity = Math.min(100, 80 + score * 0.5); }
  
  intensity = Math.round(Math.max(0, Math.min(100, intensity)));
  return { state, intensity, ...EMOTION_STATES[state] };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 6. API HELPERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function api(url, opts = {}, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetchWithTimeout(url, {
        ...opts,
        headers: { Accept: 'application/json', 'User-Agent': 'TradeAgentIV/4.2', ...opts.headers },
      }, 15000);
      if (!r.ok) {
        const txt = await r.text().catch(() => '');
        const e = new Error(`HTTP ${r.status} ${txt.slice(0, 100)}`);
        e.status = r.status;
        throw e;
      }
      return await r.json();
    } catch (e) {
      // A 4xx (including 429) will not heal inside this tick. Retrying it
      // only burns the free plan's 50-subrequest budget; the next scheduled
      // tick is the honest retry. Network failures and 5xx may be transient.
      if (i === retries - 1 || (e.status >= 400 && e.status < 500)) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 7. PRICE API — FAILOVER: CG → CMC → Binance
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function normalizeCG(coins) {
  return coins.map(c => ({
    id: c.id, current_price: c.current_price,
    price_change_percentage_24h: c.price_change_percentage_24h,
    price_change_percentage_7d_in_currency: c.price_change_percentage_7d_in_currency,
    price_change_percentage_30d_in_currency: c.price_change_percentage_30d_in_currency,
    total_volume: c.total_volume, market_cap: c.market_cap,
  }));
}

function normalizeCMC(data) {
  const result = [];
  for (const coin of Object.values(data.data || {})) {
    const id = SYMBOL_TO_ID[coin.symbol];
    if (!id) continue;
    const q = coin.quote?.USD || {};
    result.push({
      id, current_price: q.price ?? null,
      price_change_percentage_24h: q.percent_change_24h ?? null,
      price_change_percentage_7d_in_currency: q.percent_change_7d ?? null,
      price_change_percentage_30d_in_currency: q.percent_change_30d ?? null,
      total_volume: q.volume_24h ?? null,
      market_cap: q.market_cap ?? null,
    });
  }
  return result;
}

function normalizeBinance(data) {
  return data.map(b => {
    const id = Object.keys(BINANCE_MAP).find(k => BINANCE_MAP[k] === b.symbol);
    const price = parseFloat(b.lastPrice);
    return {
      id, current_price: price,
      price_change_percentage_24h: parseFloat(b.priceChangePercent),
      price_change_percentage_7d_in_currency: null,
      price_change_percentage_30d_in_currency: null,
      total_volume: parseFloat(b.volume) * price,
      market_cap: null,
    };
  });
}

async function getCoinsCG(env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  const url = `${COINGECKO_BASE}/coins/markets?vs_currency=usd&ids=${COIN_IDS}&order=market_cap_desc&sparkline=false&price_change_percentage=24h,7d,30d`;
  return normalizeCG(await api(url, { headers: { 'x-cg-demo-api-key': key } }));
}

async function getCoinsCMC(env) {
  const key = env.CMC_API_KEY;
  if (!key) return null;
  const url = `${CMC_BASE}/cryptocurrency/quotes/latest?symbol=${CMC_SYMBOLS}`;
  return normalizeCMC(await api(url, { headers: { 'X-CMC_PRO_API_KEY': key } }));
}

async function getCoinsBinance() {
  const symbols = Object.values(BINANCE_MAP).map(s => `"${s}"`).join(',');
  return normalizeBinance(await api(`https://api.binance.com/api/v3/ticker/24hr?symbols=[${symbols}]`));
}

// Guard: a renamed upstream ID must log loudly, never silently drop a coin.
function missingCoinIds(data) {
  const got = new Set((data || []).map(c => c.id));
  return Object.keys(COINS).filter(id => !got.has(id));
}

function checkedCoins(source, data) {
  const valid = (data || []).filter((c) => COINS[c.id] && Number(c.current_price) > 0);
  const missing = missingCoinIds(valid);
  if (missing.length) console.error(`[API] ${source} missing coins: ${missing.join(', ')}`);
  if (!valid.some((c) => c.id === 'bitcoin') || valid.length < 24) {
    console.error(`[API] ${source} unusable: ${valid.length} valid coins${valid.some((c) => c.id === 'bitcoin') ? '' : ', no BTC'}`);
    return null;
  }
  return { source, data: valid };
}

async function getCoins(env) {
  try { const cg = await getCoinsCG(env); const checked = cg?.length && checkedCoins('CoinGecko', cg); if (checked) return checked; } catch (e) { console.error('[API] CG fail:', e.message); }
  try { const cmc = await getCoinsCMC(env); const checked = cmc?.length && checkedCoins('CoinMarketCap', cmc); if (checked) return checked; } catch (e) { console.error('[API] CMC fail:', e.message); }
  try { const bin = await getCoinsBinance(); const checked = bin?.length && checkedCoins('Binance', bin); if (checked) return checked; } catch (e) { console.error('[API] Binance fail:', e.message); }
  throw new Error('All price APIs failed');
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 8. ENHANCED DATA APIs — MOVERS FIX (Binance Primary)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const MOVER_EXCLUDE = new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDE', 'PYUSD', 'USD1', 'USDP', 'RLUSD', 'USDY', 'EUR', 'GBP', 'WBTC', 'WETH', 'STETH', 'WSTETH', 'WEETH', 'CBBTC', 'USDS', 'XAUT', 'PAXG']);

async function getTopGainersLosersBinance() {
  try {
    console.log('[API] Fetching movers from Binance...');
    const data = await api('https://api.binance.com/api/v3/ticker/24hr');
    if (!Array.isArray(data)) {
      console.error('[API] Binance movers: response not array');
      return null;
    }
    
    const mapped = data
      .filter(t => t.symbol.endsWith('USDT')
        && !/(UP|DOWN|BULL|BEAR)USDT$/.test(t.symbol)
        && parseFloat(t.quoteVolume) > 5000000)
      .map(t => ({
        symbol: t.symbol.replace(/USDT$/, ''),
        current_price: parseFloat(t.lastPrice),
        price_change_percentage_24h: parseFloat(t.priceChangePercent),
      }))
      .filter(t => !MOVER_EXCLUDE.has(t.symbol) && Number.isFinite(t.current_price) && t.current_price > 0 && Number.isFinite(t.price_change_percentage_24h))
      .sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h);

    if (mapped.length < 10) {
      console.error(`[API] Binance movers: only ${mapped.length} usable coins`);
      return null;
    }

    console.log(`[API] Binance movers: ${mapped.length} market pairs mapped`);
    return {
      source: 'Binance',
      gainers: mapped.slice(0, 5),
      losers: mapped.slice(-5).reverse(),
    };
  } catch (e) { 
    console.error('[API] Binance Movers fail:', e.message); 
    return null; 
  }
}

// Market-wide movers from CoinGecko: scan the top 250 by market cap
// (NOT just the tracked 32), drop stables/wrapped, normalize the shape.
async function getTopGainersLosersCG(env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  try {
    const data = await api(`${COINGECKO_BASE}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1&sparkline=false`, { headers: { 'x-cg-demo-api-key': key } });
    const pool = (data || []).filter((c) => !MOVER_EXCLUDE.has((c.symbol || '').toUpperCase()) && Number.isFinite(c.current_price) && c.current_price > 0 && Number.isFinite(c.price_change_percentage_24h));
    if (pool.length < 20) return null;
    const sorted = [...pool].sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h);
    const norm = (c) => ({ symbol: (c.symbol || '').toUpperCase(), current_price: c.current_price, price_change_percentage_24h: c.price_change_percentage_24h });
    return { source: 'CoinGecko', gainers: sorted.slice(0, 5).map(norm), losers: sorted.slice(-5).reverse().map(norm) };
  } catch (e) { console.error('[API] CG movers fail:', e.message); return null; }
}

async function getTopGainersLosers(env) {
  const bin = await getTopGainersLosersBinance();
  if (bin) return bin;
  
  if (env.COINGECKO_API_KEY) {
    const cg = await getTopGainersLosersCG(env);
    if (cg) return cg;
  }
  
  console.error('[API] All movers sources failed');
  return null;
}

async function getMarketChart(coinId, days, env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  try {
    const data = await api(`${COINGECKO_BASE}/coins/${coinId}/market_chart?vs_currency=usd&days=${days}`, { headers: { 'x-cg-demo-api-key': key } }, 1); // optional chart: never spend 18 subrequests on six dead charts
    const prices = data.prices;
    if (!prices || prices.length < 2) return null;
    const first = prices[0][1], last = prices[prices.length - 1][1];
    return ((last - first) / first) * 100;
  } catch (e) { console.error(`[API] Chart ${coinId} fail:`, e.message); return null; }
}

async function getBinanceFutures(symbol, env = null) {
  // v6.1.25: fapi.binance.com is no longer called at all. It returns 451
  // (geo-block) from the Worker on every tick, and each symbol burned 9
  // subrequests (3 endpoints x 3 retries) before the CoinGecko fallback
  // ran — 27 per state build, 54 per futures post. On 2026-12-04 21:00
  // the state build had already spent ~48 of the free plan's 50-subrequest
  // budget before the flagship AI step, so all 6 providers failed with
  // "Too many subrequests" and the slot posted bundle-only. Funding and OI
  // now come straight from the cached CoinGecko /derivatives row (one
  // fetch per tick, shared by every symbol). L/S has no CoinGecko
  // equivalent and stays null — it was null on every tick anyway, because
  // fapi never answered.
  try {
    const row = await getCgDerivativeRow(env, symbol);
    return {
      fundingRate: row?.funding_rate != null ? parseFloat(row.funding_rate) * 100 : null,
      openInterest: row?.open_interest != null ? parseFloat(row.open_interest) : null,
      longShortRatio: null,
    };
  } catch (e) { console.error('[API] Futures fail:', e.message); return { fundingRate: null, openInterest: null, longShortRatio: null }; }
}

// One cached /derivatives fetch serves every symbol on the tick: the list
// is ordered by volume, so BTC/ETH/SOL/XRP/DOGE Binance perps are on page 1.
let cgDerivCache = { ts: 0, rows: null, promise: null };
// Test-only: drop the cached /derivatives rows so the next call fetches
// fresh. The cache is module-level and shared across tests in one process —
// without this, a test that mocks an EMPTY derivatives list (v6.1.14
// futures) would see rows cached by an earlier test and pass wrongly.
function __resetCgDerivCache() { cgDerivCache = { ts: 0, rows: null, promise: null }; }
async function getCgDerivativeRow(env, symbol) {
  try {
    if (!cgDerivCache.rows || Date.now() - cgDerivCache.ts > 300000) {
      // Promise cache too: BTC/ETH/SOL start concurrently, so a rows-only
      // cache still let all three fetch the same list.
      cgDerivCache.promise ||= (async () => {
        const key = env?.COINGECKO_API_KEY;
        const rows = await api(`${COINGECKO_BASE}/derivatives?per_page=100&page=1`, key ? { headers: { 'x-cg-demo-api-key': key } } : {}, 1);
        // Negative-cache a malformed response too: sequential symbols and
        // the futures job must not refetch the same dead list all tick.
        cgDerivCache = { ts: Date.now(), rows: Array.isArray(rows) ? rows : [], promise: null };
        return cgDerivCache.rows;
      })().catch((e) => { cgDerivCache = { ts: Date.now(), rows: [], promise: null }; throw e; });
      if (!(await cgDerivCache.promise)) return null;
    }
    return cgDerivCache.rows.find((r) => r.market === 'Binance (Futures)' && r.symbol === symbol && r.contract_type === 'perpetual') || null;
  } catch (e) { console.error('[API] CG derivatives fallback fail:', e.message); return null; }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 9. GLOBAL & TRENDING — FAILOVER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function getGlobalCG(env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  return api(`${COINGECKO_BASE}/global`, { headers: { 'x-cg-demo-api-key': key } });
}

async function getGlobalCMC(env) {
  const key = env.CMC_API_KEY;
  if (!key) return null;
  const data = await api(`${CMC_BASE}/global-metrics/quotes/latest`, { headers: { 'X-CMC_PRO_API_KEY': key } });
  const q = data.data?.quote?.USD || {};
  return {
    data: {
      total_market_cap: { usd: q.total_market_cap ?? null },
      total_volume: { usd: q.total_volume_24h ?? null },
      market_cap_percentage: { btc: data.data?.btc_dominance ?? null }
    }
  };
}

async function getGlobal(env) {
  try { const cg = await getGlobalCG(env); if (cg) return cg; } catch (e) {}
  try { const cmc = await getGlobalCMC(env); if (cmc) return cmc; } catch (e) {}
  return null;
}

async function getTrendingCG(env) {
  const key = env.COINGECKO_API_KEY;
  if (!key) return null;
  return api(`${COINGECKO_BASE}/search/trending`, { headers: { 'x-cg-demo-api-key': key } }, 1);
}

async function getTrendingCMC(env) {
  const key = env.CMC_API_KEY;
  if (!key) return null;
  const data = await api(`${CMC_BASE}/cryptocurrency/trending/latest?limit=10`, { headers: { 'X-CMC_PRO_API_KEY': key } }, 1);
  return { coins: (data.data || []).map(c => ({ item: { symbol: c.symbol, name: c.name, market_cap_rank: c.cmc_rank || '?' } })) };
}

async function getTrending(env) {
  try { const cg = await getTrendingCG(env); if (cg) return cg; } catch (e) {}
  try { const cmc = await getTrendingCMC(env); if (cmc) return cmc; } catch (e) {}
  return null;
}

// v6.1.27: Fear & Greed comes from CoinGecko /global (owner-approved free
// switch, Dec 5) — the same endpoint already fetched for dominance/market
// cap, so the field rides along for free when the caller passes its
// globalData in. The free endpoint returns only today's value; yesterday's
// comes from a KV cache (two slots, rolled when the stored day differs).
// Alternative.me stays as fallback only, in the same normalized shape, so
// every caller is untouched. CoinGecko's methodology differs from
// Alternative.me's, so the printed number WILL differ from before —
// expected, not a bug.
const FNG_TODAY_KEY = 'fng:today';
const FNG_YDAY_KEY = 'fng:yday';

function fngClassification(sentiment) {
  const map = { extreme_fear: 'Extreme Fear', fear: 'Fear', neutral: 'Neutral', greed: 'Greed', extreme_greed: 'Extreme Greed' };
  return map[String(sentiment || '').toLowerCase()] || 'Neutral';
}

async function fngYesterday(env, todayValue) {
  // CoinGecko revises the index intraday at irregular times (Dec 13:
  // 15 at UTC rollover, 12 by 03:31Z). The displayed value follows the
  // revision, so the same-day cache must too — otherwise tomorrow rolls
  // the stale first-of-day value into "yesterday". A cached value is
  // yesterday only when its date really is yesterday.
  if (!env?.ALERTS_KV) return null;
  const today = fmt.date();
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const stored = await kvGetJSON(env, FNG_TODAY_KEY);
  if (stored?.date === today) {
    if (stored.value !== todayValue) await kvPutJSON(env, FNG_TODAY_KEY, { value: todayValue, date: today }, 2 * 86400);
    const yday = await kvGetJSON(env, FNG_YDAY_KEY);
    return yday?.date === yesterday ? yday.value ?? null : null;
  }
  const ydayValue = stored?.date === yesterday ? stored.value ?? null : null;
  if (ydayValue != null) await kvPutJSON(env, FNG_YDAY_KEY, { value: ydayValue, date: yesterday }, 2 * 86400);
  await kvPutJSON(env, FNG_TODAY_KEY, { value: todayValue, date: today }, 2 * 86400);
  return ydayValue;
}

async function getFearGreed(env = null, globalData = undefined) {
  // Primary: CoinGecko /global — from the already-fetched global response
  // when the caller has it (zero extra fetches), else one direct fetch.
  let fng = globalData?.data?.fear_and_greed_index || null;
  let updatedAt = globalData?.data?.updated_at || null;
  if (!fng && env && globalData === undefined) { // null means the caller already tried /global this tick
    try {
      const g = await getGlobalCG(env);
      fng = g?.data?.fear_and_greed_index || null;
      updatedAt = g?.data?.updated_at || null;
    } catch (e) { console.error('[API] F&G global fail:', e.message); }
  }
  const value = fng?.value != null ? parseInt(fng.value) : NaN;
  if (!Number.isNaN(value)) {
    const yday = await fngYesterday(env, value);
    const rows = [{ value: String(value), value_classification: fngClassification(fng.sentiment), timestamp: typeof updatedAt === 'number' ? updatedAt : Math.floor(Date.now() / 1000) }];
    if (yday != null) rows.push({ value: String(yday), value_classification: '', timestamp: null });
    return { data: rows };
  }
  // Fallback only: Alternative.me (today + yesterday in one call).
  try {
    const alt = await api(FNG_URL, {}, 1);
    if (alt?.data?.[0]) return alt;
  } catch (e) { console.error('[API] F&G fallback fail:', e.message); }
  return null;
}

export { calculateEmotionState, api, getCoinsCG, getCoinsCMC, getCoinsBinance, missingCoinIds, getCoins, getTopGainersLosersBinance, getTopGainersLosersCG, getTopGainersLosers, getMarketChart, getBinanceFutures, getGlobal, getTrending, getFearGreed, __resetCgDerivCache };
