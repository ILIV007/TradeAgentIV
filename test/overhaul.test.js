import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COINS, BINANCE_MAP } from '../src/config.js';
import { fmt } from '../src/utils.js';
import { missingCoinIds, getTopGainersLosers, calculateEmotionState } from '../src/data.js';
import { buildAlert, buildAIAnalysis, buildPrice, buildMovers, buildTrending, buildFng } from '../src/posts.js';
import { buildAIPrompt, isValidAIResponse } from '../src/ai.js';
import { DEDUP_SKIPPED } from '../src/store.js';
import { makeRunContext } from '../src/reports.js';

test('coin list uses current CoinGecko IDs (renamed coins not dropped)', () => {
  assert.equal(Object.keys(COINS).length, 32);
  for (const id of ['polygon-ecosystem-token', 'injective-protocol', 'dogwifcoin']) {
    assert.ok(COINS[id], `missing ${id}`);
    assert.ok(BINANCE_MAP[id], `no Binance pair for ${id}`);
  }
  for (const dead of ['polygon', 'injective', 'dogwifhat']) assert.ok(!COINS[dead], `dead id ${dead}`);
});

test('missingCoinIds reports exactly the absent coins', () => {
  const full = Object.keys(COINS).map(id => ({ id }));
  assert.deepEqual(missingCoinIds(full), []);
  const partial = full.filter(c => c.id !== 'injective-protocol');
  assert.deepEqual(missingCoinIds(partial), ['injective-protocol']);
  assert.equal(missingCoinIds(null).length, 32);
});

test('buildAlert: valid HTML, percentage move shown', () => {
  const msg = buildAlert('bitcoin', 80000, 'above', 5.24);
  assert.ok(!msg.includes('<<blockquote>'));
  assert.ok(msg.includes('<blockquote>'));
  assert.ok(msg.includes('BIG MOVE UP'));
  assert.ok(msg.includes('+5.24%'));
});

const todayFixture = {
  date: '2026-11-02', mode: 'normal',
  btcPrice: 78058, btcChange: 0.23, ethPrice: 2283, ethChange: 0.61, solPrice: 94.25, solChange: -1.33,
  totalMarketCap: 2.61e12, totalVolume: 48.09e9, btcDominance: 59.96618263803912, fearGreed: 37,
  futures: { BTCUSDT: { fundingRate: null, openInterest: null, longShortRatio: null } },
};

test('AI post rounds BTC dominance and omits empty Futures Pulse', async () => {
  const ai = { text: '<b>Market Overview</b> — Calm.<b>Bullish Factors</b> — Some.\n---PERSIAN---\n<b>خلاصه بازار</b>\n• یک• دو', source: 'Gemini' };
  const msg = await buildAIAnalysis(ai, todayFixture, null);
  assert.ok(msg.includes('60.0%'));
  assert.ok(!msg.includes('59.966'));
  assert.ok(!msg.includes('Futures Pulse'));
});

test('AI post un-glues sections, Persian bullets and keeps first Persian char', async () => {
  const ai = { text: '<b>Market Overview</b> — Calm.<b>Bullish Factors</b> — Some.\n---PERSIAN---\n<b>خلاصه بازار</b>\n• اول• دوم• سوم ⚠️ This analysis is for informational purposes only and is not financial advice.', source: 'Gemini' };
  const msg = await buildAIAnalysis(ai, todayFixture, null);
  assert.ok(msg.includes('Calm.\n\n<b>Bullish Factors</b>'));
  assert.ok(msg.includes('<b>خلاصه بازار</b>'));
  assert.ok(msg.includes('• اول\n• دوم\n• سوم'));
});

test('snapshot v2: context line, best/weakest, tier-2 7d', async () => {
  const coins = [
    { id: 'bitcoin', current_price: 78000, price_change_percentage_24h: 1.5, price_change_percentage_7d_in_currency: -2 },
    { id: 'chainlink', current_price: 11, price_change_percentage_24h: -4, price_change_percentage_7d_in_currency: -9.5 },
  ];
  const msg = await buildPrice(coins, 'CoinGecko', { btcDominance: '60.0', fearGreed: 37 });
  assert.ok(msg.includes('₿ Dominance: 60.0%'));
  assert.ok(msg.includes('🧠 Fear & Greed: 37/100'));
  assert.ok(msg.includes('Tehran'));
  assert.ok(msg.includes('Best:</b> BTC'));
  assert.ok(msg.includes('Weakest:</b> LINK'));
  assert.ok(msg.includes('7d:-9.5%'), 'tier-2 shows 7d change');
});

test('movers: tracked coins starred, untracked not', async () => {
  const msg = await buildMovers({
    gainers: [{ symbol: 'BTC', current_price: 78000, price_change_percentage_24h: 5 }, { symbol: 'XYZ', current_price: 1, price_change_percentage_24h: 50 }],
    losers: [{ symbol: 'DOGE', current_price: 0.07, price_change_percentage_24h: -8 }],
  });
  assert.ok(msg.includes('⭐BTC'));
  assert.ok(!msg.includes('⭐XYZ'));
  assert.ok(msg.includes('⭐DOGE'));
});

test('movers source is market-wide (Binance, volume-filtered, no leveraged/stable)', async () => {
  const payload = [
    { symbol: 'BTCUSDT', lastPrice: '78000', priceChangePercent: '5', quoteVolume: '900000000' },
    { symbol: 'XYZUSDT', lastPrice: '2', priceChangePercent: '50', quoteVolume: '20000000' },
    { symbol: 'USDCUSDT', lastPrice: '1', priceChangePercent: '0.1', quoteVolume: '500000000' },
    { symbol: 'BTCUPUSDT', lastPrice: '10', priceChangePercent: '99', quoteVolume: '50000000' },
    { symbol: 'TINYUSDT', lastPrice: '1', priceChangePercent: '500', quoteVolume: '100' },
    { symbol: 'ETHUSDT', lastPrice: '2300', priceChangePercent: '-7', quoteVolume: '400000000' },
    ...Array.from({ length: 7 }, (_, i) => ({ symbol: `C${i}USDT`, lastPrice: '1', priceChangePercent: String(3 - i), quoteVolume: '20000000' })),
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => payload });
  try {
    const gl = await getTopGainersLosers({});
    assert.equal(gl.gainers[0].symbol, 'XYZ', 'market-wide top gainer, not just tracked coins');
    assert.ok(!gl.gainers.some(g => ['USDC', 'BTCUP', 'TINY'].includes(g.symbol)));
    assert.equal(gl.losers[0].symbol, 'ETH');
  } finally { globalThis.fetch = realFetch; }
});

test('trending shows live price when a map is provided', async () => {
  const trending = { coins: [{ item: { symbol: 'BTC', name: 'Bitcoin', market_cap_rank: 1 } }] };
  const msg = await buildTrending(trending, { BTC: { price: 78000, change: 1.5 } });
  assert.ok(msg.includes('$78,000'));
});

test('F&G shows yesterday delta', async () => {
  const fear = { data: [{ value: '37', value_classification: 'Fear' }, { value: '30', value_classification: 'Fear' }] };
  const msg = await buildFng(fear);
  assert.ok(msg.includes('Yesterday: 30/100 (▲ 7)'));
});

test('AI prompt: fresh structure with separator contract and data', () => {
  const today = {
    date: '2026-11-02', coins: [{ id: 'bitcoin', current_price: 78000, price_change_percentage_24h: 1, price_change_percentage_7d_in_currency: -2, price_change_percentage_30d_in_currency: -5, total_volume: 1e9 }],
    totalMarketCap: 2.6e12, totalVolume: 5e10, btcDominance: 60, fearGreed: 37, fearClassification: 'Fear',
    trending: [], futures: {}, gainersLosers: null,
  };
  const p = buildAIPrompt(today, {}, 'normal', 'neutral', { state: 'NEUTRAL', intensity: 44, tone: 'Neutral, factual.' });
  assert.ok(p.includes('Five hard rules'));
  assert.ok(p.includes('---PERSIAN---'));
  assert.ok(p.includes('BTC: $78,000'));
  assert.ok(p.includes('BTC Dominance: 60.0%'));
});

test('AI validation accepts a well-formed bilingual answer, rejects junk', () => {
  const good = '<b>Market Overview</b> ' + 'x'.repeat(120) + '\n<b>Bullish Factors</b> y\n<b>Risk Factors</b> z\n<b>Conclusion</b> done\n---PERSIAN---\n<b>خلاصه بازار</b>\n• نتیجه روشن است';
  assert.equal(isValidAIResponse(good), true);
  assert.equal(isValidAIResponse('too short'), false);
  assert.equal(isValidAIResponse(null), false);
});

test('emotion engine states', () => {
  assert.equal(calculateEmotionState({ btcChange: -30, ethChange: -20, fearGreed: 5 }).state, 'PANIC');
  assert.equal(calculateEmotionState({ btcChange: 0, ethChange: 0, fearGreed: 50 }).state, 'NEUTRAL');
  assert.equal(calculateEmotionState({ btcChange: 20, ethChange: 15, fearGreed: 90 }).state, 'FOMO');
});

test('fmt sanity + dedup sentinel', () => {
  assert.equal(fmt.price(1234.5), '1,235');
  assert.equal(fmt.cap(2.61e12), '$2.61T');
  assert.match(fmt.tehran(), /\d{2}:\d{2}/);
  assert.equal(DEDUP_SKIPPED, 'dedup-skipped');
});

test('rich snapshot v8: content chart, tier1 open, long tiers collapsible, quote footer', async () => {
  const { buildRichSnapshot, chartUrl } = await import('../src/rich.js');
  const fixture = Object.keys((await import('../src/config.js')).COINS).map((id, i) => ({ id, current_price: 100 + i, price_change_percentage_24h: i - 10, price_change_percentage_7d_in_currency: i - 5 }));
  fixture[0] = { ...fixture[0], id: 'bitcoin', current_price: 111, price_change_percentage_24h: 1.2 };
  const spark = Array.from({ length: 168 }, (_, i) => 100 + Math.sin(i / 9) * 5 + i / 20);
  const html = buildRichSnapshot(fixture, 'CoinGecko', { btcDominance: '60.0', fearGreed: 37, best: 'BTC +1.0%', weakest: 'SOL -1.4%', btcSpark: spark });
  assert.ok(chartUrl([1, 2]) === null && chartUrl(spark).startsWith('https://quickchart.io/'));
  assert.ok(html.includes('<figure><img src="https://quickchart.io/chart') && html.includes('<h3>📊 BTC $111.00 — risk-on</h3>'));
  assert.ok(html.includes('striped compact'));
  assert.ok((html.match(/<details>/g) || []).length === 2 && html.indexOf('<table') < html.indexOf('<details>'));
  assert.ok(html.includes('<blockquote>📡 TradeAgent IV · AI Crypto Intelligence · @TradeAgentIV</blockquote>'));
  assert.ok(html.includes('🟢') && html.includes('🔴'));
  assert.ok(!html.includes('tg-button') && !html.includes('Tehran'));
  assert.ok(html.length < 32768);
});

test('regime engine: risk-on, capitulation and squeeze are computational', async () => {
  const { computeRegime } = await import('../src/state.js');
  const base = { prices: [{ id: 'bitcoin', price_change_percentage_24h: 3, price_change_percentage_7d_in_currency: 9 }], fearGreed: { now: 72, yday: 63 }, derivatives: { fundingBtc: 0.01, oiDeltaPct: 2, dvol: 45 }, defi: { stableDelta7dPct: 0.8 } };
  const on = computeRegime(base);
  assert.equal(on.label, 'RISK_ON');
  assert.ok(on.score >= 62 && on.reasons.length === 3 && on.reasons.some(r => r.includes('BTC 7d')));

  const cap = computeRegime({ ...base, prices: [{ id: 'bitcoin', price_change_percentage_24h: -6, price_change_percentage_7d_in_currency: -14 }], fearGreed: { now: 11, yday: 20 } });
  assert.equal(cap.label, 'CAPITULATION');

  const sq = computeRegime({ prices: [{ id: 'bitcoin', price_change_percentage_24h: 0.5, price_change_percentage_7d_in_currency: 1 }], fearGreed: { now: 50, yday: 50 }, derivatives: { fundingBtc: 0.09, oiDeltaPct: 8, dvol: 40 }, defi: null });
  assert.equal(sq.label, 'SQUEEZE_RISK');
});

// v6.1.25: the single canonical CoinGecko /derivatives fixture — every mock
// that serves it returns these rows, so the per-tick derivatives cache
// (module-level, shared across tests in this process) can never serve a
// stale different value to a later test.
const cgDerivRows = [
  { market: 'Binance (Futures)', symbol: 'BTCUSDT', contract_type: 'perpetual', funding_rate: 0.00795, open_interest: 6304106634.15 },
  { market: 'Binance (Futures)', symbol: 'ETHUSDT', contract_type: 'perpetual', funding_rate: 0.0047, open_interest: 4275519243.26 },
  { market: 'Binance (Futures)', symbol: 'SOLUSDT', contract_type: 'perpetual', funding_rate: 0.0006, open_interest: 891234567.89 },
  { market: 'Bybit', symbol: 'BTCUSDT', contract_type: 'perpetual', funding_rate: 0.01, open_interest: 1 },
];

test('market state assembles all sources and survives dead ones', async () => {
  const realFetch = globalThis.fetch;
  const coins = Object.keys(COINS).map((id, i) => ({ id, current_price: 100 + i, price_change_percentage_24h: 1, price_change_percentage_7d_in_currency: 2, price_change_percentage_30d_in_currency: 3, total_volume: 10, market_cap: 10 }));
  const route = (url) => {
    const u = String(url);
    if (u.includes('deribit.com') || u.includes('mempool.space')) throw new Error('dead source');
    if (u.includes('/coins/markets')) return coins;
    if (u.includes('/global')) return { data: { total_market_cap: { usd: 3e12 }, total_volume: { usd: 1e11 }, market_cap_percentage: { btc: 57.5 } } };
    if (u.includes('market_chart')) return { prices: Array.from({ length: 50 }, (_, i) => [i, 100 + i]) };
    if (u.includes('alternative.me')) return { data: [{ value: '60', value_classification: 'Greed' }, { value: '55', value_classification: 'Greed' }] };
    if (u.includes('api.coingecko.com/api/v3/derivatives')) return cgDerivRows;
    if (u.includes('api.llama.fi/v2/chains')) return [{ tvl: 100 }, { tvl: 50 }];
    if (u.includes('stablecoins.llama.fi')) return { peggedAssets: [{ circulating: { peggedUSD: 200 }, circulatingPrevWeek: { peggedUSD: 190 } }] };
    if (u.includes('showmytrades.com')) return [];
    return {};
  };
  globalThis.fetch = async (url) => {
    const body = route(url);
    return { ok: true, status: 200, json: async () => body, text: async () => String(body) };
  };
  try {
    const { buildMarketState } = await import('../src/state.js');
    const s = await buildMarketState({ COINGECKO_API_KEY: 'test' });
    assert.equal(s.prices.length, 32);
    assert.equal(s.fearGreed.now, 60);
    assert.equal(s.fearGreed.yday, 55);
    assert.equal(s.global.btcDominance, 57.5);
    assert.ok(Math.abs(s.derivatives.fundingBtc - 0.795) < 1e-9, `funding comes from CoinGecko /derivatives: ${s.derivatives.fundingBtc}`);
    assert.equal(s.derivatives.oiUsd, 6304106634.15); // v6.1.28: deribit dead → OI falls back to CoinGecko /derivatives, not null
    assert.ok(s.onchain && s.onchain.feeFast === null && s.onchain.hashrateEHs === null); // dead source degrades to null fields
    assert.equal(s.defi.tvl, 150);
    // v6.1.11 CPU diet: the stablecoins payload is no longer fetched —
    // the fields stay null and the regime computes without that signal.
    assert.equal(s.defi.stableSupply, null);
    assert.equal(s.defi.stableDelta7dPct, null);
    assert.ok(Array.isArray(s.btcSpark) && s.btcSpark.length >= 8);
    assert.ok(s.regime && typeof s.regime.score === 'number' && Array.isArray(s.regime.reasons));
  } finally { globalThis.fetch = realFetch; }
});

const v6State = () => ({
  ts: Date.now(), source: 'CoinGecko',
  prices: [
    { id: 'bitcoin', current_price: 77910, price_change_percentage_24h: -0.2, price_change_percentage_7d_in_currency: -3.1, price_change_percentage_30d_in_currency: -5, total_volume: 4e10, market_cap: 1.5e12 },
    { id: 'ethereum', current_price: 2560, price_change_percentage_24h: 0.8, price_change_percentage_7d_in_currency: -1.2, price_change_percentage_30d_in_currency: -2, total_volume: 2e10, market_cap: 3e11 },
    { id: 'solana', current_price: 190, price_change_percentage_24h: 1.5, price_change_percentage_7d_in_currency: 2.5, price_change_percentage_30d_in_currency: 1, total_volume: 5e9, market_cap: 9e10 },
  ],
  global: { marketCap: 3.9e12, volume24h: 1.6e11, btcDominance: 57.4 },
  fearGreed: { now: 60, yday: 55, label: 'Greed' },
  derivatives: { fundingBtc: 0.01, fundingEth: 0.012, fundingSol: 0.02, oiUsd: 6.5e8, oiDeltaPct: 1.2, dvol: 38.5 },
  onchain: { feeFast: 2, feeHalfHour: 2, hashrateEHs: 1049 },
  defi: { tvl: 8.55e10, stableSupply: 2.987e11, stableDelta7dPct: -1.39 },
  macro: { today: [{ title: 'ISM Manufacturing PMI', country: 'USD', impact: 'High', ts: Date.now() + 3600000, forecast: '48.5', previous: '48.2', actual: '' }], nextHighImpact: null, ahead: [] },
  news: [{ title: 'Bitcoin holds steady ahead of PMI', src: 'Decrypt', ts: Date.now(), impact: 'normal' }],
  btcSpark: Array.from({ length: 168 }, (_, i) => 79000 - i * 6 + Math.sin(i / 8) * 300),
  regime: { label: 'RANGE', score: 52, reasons: ['Fear & Greed 60 (+5)'] },
  _levels: { h24: 78500, l24: 77200, h7: 81500, l7: 76800 },
});

const flagshipDraft = `===VERDICT===
Bitcoin is range-bound at $77,910 with greed rebuilding — the PMI print is today's ranked driver.
===OVERVIEW===
BTC trades at $77,910, down 0.2% on the day and 3.1% on the week. Fear and Greed sits at 60, up from 55 yesterday. Dominance is 57.4%.
===DRIVERS===
1. Stablecoin outflows — supply is $298.7B, down 1.39% in 7 days, so sideline money is shrinking
2. Calm leverage — funding is 0.01% and DVOL is 38.5, with Deribit open interest at $650M (up 1.2%)
3. Quiet network, steady structure — fees are 2 sat/vB and price holds above the 24h low of $77,200 inside the $76,800 to $81,500 range
===SCENARIOS===
===SCENARIO:BASE===
Lean: FLAT
Level: NONE
Side: NONE
Text: While BTC holds between $76,800 and $81,500, the range persists and dips toward $77,200 keep attracting bids.
===SCENARIO:BULL===
Lean: UP
Level: 81500
Side: ABOVE
Text: A daily close above $81,500 breaks the 7-day high and opens continuation toward fresh momentum.
===SCENARIO:BEAR===
Lean: DOWN
Level: 76800
Side: BELOW
Text: A break below $76,800, the 7-day low, would confirm a deeper correction leg.
===WATCH===
ISM Manufacturing PMI lands today; forecast 48.5 versus 48.2 previous.
===INVALIDATION===
A daily close outside $76,800–$81,500 invalidates the range read.
===PERSIAN===
حکم: بیت‌کوین در محدوده $76,800 تا $81,500 نوسان می‌کند و بازار آرام و خنثی است
سطوح: حمایت $77,200 و مقاومت $81,500 سطوح کلیدی امروزند
سناریو: سناریوی پایه ادامه نوسان در همین محدوده است؛ شکست هر سمت، مسیر بعدی را مشخص می‌کند
مراقبت: داده PMI امروز با پیش‌بینی 48.5 مهم‌ترین رویداد پیش روست`;

test('v6 grounding validator: state numbers pass, invented levels fail', async () => {
  const { validateGrounded } = await import('../src/ai.js');
  const s = v6State();
  assert.ok(validateGrounded('BTC at $77,910, dominance 57.4%, F&G 60, DVOL 38.5', s).ok);
  const bad = validateGrounded('BTC will bounce from the $64,250 support zone', s);
  assert.equal(bad.ok, false);
  assert.ok(bad.bad.includes(64250));
});

test('v6 flagship: structure + grounding validation and parsing', async () => {
  const { validateFlagship, parseFlagship } = await import('../src/ai.js');
  const s = v6State();
  const v = validateFlagship(flagshipDraft, s);
  assert.ok(v.ok, v.errors.join('; '));
  assert.equal(v.parsed.scenarios.length, 3);
  assert.equal(v.parsed.scenarios[1].level, 81500);
  assert.equal(v.parsed.scenarios[1].side, 'ABOVE');

  const invented = flagshipDraft.replace('$81,500', '$91,500').replace('81500', '91500');
  assert.equal(validateFlagship(invented, s).ok, false);
  const noScenarios = flagshipDraft.split('===SCENARIOS===')[0];
  assert.equal(validateFlagship(noScenarios, s).ok, false);
  // v6.1.22 (Nov 16): FLAT lean with a real level and Side NONE is valid —
  // the model legitimately has no side for a flat BASE; the validator
  // rejected it and killed the 13:00 flagship. A directional lean with a
  // real level and no side still fails.
  const flatLevel = flagshipDraft.replace('Lean: FLAT\nLevel: NONE\nSide: NONE', 'Lean: FLAT\nLevel: 81500\nSide: NONE');
  const flatV = validateFlagship(flatLevel, s);
  assert.ok(flatV.ok, flatV.errors.join('; '));
  const upNoSide = flatLevel.replace('Lean: FLAT\nLevel: 81500', 'Lean: UP\nLevel: 81500');
  const upV = validateFlagship(upNoSide, s);
  assert.equal(upV.ok, false);
  assert.ok(upV.errors.some((e) => e.includes('level without side')));
  const p = parseFlagship(flagshipDraft);
  assert.ok(p.verdict.includes('range-bound') && p.invalidation.includes('invalidates'));
});

// v6.1.29 (Dec 6 13:00): the REAL rejected draft + the REAL 13:00 state
// Copied verbatim from KV flagship:lastRejected (13:03:33 Tehran) and the
// 13:00 state snapshot. The draft is the Nemotron output that killed the
// flagship; the state is what the validator grounded it against. These
// fixtures pin the root cause: the ONLY error is the invalidation's
// invented F&G threshold 50 - one bad VALUE, not fifty ungrounded numbers.
const dec6_1300State = () => ({
  ts: 1796549449747, source: "CoinGecko",
  prices: [
    { id: 'bitcoin', current_price: 44025, price_change_percentage_24h: -1.02806, price_change_percentage_7d_in_currency: -25.9314, price_change_percentage_30d_in_currency: -41.8137 },
    { id: 'ethereum', current_price: 1396.78, price_change_percentage_24h: 0.38128, price_change_percentage_7d_in_currency: -15.1921, price_change_percentage_30d_in_currency: -37.2552 },
    { id: 'binancecoin', current_price: 438.73, price_change_percentage_24h: -0.38239, price_change_percentage_7d_in_currency: -20.2056, price_change_percentage_30d_in_currency: -36.2722 },
    { id: 'ripple', current_price: 0.742117, price_change_percentage_24h: -1.1385, price_change_percentage_7d_in_currency: -20.2426, price_change_percentage_30d_in_currency: -37.3584 },
    { id: 'solana', current_price: 58.88, price_change_percentage_24h: 3.61043, price_change_percentage_7d_in_currency: -16.6061, price_change_percentage_30d_in_currency: -34.2037 },
    { id: 'tron', current_price: 0.258682, price_change_percentage_24h: 0.3205, price_change_percentage_7d_in_currency: -13.9261, price_change_percentage_30d_in_currency: -18.8223 },
    { id: 'hyperliquid', current_price: 60.62, price_change_percentage_24h: 4.36391, price_change_percentage_7d_in_currency: -4.0362, price_change_percentage_30d_in_currency: -22.1697 },
    { id: 'dogecoin', current_price: 0.04589345, price_change_percentage_24h: 0.70277, price_change_percentage_7d_in_currency: -18.7875, price_change_percentage_30d_in_currency: -36.0816 },
    { id: 'chainlink', current_price: 7.35, price_change_percentage_24h: -1.8941, price_change_percentage_7d_in_currency: -20.5816, price_change_percentage_30d_in_currency: -31.5014 },
    { id: 'cardano', current_price: 0.12278, price_change_percentage_24h: 0.9202, price_change_percentage_7d_in_currency: -14.2608, price_change_percentage_30d_in_currency: -32.9555 },
    { id: 'near', current_price: 2.84, price_change_percentage_24h: 1.42745, price_change_percentage_7d_in_currency: -3.021, price_change_percentage_30d_in_currency: -22.9449 },
    { id: 'tether-gold', current_price: 3755.45, price_change_percentage_24h: 0.09111, price_change_percentage_7d_in_currency: 2.8364, price_change_percentage_30d_in_currency: -7.134 },
    { id: 'litecoin', current_price: 32.86, price_change_percentage_24h: -3.31741, price_change_percentage_7d_in_currency: -24.4588, price_change_percentage_30d_in_currency: -37.2066 },
    { id: 'avalanche-2', current_price: 5.44, price_change_percentage_24h: -0.12242, price_change_percentage_7d_in_currency: -15.2891, price_change_percentage_30d_in_currency: -34.048 },
    { id: 'sui', current_price: 0.568489, price_change_percentage_24h: 1.05921, price_change_percentage_7d_in_currency: -12.8739, price_change_percentage_30d_in_currency: -33.9339 },
    { id: 'uniswap', current_price: 3.85, price_change_percentage_24h: 1.57749, price_change_percentage_7d_in_currency: -17.3045, price_change_percentage_30d_in_currency: -45.3291 },
    { id: 'the-open-network', current_price: 0.772063, price_change_percentage_24h: 6.51087, price_change_percentage_7d_in_currency: -18.588, price_change_percentage_30d_in_currency: -29.06 },
    { id: 'hedera-hashgraph', current_price: 0.04924447, price_change_percentage_24h: 10.50971, price_change_percentage_7d_in_currency: -5.7139, price_change_percentage_30d_in_currency: -28.4566 },
    { id: 'shiba-inu', current_price: 3.09e-06, price_change_percentage_24h: 3.6421, price_change_percentage_7d_in_currency: -13.2851, price_change_percentage_30d_in_currency: -32.7943 },
    { id: 'bittensor', current_price: 149.19, price_change_percentage_24h: 2.4924, price_change_percentage_7d_in_currency: -17.7069, price_change_percentage_30d_in_currency: -32.3706 },
    { id: 'pepe', current_price: 3.17e-06, price_change_percentage_24h: 13.95844, price_change_percentage_7d_in_currency: -7.0188, price_change_percentage_30d_in_currency: -37.1242 },
    { id: 'polkadot', current_price: 0.512375, price_change_percentage_24h: 2.21928, price_change_percentage_7d_in_currency: -19.6254, price_change_percentage_30d_in_currency: -44.6381 },
    { id: 'arbitrum', current_price: 0.104067, price_change_percentage_24h: 4.62212, price_change_percentage_7d_in_currency: -7.1193, price_change_percentage_30d_in_currency: -38.0143 },
    { id: 'polygon-ecosystem-token', current_price: 0.060481, price_change_percentage_24h: 0.76084, price_change_percentage_7d_in_currency: -20.1297, price_change_percentage_30d_in_currency: -35.666 },
    { id: 'render-token', current_price: 1.014, price_change_percentage_24h: -3.10036, price_change_percentage_7d_in_currency: -22.4379, price_change_percentage_30d_in_currency: -33.3696 },
    { id: 'cosmos', current_price: 0.982235, price_change_percentage_24h: 1.00409, price_change_percentage_7d_in_currency: -16.2212, price_change_percentage_30d_in_currency: -30.5828 },
    { id: 'injective-protocol', current_price: 5.14, price_change_percentage_24h: 6.57902, price_change_percentage_7d_in_currency: -17.1554, price_change_percentage_30d_in_currency: -37.7667 },
    { id: 'aptos', current_price: 0.340641, price_change_percentage_24h: 5.61852, price_change_percentage_7d_in_currency: -10.3484, price_change_percentage_30d_in_currency: -44.8779 },
    { id: 'fetch-ai', current_price: 0.094646, price_change_percentage_24h: -3.16104, price_change_percentage_7d_in_currency: -21.6535, price_change_percentage_30d_in_currency: -35.5291 },
    { id: 'bonk', current_price: 1.76e-06, price_change_percentage_24h: 0.69054, price_change_percentage_7d_in_currency: -14.7349, price_change_percentage_30d_in_currency: -38.9934 },
    { id: 'optimism', current_price: 0.062431, price_change_percentage_24h: -0.32095, price_change_percentage_7d_in_currency: -8.8448, price_change_percentage_30d_in_currency: -40.7062 },
    { id: 'dogwifcoin', current_price: 0.120733, price_change_percentage_24h: 5.30807, price_change_percentage_7d_in_currency: -8.5081, price_change_percentage_30d_in_currency: -26.4625 },
  ],
  global: { marketCap: 1642445213545.8481, volume24h: 154751236414.29178, btcDominance: 53.86518440204268 },
  fearGreed: { now: 15, yday: 15, label: "Extreme Fear" },
  derivatives: { fundingBtc: 0.4285, fundingEth: 0.8823, fundingSol: 0.8812, oiUsd: 5162759528.78, oiDeltaPct: 0.21251438199497413, dvol: null },
  onchain: { feeFast: 2, feeHalfHour: 1, hashrateEHs: 967.1582676401779 },
  defi: { tvl: 57368486428.75789, stableSupply: null, stableDelta7dPct: null },
  macro: { today: [], nextHighImpact: null, ahead: [] },
  news: [
    { title: "OpenAI, Anthropic say cryptography has weaknesses but faces no immediate threat", src: 'CoinTelegraph', ts: 1796542800000, impact: 'normal' },
    { title: "Bitcoin rebounds to $44,600 as OpenAI, Anthropic downplay encryption threat", src: 'CoinDesk', ts: 1796493360000, impact: 'normal' },
    { title: "Ripple CEO Says 2028 'No Longer Soon Enough' for Quantum-Safe XRP", src: 'Decrypt', ts: 1796490062000, impact: 'normal' },
    { title: "If an AI Helps Hack Your Company, Who Pays? Big Companies Don’t Really Know", src: 'Decrypt', ts: 1796486462000, impact: 'normal' },
    { title: "Binance announces post-quantum upgrade for blockchain security", src: 'CoinTelegraph', ts: 1796480580000, impact: 'normal' },
    { title: "From Bitcoin to Zcash: How Crypto Projects Are Moving to Go Quantum-Safe", src: 'Decrypt', ts: 1796479264000, impact: 'normal' }
  ],
  regime: { label: "CAPITULATION", score: 11, reasons: ["BTC 7d -25.9%", "Fear & Greed 15", "Funding hot at 0.428%"] },
  _levels: { h24: 44362.52145378093, l24: 41334.39356005392, h7: 61242.974320409565, l7: 41334.39356005392 },
});

const dec6_1300Draft = `===VERDICT===
Capitulation regime driven by BTC's 25.9% weekly plunge and extreme fear (F&G 15).

===OVERVIEW===
Headline 2 (CoinDesk) reports Bitcoin rebounding to $44,600 as OpenAI and Anthropic downplay immediate quantum encryption threats, easing a narrative that likely amplified the sell-off. Despite the relief headline, BTC remains down 25.9% on the week, with the 24h range ($41,334–$44,363) still framing a consolidation inside the 7d range ($41,334–$61,243). Breadth shows 23/32 assets green and funding stays hot (BTC +0.4%, ETH +0.9%), suggesting aggressive longs are paying up but lack spot conviction to break the 24h high.

===DRIVERS===
1. Quantum threat narrative easing — Headline 2 cites OpenAI/Anthropic downplaying encryption risk, coinciding with BTC rebound to $44,600
2. BTC weekly collapse — 7d change -25.9%
3. Extreme fear persists — Fear & Greed index at 15 (unchanged from yesterday)

===SCENARIOS===
===SCENARIO:BASE===
Lean: FLAT
Level: $41,334
Side: BELOW
Text: Break below $41,334 (24h/7d low) → extends capitulation; hold above → range-bound consolidation between $41,334 and $44,363

===SCENARIO:BULL===
Lean: UP
Level: $44,363
Side: ABOVE
Text: Reclaim above $44,363 (24h high) → relief rally toward $61,243 (7d high)

===SCENARIO:BEAR===
Lean: DOWN
Level: $41,334
Side: BELOW
Text: Break below $41,334 (24h/7d low) → capitulation accelerates with no visible support in DATA

===WATCH===
BTC 24h low $41,334 and daily Fear & Greed update

===INVALIDATION===
Fear & Greed index rises above 50, exiting extreme fear

===PERSIAN===
حکم: بازار در حالت تسلیم (Capitulation) است با ترس شدید و افت ۲۵.۹٪ هفتگی بیت‌کوین.
سطوح: حمایت کلیدی $۴۱,۳۳۴ (کمینه ۲۴س/۷ر) · مقاومت نزدیک $۴۴,۳۶۳ (بیشینه ۲۴س) · سقف هفتگی $۶۱,۲۴۳
سناریو: پایه: نوسان در رنج $۴۱,۳۳۴–$۴۴,۳۶۳؛ شکست $۴۱,۳۳۴ → ادامه تسلیم؛ صعودی: بازیابی بالای $۴۴,۳۶۳ → رالی به سمت $۶۱,۲۴۳؛ نزولی: شکست $۴۱,۳۳۴ → شتاب نزول بدون حمایت مشخص.
مراقبت: کمینه ۲۴ساعته $۴۱,۳۳۴ و بروزرسانی روزانه Fear & Greed`;

test('v6.1.34 flagship: Dec 6 legacy invalidation is replaced; stale present claims and duplicate drivers fail', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = dec6_1300State();
  const v = validateFlagship(dec6_1300Draft, s);
  assert.equal(v.ok, false, 'the live draft was rejected');
  assert.equal(v.errors.length, 3, v.errors.join('; '));
  assert.ok(!v.errors.some((e) => e.includes('ungrounded numbers')), 'legacy model invalidation is stripped, not judged');
  assert.ok(v.errors.filter((e) => e.includes('current BTC $44,025')).length === 2, v.errors.join('; '));
  assert.ok(!v.parsed.invalidation.includes('50'), v.parsed.invalidation);
  const fixed = dec6_1300Draft
    .replace('reports Bitcoin rebounding', 'reported earlier that Bitcoin was rebounding')
    .replace('coinciding with BTC rebound', 'coinciding with an earlier BTC rebound')
    .replace('2. BTC weekly collapse — 7d change -25.9%',
      '2. Binance post-quantum upgrade — exchange security move lands amid the BTC weekly collapse of -25.9%');
  const fv = validateFlagship(fixed, s);
  assert.ok(fv.ok, fv.errors.join('; '));
});

test('v6.1.29 flagship: Persian field check accepts Arabic Yeh/Kaf spellings, typo check still catches them', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = v6State();
  // Dec 6 13:00 Gemini failed on a missing سناریو — the label may have
  // been there in an Arabic spelling (ي instead of ی). The reader sees the
  // same word, so the validator must too.
  const arabicYeh = flagshipDraft.replace('سناریو:', 'سناریو:'.replace('ی', 'ي'));
  const v = validateFlagship(arabicYeh, s);
  assert.ok(v.ok, v.errors.join('; '));
  // The typo check is normalized the same way: اتریش written with an
  // Arabic Yeh is still caught, not smuggled past the validator.
  const typoAr = flagshipDraft + '\n' + 'اتریش'.replace('ی', 'ي');
  const tv = validateFlagship(typoAr, s);
  assert.equal(tv.ok, false);
  assert.ok(tv.errors.some((e) => e.includes('اتریش')), tv.errors.join('; '));
});

test('v6.1.34 flagship: prompt omits model invalidation, dates headline prices and requires Persian labels', async () => {
  const { buildFlagshipPrompt } = await import('../src/ai.js');
  const s = v6State();
  const en = buildFlagshipPrompt(s, 'en');
  assert.ok(!en.includes('===INVALIDATION==='), en);
  assert.ok(en.includes("true only as of that headline's publication time"), en);
  assert.ok(en.includes('ALL FOUR ARE MANDATORY'), en);
  const fa = buildFlagshipPrompt(s, 'fa');
  assert.ok(!fa.includes('===INVALIDATION==='), fa);
  assert.ok(fa.includes("true only as of that headline's publication time"), fa);
});

test('v6.1.29 AI chain: a provider that sends headers then goes silent is aborted at the deadline', async () => {
  const { getAIAnalysis, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock();
  // Dec 6 13:00 attempt 1 ran ~115s against a 55s deadline — the per-step
  // caps are min(cap, remain()), but nothing bounded the chain as a whole,
  // and res.json() after a resolved fetch had no timeout at all. The
  // chain-level AbortController must cut a hanging body read, not just a
  // hanging request.
  const kv = { get: async () => null, put: async () => {}, delete: async () => {} };
  const env = { ALERTS_KV: kv, GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const signal = options.signal;
    return {
      ok: true, status: 200,
      json: async () => {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        await new Promise((_, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
        await new Promise(() => {});
      },
      text: async () => '',
    };
  };
  try {
    const t0 = Date.now();
    const r = await getAIAnalysis(env, 'test prompt', { raw: true, deadline: Date.now() + 800 });
    const dt = Date.now() - t0;
    assert.equal(r, null, 'the chain returns null, not a hanging promise');
    assert.ok(dt < 5000, `chain returned in ${dt}ms — it must die at its 800ms deadline, not hang`);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.29 flagship: failure notice shows attempt-1 reasons once, not twice', async () => {
  const { buildFlagshipFailureDetail } = await import('../src/senders.js');
  // Dec 6 13:00 the notice printed the Gemini + Workers AI failures twice:
  // with no retry, `reasons` IS `firstReasons` (the chain never ran again).
  const firstReasons = ['gemini-3.5-flash-lite: invalid draft (persian summary missing field سناریو)', 'workers-ai: Timeout after 15000ms'];
  const attempt1 = buildFlagshipFailureDetail({
    source: 'Nemotron', text: 'x'.repeat(1981), preview: '===VERDICT=== Capitulation regime', errors: ['ungrounded numbers: [50]'],
    attempt: 1, firstReasons, reasons: firstReasons,
  });
  const geminiLines = attempt1.filter((l) => l.includes('gemini-3.5-flash-lite'));
  assert.equal(geminiLines.length, 1, 'the Gemini failure appears once: ' + attempt1.join(' | '));
  assert.ok(attempt1.includes('retry skipped: shared 120s budget exhausted'));
  // When a retry actually ran, both attempts' reasons are shown.
  const attempt2 = buildFlagshipFailureDetail({
    source: 'Nemotron', text: 'x'.repeat(1981), preview: '===VERDICT=== Capitulation regime', errors: ['ungrounded numbers: [50]'],
    attempt: 2, firstReasons, reasons: ['openrouter nemotron: invalid draft (ungrounded numbers: [50])'],
  });
  assert.ok(attempt2.some((l) => l.includes('gemini-3.5-flash-lite')));
  assert.ok(attempt2.some((l) => l.includes('openrouter nemotron')));
  assert.ok(!attempt2.includes('retry skipped: shared 120s budget exhausted'));
});

test('v6 rich builders render all four products in the approved pattern', async () => {
  const { buildRichMorningBrief, buildRichFlagship, buildRichEventFlash, buildRichWeekly } = await import('../src/rich.js');
  const { parseFlagship } = await import('../src/ai.js');
  const s = v6State();
  const brief = buildRichMorningBrief(s, 'Monday 2 November');
  assert.ok(brief.includes('Morning Brief') && brief.includes('Overnight — the majors') && brief.includes('Overnight movers') && brief.includes('Market totals') && !brief.includes('<figure>'));
  const flag = buildRichFlagship(s, parseFlagship(flagshipDraft));
  assert.ok(flag.includes('<aside>') && flag.includes('TradeAgent IV — Market Analysis') && flag.includes('Market in numbers') && (flag.match(/<details>/g) || []).length === 3);
  assert.ok(flag.includes('<blockquote expandable>') && flag.includes('جمع‌بندی فارسی') && !flag.includes('<figure>'));
  const ev = { title: 'ISM Manufacturing PMI', country: 'USD', impact: 'High', ts: Date.now(), forecast: '48.5', previous: '48.2', actual: '49.1' };
  const flash = buildRichEventFlash(s, ev, 'PMI beat expectations at 49.1.');
  assert.ok(flash.includes('Event Flash') && flash.includes('<b>49.1</b>'));
  const weekly = buildRichWeekly(s, { regimePath: 'Mon RANGE 52', scorecard: { posts: 4, baseFired: 2, bullFired: 1, bullHit: 1, bearFired: 1, bearHit: 0 } });
  assert.ok(weekly.includes('Weekly Deep Dive') && weekly.includes('scorecard') && weekly.includes('2/4'));
  for (const html of [brief, flag, flash, weekly]) assert.ok(html.includes('<blockquote>📡 TradeAgent IV') && html.length < 32768);
});

test('v6 scorecard: triggers and follow-through are graded from the price path', async () => {
  const { evaluateScorecard } = await import('../src/senders.js');
  const t0 = 1700000000000;
  const rec = { ts: t0, btc: 77910, scenarios: [
    { kind: 'BASE', lean: 'FLAT', level: null, side: 'NONE' },
    { kind: 'BULL', lean: 'UP', level: 81500, side: 'ABOVE' },
    { kind: 'BEAR', lean: 'DOWN', level: 76800, side: 'BELOW' },
  ] };
  const pathUp = [{ ts: t0 + 3600000, btc: 79000 }, { ts: t0 + 7200000, btc: 82000 }, { ts: t0 + 93600000, btc: 83500 }];
  const sc = evaluateScorecard([rec], pathUp);
  assert.equal(sc.posts, 1); assert.equal(sc.bullFired, 1); assert.equal(sc.bullHit, 1); assert.equal(sc.baseFired, 0);
  const pathFlat = [{ ts: t0 + 3600000, btc: 78000 }, { ts: t0 + 90000000, btc: 77500 }];
  const sc2 = evaluateScorecard([rec], pathFlat);
  assert.equal(sc2.baseFired, 1); assert.equal(sc2.bullFired, 0);
});

test('v6.1 movers chart + rich movers + macro calendar builders', async () => {
  const { buildRichMovers, buildRichMacroCalendar, moversChartUrl } = await import('../src/rich.js');
  const gl = {
    gainers: [{ symbol: 'HYPE', current_price: 35, price_change_percentage_24h: 12.4 }, { symbol: 'TRX', current_price: 0.28, price_change_percentage_24h: 2.0 }],
    losers: [{ symbol: 'NEAR', current_price: 4.1, price_change_percentage_24h: -6.4 }],
  };
  assert.ok(moversChartUrl(gl.gainers, gl.losers, '24h').includes('horizontalBar'));
  const movers = buildRichMovers(gl);
  assert.ok(movers.includes('<figure>') && movers.includes('Top Movers — 24h') && movers.includes('⭐'));
  const cal = buildRichMacroCalendar(v6State(), 'Monday 2 November');
  assert.ok(cal.includes('Macro Calendar') && cal.includes('ISM Manufacturing PMI') && cal.includes('ShowMyTrades'));
});

test('v6.1 cron dispatch: products fire by Tehran clock on the 30-min pattern', async () => {
  const { cronDispatch } = await import('../src/senders.js');
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '08:00' }), ['macro']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '09:30' }), ['brief']);
  assert.deepEqual(cronDispatch({ weekday: 'Tue', hm: '13:00' }), ['flagship']);
  assert.deepEqual(cronDispatch({ weekday: 'Tue', hm: '21:00' }), ['flagship']);
  assert.deepEqual(cronDispatch({ weekday: 'Fri', hm: '20:00' }), ['weekly']);
  assert.deepEqual(cronDispatch({ weekday: 'Sat', hm: '20:00' }), []);
  assert.deepEqual(cronDispatch({ weekday: 'Wed', hm: '10:00' }), []);
});

test('v6.2 movers fallback is market-wide: top-250 scan, stables excluded, shape normalized', async () => {
  const realFetch = globalThis.fetch;
  const fake = [];
  for (let i = 0; i < 30; i++) fake.push({ symbol: `C${i}`, current_price: 10 + i, price_change_percentage_24h: i - 15, market_cap: 1e9 - i });
  fake.push({ symbol: 'USDT', current_price: 1, price_change_percentage_24h: 25, market_cap: 1e11 });
  fake.push({ symbol: 'WBTC', current_price: 77000, price_change_percentage_24h: -30, market_cap: 1e10 });
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => fake, text: async () => '' });
  try {
    const { getTopGainersLosersCG } = await import('../src/data.js');
    const gl = await getTopGainersLosersCG({ COINGECKO_API_KEY: 'test' });
    assert.ok(gl.gainers.every((g) => g.symbol !== 'USDT') && gl.losers.every((g) => g.symbol !== 'WBTC'));
    assert.equal(gl.gainers[0].symbol, 'C29');
    assert.equal(gl.gainers[0].price_change_percentage_24h, 14);
    assert.ok(typeof gl.gainers[0].current_price === 'number');
    assert.equal(gl.losers[0].symbol, 'C0');
  } finally { globalThis.fetch = realFetch; }
});

const flagshipFaDraft = `===VERDICT===
بیت‌کوین روی $77,900 در محدوده $76,800 تا $81,500 نوسان می‌کند و بازار آرام است
===OVERVIEW===
بیت‌کوین روی $77,900 معامله می‌شود؛ فاندینگ 0.01% و شاخص نوسان 38.5 هر دو آرام‌اند. عرضه استیبل‌کوین $298.7B است.
===DRIVERS===
1. خروجی استیبل‌کوین — عرضه $298.7B و افت 1.39% در ۷ روز
2. اهرم آرام — فاندینگ 0.01% و DVOL روی 38.5
3. شبکه خلوت — کارمزد 2 sat/vB و قیمت بالای کف ۲۴ ساعته $77,200
===SCENARIOS===
===SCENARIO:BASE===
Lean: FLAT
Level: NONE
Side: NONE
Text: تا وقتی قیمت بین $76,800 و $81,500 است، رنج ادامه دارد
===SCENARIO:BULL===
Lean: UP
Level: 81500
Side: ABOVE
Text: بسته‌شدن روزانه بالای $81,500 روند صعودی را فعال می‌کند
===SCENARIO:BEAR===
Lean: DOWN
Level: 76800
Side: BELOW
Text: شکست $76,800 اصلاح عمیق‌تر را فعال می‌کند
===WATCH===
داده PMI امروز ساعت 17:00 تهران با پیش‌بینی 48.5 منتشر می‌شود
===INVALIDATION===
بسته‌شدن روزانه بیرون از محدوده $76,800 تا $81,500 این خوانش را باطل می‌کند`;

test('v6.1 language: FA flagship validates without a summary section; FA builders render Persian; panel has the switch', async () => {
  const { validateFlagship, buildFlagshipPrompt } = await import('../src/ai.js');
  const { buildRichFlagship, buildRichMorningBrief, buildRichMacroCalendar, buildRichMovers } = await import('../src/rich.js');
  const { buildFng } = await import('../src/posts.js');
  const { getAdminInline } = await import('../src/telegram.js');
  const s = v6State();
  const okFa = validateFlagship(flagshipFaDraft, s, 'fa');
  assert.ok(okFa.ok, 'FA draft errors: ' + (okFa.errors || []).join('; '));
  assert.ok(!validateFlagship(flagshipFaDraft, s, 'en').ok, 'same draft must fail EN mode (no English + no summary section)');
  assert.ok(buildFlagshipPrompt(s, 'fa').includes('LANGUAGE'));
  const flag = buildRichFlagship(s, okFa.parsed, 'fa');
  assert.ok(flag.includes('تحلیل بازار') && flag.includes('سناریوی پایه') && !flag.includes('blockquote expandable') && flag.includes('ابطال تحلیل'));
  const brief = buildRichMorningBrief(s, 'دوشنبه', 'fa');
  assert.ok(brief.includes('گزارش صبحگاهی') && brief.includes('سطوح کلیدی بیت‌کوین') && brief.includes('وسعت بازار'));
  const cal = buildRichMacroCalendar(s, 'دوشنبه', 'fa');
  assert.ok(cal.includes('تقویم اقتصادی') && cal.includes('پیش‌بینی'));
  const fng = await buildFng({ data: [{ value: '37', value_classification: 'Fear', timestamp: 1762000000 }, { value: '34' }] }, 'fa');
  assert.ok(fng.includes('شاخص ترس و طمع') && fng.includes('ترس'));
  const kb = getAdminInline('normal', 'neutral', 'true', 'fa');
  const flat = JSON.stringify(kb);
  assert.ok(flat.includes('admin:lang:fa') && flat.includes('فارسی ✓') && flat.includes('send_flagship') && flat.includes('send_brief') && flat.includes('send_macro') && flat.includes('send_weekly'));
});

// ── v6.1.3: AI failure notifies carry per-provider reasons ──────────
const makeKVStub = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return {
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async (k) => { m.delete(k); },
  };
};
const tgOkRes = { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '' };
const httpRes = (status, body, rawText) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => body,
  text: async () => (rawText ?? JSON.stringify(body)),
});
const geminiRes = (text) => httpRes(200, { candidates: [{ content: { parts: [{ text }] } }] });

// Data layer for the legacy AI sender with no CG/CMC keys: Binance prices,
// Binance movers, F&G, futures — all succeeding.
function legacyDataRoute(u) {
  if (u.includes('ticker/24hr?symbols=')) {
    return httpRes(200, Object.values(BINANCE_MAP).map((symbol) => ({ symbol, lastPrice: '100', priceChangePercent: '1.5', volume: '1000' })));
  }
  if (u.includes('ticker/24hr')) return httpRes(200, [
    { symbol: 'BTCUSDT', lastPrice: '78000', priceChangePercent: '2', quoteVolume: '900000000' },
    { symbol: 'ETHUSDT', lastPrice: '2500', priceChangePercent: '-3', quoteVolume: '400000000' },
  ]);
  if (u.includes('alternative.me')) return httpRes(200, { data: [{ value: '37', value_classification: 'Fear' }] });
  if (u.includes('api.coingecko.com/api/v3/derivatives')) return httpRes(200, cgDerivRows);
  return httpRes(200, {});
}

const legacyValidText = '<b>Market Overview</b> ' + 'A calm, range-bound tape with majors treading water and volume thin across the board. '.repeat(3)
  + '\n<b>Bullish Factors</b> Steady spot demand.\n<b>Bearish Factors</b> Soft alt breadth.\n<b>Conclusion</b> Stay neutral.\n---PERSIAN---\n<b>خلاصه بازار</b>\n• نتیجه روشن است';

test('v6.1.3 legacy AI: total provider failure notifies admin with per-provider reasons', async () => {
  const { sendChannelAI } = await import('../src/senders.js');
  const { getLastAIFailureReasons } = await import('../src/ai.js');
  const kv = makeKVStub({ 'circuit:gemini-3.6-flash': JSON.stringify({ until: Date.now() + 600000 }) });
  const tg = [];
  const seenUrls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    seenUrls.push(u);
    if (u.includes('gemini-3.8-flash')) return httpRes(429, {}, '{"error":"quota exceeded"}');
    if (u.includes('gemini-3.5-flash-lite')) return geminiRes('<b>Market Overview</b> short take');
    if (u.includes('openrouter.ai')) return httpRes(500, {}, 'upstream boom');
    return legacyDataRoute(u);
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', ALERTS_KV: kv };
    await sendChannelAI(env, null, makeRunContext('bundle AI analysis', { trigger: 'scheduled', cron: '0 */8 * * *', scheduledTs: Date.parse('2026-12-12T08:00:00Z'), startedTs: Date.parse('2026-12-12T08:00:02Z') }));
    const notify = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notify, 'admin notify sent');
    assert.ok(notify.text.includes('<b>AI analysis failed</b>'), notify.text);
    assert.ok(notify.text.includes('version: v6.1.45') && notify.text.includes('job: bundle AI analysis') && notify.text.includes('scheduled cron (0 */8 * * *)') && notify.text.includes('2026-12-12 11:30:00 Asia/Tehran') && notify.text.includes('outcome: no channel post'), notify.text);
    assert.ok(!seenUrls.some((u) => u.includes('gemini-3.8-flash')), 'v6.1.6: 3.8 removed from the chain, never requested');
    assert.ok(notify.text.includes('• Google gemini-3.6-flash initial: circuit open'), notify.text);
    assert.ok(notify.text.includes('• Google gemini-3.5-flash-lite #1 initial: invalid response (too short'), notify.text);
    assert.ok(notify.text.includes('openrouter') && notify.text.includes('HTTP 500'), notify.text);
    assert.ok(!tg.some((b) => String(b.chat_id) === '-100123'), 'channel stays silent');
    const diag = JSON.parse(await kv.get('ai:lastDiagnostics')); assert.equal(diag.outcome, 'no post'); assert.ok(diag.calls.length >= 5 && !('draft' in (diag.validation || {})), 'diagnostics persisted to KV'); assert.ok(getLastAIFailureReasons().length >= 5, 'one reason per failed attempt: lite, nemotron, 3.6, gemma, free');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.3 legacy AI: provider success posts to the channel with no failure notify', async () => {
  const { sendChannelAI } = await import('../src/senders.js');
  const { getLastAIFailureReasons } = await import('../src/ai.js');
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('generativelanguage.googleapis.com')) return geminiRes(legacyValidText);
    return legacyDataRoute(u);
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', ALERTS_KV: makeKVStub() };
    await sendChannelAI(env);
    assert.ok(tg.some((b) => String(b.chat_id) === '-100123'), 'post sent to channel');
    assert.ok(!tg.some((b) => String(b.chat_id) === '999'), 'no admin notify');
    assert.deepEqual(getLastAIFailureReasons(), []);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.3 flagship: validation failure notify carries the validation errors', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = Object.keys(COINS).map((id, i) => ({ id, current_price: 100 + i, price_change_percentage_24h: 1, price_change_percentage_7d_in_currency: 2, price_change_percentage_30d_in_currency: 3, total_volume: 10, market_cap: 10 }));
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // AI answers in the legacy format: passes the provider chain, fails flagship structure.
    if (u.includes('generativelanguage.googleapis.com')) return geminiRes(legacyValidText);
    const route = (x) => {
      if (x.includes('deribit.com') || x.includes('mempool.space')) throw new Error('dead source');
      if (x.includes('/coins/markets')) return coins;
      if (x.includes('/global')) return { data: { total_market_cap: { usd: 3e12 }, total_volume: { usd: 1e11 }, market_cap_percentage: { btc: 57.5 } } };
      if (x.includes('market_chart')) return { prices: Array.from({ length: 50 }, (_, i) => [i, 100 + i]) };
      if (x.includes('alternative.me')) return { data: [{ value: '60', value_classification: 'Greed' }, { value: '55', value_classification: 'Greed' }] };
      if (x.includes('api.coingecko.com/api/v3/derivatives')) return cgDerivRows;
      if (x.includes('api.llama.fi/v2/chains')) return [{ tvl: 100 }, { tvl: 50 }];
      if (x.includes('stablecoins.llama.fi')) return { peggedAssets: [{ circulating: { peggedUSD: 200 }, circulatingPrevWeek: { peggedUSD: 190 } }] };
      if (x.includes('showmytrades.com')) return [];
      return {};
    };
    return httpRes(200, route(u));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', COINGECKO_API_KEY: 'test', ALERTS_KV: makeKVStub() };
    await sendChannelFlagship(env, null, makeRunContext('flagship analysis', { trigger: 'scheduled', cron: '*/30 * * * *', scheduledTs: Date.parse('2026-12-12T09:30:00Z'), startedTs: Date.parse('2026-12-12T09:30:20Z') }));
    const notify = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notify, 'admin notify sent');
    assert.ok(notify.text.includes('<b>Flagship analysis failed validation</b>'), notify.text);
    assert.ok(notify.text.includes('2026-12-12 13:00:00 Asia/Tehran') && notify.text.includes('AI attempt 1 started:') && notify.text.includes('shared budget: 120.0s'), notify.text);
    assert.ok(notify.text.includes('source: Gemini'), notify.text);
    assert.ok(notify.text.includes('missing section VERDICT'), notify.text);
    assert.ok(!tg.some((b) => String(b.chat_id) === '-100123'), 'channel stays silent');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.17 flagship: a 62-char stub falls through, and the failure notice names the source with a draft preview', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('openrouter')) {
      const model = JSON.parse(options.body).model;
      if (model.includes('nemotron')) return httpRes(200, { choices: [{ message: { content: 'x'.repeat(62) }, finish_reason: 'stop' }] });
      return httpRes(200, { choices: [{ message: { content: legacyValidText }, finish_reason: 'stop' }] });
    }
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'test', ALERTS_KV: makeKVStub() };
    await sendChannelFlagship(env);
    const notify = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notify, 'admin notify sent');
    assert.ok(notify.text.includes('<b>Flagship analysis failed validation</b>'), notify.text);
    assert.ok(notify.text.includes('source: OpenRouter'), notify.text);
    assert.ok(notify.text.includes('preview:'), notify.text);
    assert.ok(notify.text.includes('Market Overview'), notify.text);
    assert.ok(notify.text.includes('too short (62 chars)'), notify.text);
    assert.ok(notify.text.includes('missing section VERDICT'), notify.text);
    assert.ok(!tg.some((b) => String(b.chat_id) === '-100123'), 'channel stays silent');
  } finally { globalThis.fetch = realFetch; }
});

// End-to-end: a valid v6 draft must travel the REAL chain (raw mode) →
// validator → channel post. Regression test for the object-vs-text and
// legacy-format-gate bugs that silently killed every flagship/flash.
const senderCoins = () => Object.keys(COINS).map((id, i) => ({ id, current_price: 100 + i, price_change_percentage_24h: 1, price_change_percentage_7d_in_currency: 2, price_change_percentage_30d_in_currency: 3, total_volume: 10, market_cap: 10 }));
function stateDataRoute(u, coins) {
  if (u.includes('deribit.com') || u.includes('mempool.space')) throw new Error('dead source');
  if (u.includes('/coins/markets')) return coins;
  if (u.includes('/global')) return { data: { total_market_cap: { usd: 3e12 }, total_volume: { usd: 1e11 }, market_cap_percentage: { btc: 57.5 } } };
  if (u.includes('market_chart')) return { prices: Array.from({ length: 50 }, (_, i) => [i, 80 + i]) };
  if (u.includes('alternative.me')) return { data: [{ value: '60', value_classification: 'Greed' }, { value: '55', value_classification: 'Greed' }] };
  if (u.includes('api.coingecko.com/api/v3/derivatives')) return cgDerivRows;
  if (u.includes('api.llama.fi/v2/chains')) return [{ tvl: 100 }, { tvl: 50 }];
  if (u.includes('stablecoins.llama.fi')) return { peggedAssets: [{ circulating: { peggedUSD: 200 }, circulatingPrevWeek: { peggedUSD: 190 } }] };
  if (u.includes('showmytrades.com')) return [];
  return {};
}

// Grounded in the stub state above: BTC $100, spark range $80–$129, dominance 57.5, F&G 60 (yday 55), stablecoin supply $200, TVL $150.
const flagshipE2EDraft = `===VERDICT===
Bitcoin is range-bound at $100 with greed firm at 60 — a quiet, orderly tape.
===OVERVIEW===
BTC trades at $100, up 1% on the day and 2% on the week. Fear and Greed sits at 60, up from 55 yesterday, while dominance holds at 57.5%. Stablecoin supply is $200 and DeFi TVL is $150, so liquidity is steady rather than expanding.
===DRIVERS===
1. Sentiment rebuilding — Fear and Greed at 60, up from 55 yesterday
2. Stable dominance — BTC dominance holds at 57.5% with price at $100
3. Calm leverage — funding is near zero and the $80 to $129 spark range stays orderly
===SCENARIOS===
===SCENARIO:BASE===
Lean: FLAT
Level: NONE
Side: NONE
Text: While BTC holds near $100 inside the $80 to $129 range, the sideways structure persists and moves stay shallow.
===SCENARIO:BULL===
Lean: UP
Level: 129
Side: ABOVE
Text: A close above $129, the recent spark high, would break the range top and invite momentum buyers.
===SCENARIO:BEAR===
Lean: DOWN
Level: 80
Side: BELOW
Text: A break below $80, the recent spark low, would signal the range is failing.
===WATCH===
The next high-impact macro print is the one event that matters for the range.
===INVALIDATION===
A daily close above $129 or below $80 invalidates the range read.
===PERSIAN===
حکم: بیت‌کوین روی $100 در محدوده‌ای آرام نوسان می‌کند
سطوح: حمایت $80 و مقاومت $129 سطوح کلیدی‌اند
سناریو: سناریوی پایه ادامه نوسان نزدیک $100 است
مراقبت: رویداد ماکروی بعدی مهم‌ترین محرک پیش روست`;

test('v6.1.3 flagship end-to-end: valid draft via the real raw chain posts to the channel', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('generativelanguage.googleapis.com')) return geminiRes(flagshipE2EDraft);
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', COINGECKO_API_KEY: 'test', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    const channelSends = tg.filter((b) => String(b.chat_id) === '-100123');
    assert.ok(channelSends.length >= 1, 'flagship posted to the channel');
    assert.ok(JSON.stringify(channelSends).includes('orderly tape'), 'the AI verdict reached the channel post');
    assert.ok(!tg.some((b) => String(b.chat_id) === '999'), 'no admin failure notify');
    const recs = JSON.parse((await kv.get('scen:records')) || '[]');
    assert.equal(recs.length, 1, 'scenario ledger recorded the post');
    assert.equal(recs[0].scenarios.length, 3);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.37 flash baseline: an actual already printed at enable posts nothing', async () => {
  const { checkMacroEvents } = await import('../src/senders.js');
  const coins = senderCoins();
  const eventTs = Date.now() - 30 * 60000;
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('generativelanguage.googleapis.com')) return geminiRes('FLASH-AI-MARKER: CPI printed at 3.2 versus 3.1 expected. Bitcoin holds at $100 while the market digests the release.');
    if (u.includes('showmytrades.com')) return httpRes(200, { events: [{ id:'usd-cpi.x', title: 'CPI YoY', currency: 'USD', impact: 'high', ts: Math.floor(eventTs/1000), forecast: '3.1', previous: '3.0', actual: '3.2' }] });
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', COINGECKO_API_KEY: 'test', ALERTS_KV: makeKVStub() };
    await checkMacroEvents(env);
    const channelSends = tg.filter((b) => String(b.chat_id) === '-100123');
    assert.equal(channelSends.length, 0, 'backlog actual must not post');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.1 FA classic brief carries the full content (majors, movers, levels, totals)', async () => {
  const { buildBriefClassic } = await import('../src/posts.js');
  const s = v6State();
  s._levels = { h24: 78500, l24: 77200, h7: 81500, l7: 76800 };
  const fa = buildBriefClassic(s, 'دوشنبه ۱۱ آبان', 'fa');
  assert.ok(fa.includes('گزارش صبحگاهی') && fa.includes('سطوح کلیدی بیت‌کوین') && fa.includes('تصویر کلی بازار') && fa.includes('برترین حرکت‌های شبانه'));
  assert.ok(fa.includes('$78,500'));
  const en = buildBriefClassic(s, 'Monday', 'en');
  assert.ok(en.includes('Morning Brief') && !en.includes('سطوح'));
});

test('v6.1.6 AI chain: cross-infrastructure, geo-aware, dead models removed', async () => {
  const cfg = await import('../src/config.js');
  assert.ok(cfg.GEMINI_URL.includes('gemini-3.5-flash-lite'), 'first Gemini is Flash-Lite');
  assert.ok(cfg.GEMINI_FALLBACK_URL.includes('gemini-3.6-flash'));
  assert.ok(cfg.GROQ_URL.includes('api.groq.com'));
  const aiSrc = (await import('node:fs')).readFileSync(new URL('../src/ai.js', import.meta.url), 'utf8');
  for (const dead of ['gemini-2.5-flash', 'thinkingmachines/inkling:free', 'GEMINI_FALLBACK_URL_2']) assert.ok(!aiSrc.includes(dead), `dead reference still in ai.js: ${dead}`);
  assert.ok(!aiSrc.includes('@cf/qwen/qwen3.8-27b'), 'v6.1.32: known-timeout Workers AI out of the critical path');
  assert.ok(aiSrc.includes('llama-3.3-70b-versatile'), 'Groq step present');
  assert.ok(aiSrc.includes('nvidia/nemotron-3-ultra-550b-a55b:free') && aiSrc.includes('google/gemma-4-31b-it:free') && aiSrc.includes('90000'), 'OR steps + global deadline present');
  assert.ok(aiSrc.includes('geminiGeoBlockedUntil'), 'geo-block memo present');
});

test('v6.1.5 rich mode: panel toggle exists, sendRich honors rich_mode=off, legacy AI has a rich builder', async () => {
  const { getAdminInline } = await import('../src/telegram.js');
  const { sendRich } = await import('../src/telegram.js');
  const { buildRichAIAnalysis } = await import('../src/rich.js');
  const kbOff = JSON.stringify(getAdminInline('normal', 'neutral', 'true', 'en', 'off'));
  assert.ok(kbOff.includes('admin:rich_toggle') && kbOff.includes('Rich: ❌ Off'));
  const kbOn = JSON.stringify(getAdminInline('normal', 'neutral', 'true', 'en', 'on'));
  assert.ok(kbOn.includes('Rich: ✅ On'));

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); return { ok: true, json: async () => ({ ok: true, result: {} }), text: async () => '' }; };
  try {
    const envOff = { TELEGRAM_BOT_TOKEN: 'x', ALERTS_KV: { get: async (k) => (k === 'cfg:rich_mode' ? 'off' : null), put: async () => {}, delete: async () => {} } };
    await sendRich(envOff, '-100', '<h2>rich</h2>', 'classic text', null, 'en');
    assert.ok(calls.some((u) => u.includes('sendMessage')) && !calls.some((u) => u.includes('sendRichMessage')), 'off → classic sendMessage');
    calls.length = 0;
    const envOn = { TELEGRAM_BOT_TOKEN: 'x', ALERTS_KV: { get: async () => null, put: async () => {}, delete: async () => {} } };
    await sendRich(envOn, '-100', '<h2>rich</h2>', 'classic text', null, 'en');
    assert.ok(calls.some((u) => u.includes('sendRichMessage')), 'on → sendRichMessage');
  } finally { globalThis.fetch = realFetch; }

  const today = { date: '2026-11-03', mode: 'Normal', btcPrice: 100000, btcChange: 1.5, ethPrice: 3000, ethChange: -0.5, solPrice: 200, solChange: 2.5, totalMarketCap: 3e12, totalVolume: 1e11, btcDominance: 59.9, fearGreed: 37, futures: null };
  const ai = { text: '<b>Market Overview</b>\nCalm market.\n\n<b>Conclusion</b>\nStay patient.\n\n---PERSIAN---\n• بازار آرام است\n⚠️ This analysis is not financial advice.', source: 'Gemini' };
  const rich = buildRichAIAnalysis(ai, today, { state: 'FEAR', intensity: 55, emoji: '😨', color: '🟠' }, 'en');
  assert.ok(rich.includes('<h3>Market Overview</h3>') && rich.includes('<table') && rich.includes('خلاصه بازار') && rich.includes('blockquote expandable') && !rich.includes('---PERSIAN---'));
});

const AI_OK = '<b>Market Overview</b>\nBitcoin is holding above its key support while breadth slowly improves across large caps and traders wait for confirmation.\n\n<b>Bullish Factors</b>\nSpot demand is steady and funding stays neutral, which leaves room for a squeeze higher if resistance breaks cleanly.\n\n<b>Conclusion</b>\nStay patient and let price confirm the move before adding risk.\n\n---PERSIAN---\n• بازار در وضعیت انتظار است و بیت‌کوین بالای حمایت کلیدی باقی مانده است.\n⚠️ This analysis is not financial advice.';
const AI_MD = '**Market Overview**\nBitcoin is holding above its key support while breadth slowly improves across large caps and traders wait for confirmation.\n\n## Bullish Factors\nSpot demand is steady and funding stays neutral, which leaves room for a squeeze higher if resistance breaks cleanly.\n\nConclusion\nStay patient and let price confirm the move before adding risk.\n\n---PERSIAN---\n• بازار در وضعیت انتظار است و بیت‌کوین بالای حمایت کلیدی باقی مانده است.\n⚠️ This analysis is not financial advice.';
const kvStub = () => { const m = new Map(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; };

test('v6.1.6 validator judges content, not markup dialect', async () => {
  assert.equal(isValidAIResponse(AI_OK), true);
  assert.equal(isValidAIResponse(AI_MD), true); // **bold** + ## heading + bare Conclusion line
});

test('v6.1.18 chain: Gemini direct answers first - Google API is the primary', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  let aiRuns = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage')) return geminiRes(AI_OK);
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', AI: { run: async () => { aiRuns++; return { response: AI_OK }; } } };
    const r = await getAIAnalysis(env, 'test prompt');
    assert.ok(r && r.source === 'Gemini', JSON.stringify(r));
    assert.equal(aiRuns, 0, 'Workers AI must not be reached when Gemini answers');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.32 chain: emergency OpenRouter when Gemini has no key, Workers AI never runs', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  let aiRuns = 0;
  globalThis.fetch = async () => httpRes(200, { choices: [{ message: { content: AI_OK }, finish_reason: 'stop' }] });
  try {
    const env = { ALERTS_KV: kvStub(), OPENROUTER_API_KEY: 'o', AI: { run: async () => { aiRuns++; return { response: AI_OK }; } } };
    const r = await getAIAnalysis(env, 'test prompt');
    assert.ok(r && r.source === 'Nemotron');
    assert.equal(aiRuns, 0);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.6 chain: OpenRouter array-part content is extracted (was: empty response)', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage')) return httpRes(503, 'capacity');
    if (u.includes('openrouter')) return httpRes(200, { choices: [{ message: { content: [{ type: 'text', text: AI_OK }] }, finish_reason: 'stop' }] });
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'test prompt');
    assert.ok(r && r.source.toLowerCase().includes('nemotron'), JSON.stringify(r));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.6 chain: Groq answers when its secret exists', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage')) return httpRes(503, 'capacity');
    if (u.includes('groq.com')) return httpRes(200, { choices: [{ message: { content: AI_OK }, finish_reason: 'stop' }] });
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', GROQ_API_KEY: 'gk' };
    const r = await getAIAnalysis(env, 'test prompt');
    assert.ok(r && r.source === 'Groq', JSON.stringify(r));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.6 chain: a Gemini geo-block skips the remaining Gemini steps', async () => {
  const { getAIAnalysis, getLastAIFailureReasons, __resetGeminiGeoBlock } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('generativelanguage')) return httpRes(400, '{"error":{"code":400,"message":"User location is not supported for use with the API"}}');
    if (u.includes('openrouter')) return httpRes(200, { choices: [{ message: { content: 'short' }, finish_reason: 'stop' }] });
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'test prompt');
    assert.equal(r, null);
    assert.ok(seen.some((u) => u.includes('gemini-3.5-flash-lite')));
    assert.ok(!seen.some((u) => u.includes('gemini-3.6-flash')), '3.6 must be skipped after a geo-block');
    assert.ok(getLastAIFailureReasons().join(' ').includes('geo-blocked'));
  } finally { globalThis.fetch = realFetch; __resetGeminiGeoBlock(); }
});

test('v6.1.17 raw guard: a 62-char Nemotron stub falls through to Gemma instead of stopping the chain', async () => {
  const { getAIAnalysis, getLastAIFailureReasons } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  const called = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('openrouter')) {
      const model = JSON.parse(options.body).model;
      called.push(model);
      if (model.includes('nemotron')) return httpRes(200, { choices: [{ message: { content: 'x'.repeat(62) }, finish_reason: 'stop' }] });
      return httpRes(200, { choices: [{ message: { content: AI_OK }, finish_reason: 'stop' }] });
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'test prompt', { raw: true });
    assert.ok(r && r.source === 'Gemma', JSON.stringify(r));
    assert.equal(r.text, AI_OK);
    assert.ok(called.some((m) => m.includes('nemotron')) && called.some((m) => m.includes('gemma')));
    assert.ok(!called.some((m) => m === 'openrouter/free'), 'chain must stop at Gemma');
    assert.ok(getLastAIFailureReasons().join(' ').includes('too short (62 chars)'));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.17 rotation: skipSources skips the provider that produced the rejected draft', async () => {
  const { getAIAnalysis, getLastAIFailureReasons } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  const called = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('openrouter')) {
      called.push(JSON.parse(options.body).model);
      return httpRes(200, { choices: [{ message: { content: AI_OK }, finish_reason: 'stop' }] });
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'test prompt', { raw: true, skipSources: ['nvidia/nemotron-3-ultra-550b-a55b'] });
    assert.ok(r && r.source === 'Gemma', JSON.stringify(r));
    assert.ok(!called.some((m) => m.includes('nemotron')), 'Nemotron must be skipped');
    assert.ok(getLastAIFailureReasons().join(' ').includes('skipped (produced the rejected draft)'));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.7 dispatch: flagship fires on the cron scheduled time, not the wall clock after the slow price send', async () => {
  const { tehranParts, cronDispatch } = await import('../src/senders.js');
  // 2026-11-11 21:00 Tehran = 17:30 UTC (the missed tick).
  const tick = Date.UTC(2026, 10, 11, 17, 30, 0);
  assert.equal(tehranParts(tick).hm, '21:00');
  assert.ok(cronDispatch(tehranParts(tick)).includes('flagship'));
  // One minute later the old code (tehranParts() = Date.now()) would skip it.
  assert.equal(tehranParts(Date.UTC(2026, 10, 11, 17, 31, 0)).hm, '21:01');
  assert.ok(!cronDispatch(tehranParts(Date.UTC(2026, 10, 11, 17, 31, 0))).includes('flagship'));
  // handleCron must pass the event's scheduled time into the dispatch.
  const idxSrc = (await import('node:fs')).readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.ok(idxSrc.includes('event.scheduledTime'), 'handleCron must read event.scheduledTime');
  assert.ok(idxSrc.includes('cronDispatch(tehranParts(tickTs))'), 'dispatch must use the scheduled tick');
});

test('v6.1.8 shared state: price/brief/flagship with a prebuilt state make ZERO data-API fetches', async () => {
  const { sendChannelPrice, sendChannelMorningBrief, sendChannelFlagship } = await import('../src/senders.js');
  const dataHosts = ['coingecko', 'coinmarketcap', 'binance', 'deribit', 'mempool.space', 'llama.fi', 'showmytrades.com', 'cointelegraph', 'decrypt', 'coindesk', 'alternative.me'];
  const tg = [];
  const dataCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '' }; }
    if (dataHosts.some((h) => u.includes(h))) { dataCalls.push(u); return { ok: false, status: 503, json: async () => ({}), text: async () => 'down' }; }
    return { ok: false, status: 503, json: async () => ({}), text: async () => 'ai down' }; // Gemini / OpenRouter fail fast
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: 999, ALERTS_KV: kvStub() };
    await sendChannelPrice(env, v6State());
    assert.ok(tg.some((b) => String(b.chat_id) === '-100123' && b.rich_message), 'price posted rich');
    await sendChannelMorningBrief(env, v6State());
    assert.ok(tg.filter((b) => String(b.chat_id) === '-100123').length >= 2, 'brief posted');
    await sendChannelFlagship(env, v6State());
    const notify = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notify && notify.text.includes('Flagship analysis failed validation'), 'flagship AI failure notifies admin instead of dying silently');
    assert.equal(dataCalls.length, 0, `shared state must skip data fetches, got: ${dataCalls.join(', ')}`);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.9 normalizeTickTs: seconds epoch and ISO strings dispatch like ms epoch', async () => {
  const { normalizeTickTs, tehranParts, cronDispatch } = await import('../src/senders.js');
  const ms = Date.parse('2026-11-12T17:30:00Z');
  assert.equal(tehranParts(normalizeTickTs(ms)).hm, '21:00');
  assert.deepEqual(cronDispatch(tehranParts(normalizeTickTs(ms / 1000))), ['flagship'], 'seconds epoch must not silently skip');
  assert.deepEqual(cronDispatch(tehranParts(normalizeTickTs('2026-11-12T17:30:00Z'))), ['flagship'], 'ISO string must dispatch');
  assert.deepEqual(cronDispatch(tehranParts(normalizeTickTs(String(ms / 1000)))), ['flagship'], 'numeric seconds string must dispatch');
  const garbage = normalizeTickTs('not-a-date');
  assert.ok(Number.isFinite(garbage) && Math.abs(garbage - Date.now()) < 60000, 'garbage falls back to wall clock');
});

// Number-free flagship draft (module scope so the v6.1.9/v6.1.10 stubs share it):
// passes validateFlagship against ANY state — grounding checks numbers only.
const pvCopyDraft = `===VERDICT===\nBitcoin is range-bound and quiet, with no single driver dominating the session.\n===OVERVIEW===\nThe market drifted sideways through the session with low volatility and thin conviction on either side.\nTraders are waiting for the next catalyst rather than chasing price.\n===DRIVERS===\n1. Quiet spot flows — participation stayed light across the majors\n2. Calm leverage — funding stayed muted and liquidations were minimal\n3. Steady structure — price held its recent range without a decisive break\n===SCENARIOS===\n===SCENARIO:BASE===\nLean: FLAT\nLevel: NONE\nSide: NONE\nText: While the range holds, sideways drift continues and dips keep attracting patient bids.\n===SCENARIO:BULL===\nLean: UP\nLevel: NONE\nSide: NONE\nText: A decisive break above the range high would invite momentum buyers back in.\n===SCENARIO:BEAR===\nLean: DOWN\nLevel: NONE\nSide: NONE\nText: A decisive break below the range low would open the door to a deeper correction.\n===WATCH===\nThe next scheduled macro release is the event to watch for a volatility pickup.\n===INVALIDATION===\nA daily close far outside the recent range invalidates this calm read.\n===PERSIAN===\nحکم: بیت‌کوین در محدوده نوسان می‌کند و بازار آرام و خنثی است\nسطوح: حمایت و مقاومت محدوده اخیر سطوح کلیدی امروزند\nسناریو: سناریوی پایه ادامه نوسان در همین محدوده است\nمراقبت: داده‌های کلان پیش رو مهم‌ترین رویداد است`;

test('v6.1.9 loud dispatch: a throw inside the flagship job notifies the admin', async () => {
  const worker = (await import('../src/index.js')).default;
  const { BINANCE_MAP } = await import('../src/config.js');
  // Number-free draft: passes validateFlagship against ANY state (grounding
  // checks numbers only), so the failure below is the send, not validation.
  // (flagshipDraft is defined at module scope below the v6.1.8 tests)
  const tg = [];
  const tickers = Object.values(BINANCE_MAP).map((sym, i) => ({ symbol: sym, lastPrice: String(100 + i), priceChangePercent: '0.5', quoteVolume: '500000000', openPrice: '100' }));
  const klines = Array.from({ length: 168 }, (_, i) => [1700000000000 + i * 3600000, '78000', '78500', '77500', '78200', '10', 0, 0, 0, 0, 0, 0]);
  const RSS = `<?xml version="1.0"?><rss><channel><item><title>Bitcoin holds steady</title><link>https://example.com/a</link><pubDate>Wed, 12 Nov 2026 17:00:00 GMT</pubDate></item></channel></rss>`;
  const realFetch = globalThis.fetch;
  let pricePosted = false;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      const b = JSON.parse(options.body || '{}');
      if (String(b.chat_id) === '999') { tg.push(b); return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '' }; }
      if (b.rich_message && !pricePosted) { pricePosted = true; tg.push(b); return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '' }; }
      throw new Error('telegram boom'); // every later channel send fails (rich AND classic fallback)
    }
    if (u.includes('coingecko.com')) return { ok: false, status: 429, json: async () => ({}), text: async () => '429' };
    if (u.includes('api.binance.com') && u.includes('ticker/24hr')) return { ok: true, status: 200, json: async () => tickers, text: async () => '' };
    if (u.includes('api.binance.com') && u.includes('klines')) return { ok: true, status: 200, json: async () => klines, text: async () => '' };
    if (u.includes('api.binance.com')) return { ok: true, status: 200, json: async () => [], text: async () => '' };
    if (u.includes('alternative.me')) return { ok: true, status: 200, json: async () => ({ data: [{ value: '60', value_classification: 'Greed' }] }), text: async () => '' };
    if (u.includes('generativelanguage.googleapis.com')) return { ok: false, status: 400, json: async () => ({}), text: async () => '{"error":{"code":400,"message":"User location is not supported"}}' };
    if (u.includes('openrouter.ai')) return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: pvCopyDraft }, finish_reason: 'stop' }] }), text: async () => '' };
    if (u.includes('coindesk') || u.includes('cointelegraph') || u.includes('decrypt')) return { ok: true, status: 200, json: async () => ({}), text: async () => RSS };
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  try {
    const store = new Map();
    const env = { TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: 999, GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', COINGECKO_API_KEY: 'cg', ALERTS_KV: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, list: async () => ({ keys: [] }) } };
    let done;
    const ctx = { waitUntil: (p) => { done = p; } };
    await worker.scheduled({ cron: '*/30 * * * *', scheduledTime: Date.parse('2026-11-12T17:30:00Z') }, env, ctx);
    await done;
    assert.ok(pricePosted, 'price snapshot must land first');
    // v6.1.19: the sticker attempt fires its own skip notice first, so find
    // the dispatch-failure notice by its text, not just by admin chat id.
    const notify = tg.find((b) => String(b.chat_id) === '999' && b.text.includes('[CRON] flagship failed'));
    assert.ok(notify, 'dispatch throw must notify the admin, not die in console.error');
    assert.ok(notify.text.includes('21:00'), 'notify names the tick');
  } finally { globalThis.fetch = realFetch; }
});

// ── v6.1.10: PV-COPY RULE — manual sends also land in the admin PV ──
// Shared stub: Telegram calls recorded (with the message_id each returned),
// data/AI routes mirror the v6.1.9 replay (CoinGecko 429, Binance fallback,
// Gemini geo-400, OpenRouter returns the number-free flagship draft).
function installPvStub(tg) {
  const tickers = Object.values(BINANCE_MAP).map((sym, i) => ({ symbol: sym, lastPrice: String(100 + i), priceChangePercent: '0.5', quoteVolume: '500000000', openPrice: '100' }));
  const klines = Array.from({ length: 168 }, (_, i) => [1700000000000 + i * 3600000, '78000', '78500', '77500', '78200', '10', 0, 0, 0, 0, 0, 0]);
  const RSS = `<?xml version="1.0"?><rss><channel><item><title>Bitcoin holds steady</title><link>https://example.com/a</link><pubDate>Wed, 12 Nov 2026 17:00:00 GMT</pubDate></item></channel></rss>`;
  let msgId = 100;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      const method = u.split('/').pop();
      const b = JSON.parse(options.body || '{}');
      const res = { ok: true, result: { message_id: ++msgId } };
      tg.push({ method, ...b, _returnedId: res.result.message_id });
      return { ok: true, status: 200, json: async () => res, text: async () => '' };
    }
    if (u.includes('coingecko.com')) return { ok: false, status: 429, json: async () => ({}), text: async () => '429' };
    if (u.includes('api.binance.com') && u.includes('ticker/24hr')) return { ok: true, status: 200, json: async () => tickers, text: async () => '' };
    if (u.includes('api.binance.com') && u.includes('klines')) return { ok: true, status: 200, json: async () => klines, text: async () => '' };
    if (u.includes('api.binance.com')) return { ok: true, status: 200, json: async () => [], text: async () => '' };
    if (u.includes('alternative.me')) return { ok: true, status: 200, json: async () => ({ data: [{ value: '60', value_classification: 'Greed' }] }), text: async () => '' };
    if (u.includes('generativelanguage.googleapis.com')) return { ok: false, status: 400, json: async () => ({}), text: async () => '{"error":{"code":400,"message":"User location is not supported"}}' };
    if (u.includes('openrouter.ai')) return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: pvCopyDraft }, finish_reason: 'stop' }] }), text: async () => '' };
    if (u.includes('coindesk') || u.includes('cointelegraph') || u.includes('decrypt')) return { ok: true, status: 200, json: async () => ({}), text: async () => RSS };
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  return () => { globalThis.fetch = realFetch; };
}

test('v6.1.10 PV copy: manual /sendflagship also delivers the channel post to the admin PV', async () => {
  const worker = (await import('../src/index.js')).default;
  const tg = [];
  const restore = installPvStub(tg);
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'cg', ALERTS_KV: makeKVStub() };
    const update = { update_id: 1, message: { message_id: 1, chat: { id: 999 }, from: { id: 999 }, text: '/sendflagship' } };
    let done; const res = await worker.fetch(new Request('https://worker/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update) }), env, { waitUntil: (p) => { done = p; } }); await done;
    assert.equal(res.status, 200);
    const channelPost = tg.find((b) => b.method === 'sendRichMessage' && String(b.chat_id) === '-100123');
    assert.ok(channelPost, 'flagship must post to the channel');
    const copy = tg.find((b) => b.method === 'copyMessage');
    assert.ok(copy, 'manual send must copy the post to the admin PV');
    assert.equal(String(copy.chat_id), '999');
    assert.equal(String(copy.from_chat_id), '-100123');
    assert.equal(copy.message_id, channelPost._returnedId, 'copy must reference the channel message just sent');
    assert.ok(tg.some((b) => b.method === 'sendMessage' && String(b.chat_id) === '999' && b.text.includes('✅ Done!')), 'Done confirmation still sent');
  } finally { restore(); }
});

test('v6.1.10 PV copy: the cron flagship does NOT copy to the admin PV', async () => {
  const worker = (await import('../src/index.js')).default;
  const tg = [];
  const restore = installPvStub(tg);
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'cg', ALERTS_KV: makeKVStub() };
    let done;
    const ctx = { waitUntil: (p) => { done = p; } };
    await worker.scheduled({ cron: '*/30 * * * *', scheduledTime: Date.parse('2026-11-12T17:30:00Z') }, env, ctx);
    await done;
    const channelPosts = tg.filter((b) => b.method === 'sendRichMessage' && String(b.chat_id) === '-100123');
    assert.ok(channelPosts.length >= 2, 'price + flagship must both post on the cron tick');
    assert.ok(!tg.some((b) => b.method === 'copyMessage'), 'cron sends must never copy to PV');
  } finally { restore(); }
});

test('v6.1.10 PV copy: copyToAdmin never throws when the copy fails', async () => {
  const { copyToAdmin } = await import('../src/telegram.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('telegram down'); };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999' };
    await copyToAdmin(env, { result: { message_id: 777 } });
    await copyToAdmin(env, null);
    await copyToAdmin(env, 'dedup-skipped');
    await copyToAdmin(env, [{ result: { message_id: 1 } }, { result: {} }]);
  } finally { globalThis.fetch = realFetch; }
});

// ── v6.1.11: CPU diet (free-plan 10ms cron budget) ────────────────
test('v6.1.11 CPU diet: getDefi fetches TVL only, no stablecoins payload', async () => {
  const { buildMarketState, computeRegime } = await import('../src/state.js');
  const coins = senderCoins();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); return httpRes(200, stateDataRoute(url, coins)); };
  try {
    const s = await buildMarketState({ COINGECKO_API_KEY: 'cg', ALERTS_KV: makeKVStub() });
    assert.ok(!seen.some((u) => u.includes('stablecoins.llama.fi')), 'stablecoins payload must not be fetched');
    assert.ok(seen.some((u) => u.includes('api.llama.fi/v2/chains')), 'chains TVL still fetched');
    assert.equal(typeof s.defi.tvl, 'number');
    assert.equal(s.defi.stableSupply, null);
    assert.equal(s.defi.stableDelta7dPct, null);
    const r = computeRegime(s);
    assert.ok(['RISK_ON', 'RISK_OFF', 'RANGE', 'CAPITULATION', 'EUPHORIA', 'SQUEEZE_RISK'].includes(r.label), r.label);
    assert.equal(typeof r.score, 'number');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.11 CPU diet: AI prompt omits the stablecoin segment when it is null (no literal null)', async () => {
  const { stateDigest } = await import('../src/ai.js');
  const s = {
    prices: [
      { id: 'bitcoin', current_price: 78000, price_change_percentage_24h: 1.5, price_change_percentage_7d_in_currency: -2, price_change_percentage_30d_in_currency: -5, total_volume: 1e9, market_cap: 1.5e12 },
      { id: 'ethereum', current_price: 2500, price_change_percentage_24h: -1, price_change_percentage_7d_in_currency: 3, price_change_percentage_30d_in_currency: 0, total_volume: 5e8, market_cap: 3e11 },
    ],
    regime: { label: 'RANGE', score: 52, reasons: ['BTC 7d -2.0%'] },
    global: { btcDominance: 60.04, marketCap: 2.6e12, volume24h: 5e10 },
    fearGreed: { now: 37, yday: 30 },
    derivatives: { fundingBtc: 0.01, fundingEth: 0.01, fundingSol: 0.01, oiUsd: 1e10, oiDeltaPct: 1, dvol: 40 },
    onchain: null, defi: { tvl: 150e9, stableSupply: null, stableDelta7dPct: null },
    macro: null, news: [],
    _levels: { h24: 78500, l24: 77200, h7: 81500, l7: 76800 },
  };
  const d = stateDigest(s);
  assert.ok(d.includes('DeFi TVL $150.00B'), 'TVL still in the prompt');
  assert.ok(!d.includes('null'), 'no literal null may reach the AI prompt');
  // v6.1.24 (RC1+RC3): the digest prints rounded figures only — the model
  // used to copy raw floats ($1929621320598.61, -9.91412%) verbatim — and
  // the 24h/7d range bounds the validator already accepts.
  // v6.1.28 (RC5): percentages are 1-decimal, like the rich table — the
  // 2-decimal form (-27.15%) was copied verbatim into the analysis prose.
  assert.ok(d.includes('BTC $78,000 (24h +1.5%, 7d -2.0%)'), 'BTC line rounded');
  assert.ok(d.includes('Range 24h: $77,200 – $78,500 · Range 7d: $76,800 – $81,500'), 'range bounds printed for the model');
  assert.ok(d.includes('Market cap $2.60T'), 'market cap rounded');
  assert.ok(!/\$\d{10,}/.test(d), 'no raw 10+ digit figure may reach the prompt');
});

test('v6.1.11 CPU diet: sendRich builds the classic fallback only when rich fails', async () => {
  const { sendRich } = await import('../src/telegram.js');
  const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: makeKVStub() };
  const realFetch = globalThis.fetch;
  let built = 0;
  const fallback = () => { built++; return 'CLASSIC'; };
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), text: async () => '' };
    throw new Error('unexpected fetch');
  };
  try {
    await sendRich(env, '-100123', '<b>rich</b>', fallback);
    assert.equal(built, 0, 'classic fallback must not be built when rich succeeds');
  } finally { globalThis.fetch = realFetch; }
  let classicSent = null;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('sendRichMessage')) return { ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: unsupported rich markup parse error' }), text: async () => 'bad' };
    if (u.includes('sendMessage')) { classicSent = JSON.parse(options.body); return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => '' }; }
    throw new Error('unexpected fetch ' + u);
  };
  try {
    built = 0;
    await sendRich(env, '-100123', '<b>rich</b>', fallback);
    assert.equal(built, 1, 'classic fallback built exactly once on rich failure');
    assert.ok(classicSent && classicSent.text === 'CLASSIC', 'classic text sent as the fallback');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.11 CPU diet: watcher reuses the shared state macro without re-fetching the calendar', async () => {
  const { checkMacroEvents } = await import('../src/senders.js');
  const eventTs = Date.now() + 30 * 60000;
  const shared = { macro: { today: [{ title: 'CPI YoY', country: 'USD', impact: 'High', ts: eventTs, forecast: '3.1', previous: '3.0', actual: '' }], ahead: [], nextHighImpact: null } };
  const tg = [];
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    throw new Error('no non-telegram fetch expected: ' + u);
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: makeKVStub() };
    await checkMacroEvents(env, shared);
    assert.ok(!fetched.some((u) => u.includes('showmytrades.com')), 'calendar must not be re-fetched when shared state carries it');
    assert.equal(tg.length, 2, 'watch post + poll from shared state');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.11 CPU diet: fmt.price cached formatters match toLocaleString output', () => {
  for (const n of [0, 0.00012345, 0.05, 0.5, 1, 9.99, 999.99, 1000, 123456, 78000, 1234567.89]) {
    const expected = !n ? '0.00'
      : n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 })
      : n >= 1 ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : n >= 0.01 ? n.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })
      : n.toLocaleString('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 8 });
    assert.equal(fmt.price(n), expected, `fmt.price(${n})`);
  }
});

test('v6.1.12 flagship truncation: a draft cut off at the token cap notifies with the cause and keeps the rejected draft', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const orBodies = [];
  // The production 13:00 failure shape: head valid, tail (INVALIDATION +
  // PERSIAN) cut off — the draft the model returns when it hits max_tokens.
  const truncDraft = flagshipE2EDraft.split('===INVALIDATION===')[0].trim();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // Gemini is geo-blocked in production AND in this process (an earlier
    // test memos the block for 30 min), so the chain reaches OpenRouter —
    // exactly the flagship's real production path.
    if (u.includes('generativelanguage.googleapis.com')) return httpRes(400, {});
    if (u.includes('openrouter.ai')) { orBodies.push(JSON.parse(options.body)); return httpRes(200, { choices: [{ message: { content: truncDraft }, finish_reason: 'length' }] }); }
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'cg', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    assert.ok(!tg.some((b) => String(b.chat_id) === '-100123'), 'no channel post on rejected draft');
    const notify = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notify, 'admin got the failure notice');
    const txt = JSON.stringify(notify);
    assert.ok(txt.includes('Flagship analysis failed validation'), 'notice names the failure');
    assert.ok(txt.includes('missing section PERSIAN'), 'notice lists the missing tail section');
    assert.ok(txt.includes('truncated'), 'notice names the truncation cause');
    assert.ok(txt.includes(`rejected draft: ${truncDraft.length} chars`), 'notice carries the draft length');
    const rej = JSON.parse(await kv.get('flagship:lastRejected'));
    assert.ok(rej && rej.errors.includes('missing section PERSIAN'), 'rejected draft kept in KV with its errors');
    assert.equal(rej.draft, truncDraft, 'full rejected draft kept for inspection');
    assert.ok(orBodies.length >= 1, 'OpenRouter was asked (initial + retry)');
    assert.ok(orBodies.every((b) => b.max_tokens === 8192), 'flagship asks for 8192 output tokens');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.13 grounding: a faithful 2-significant-figure rounding of a big value passes, a far value fails', async () => {
  const { validateGrounded } = await import('../src/ai.js');
  const coin = (market_cap) => ({ id: 'x', current_price: 100, price_change_percentage_24h: 1, price_change_percentage_7d_in_currency: 2, price_change_percentage_30d_in_currency: 3, total_volume: 5e6, market_cap });
  // The 21:00 shape: draft cited $1.6B, true value $1.6234B — a faithful rounding.
  assert.ok(validateGrounded('Market cap $1.6B', { prices: [coin(1623400000)] }).ok);
  // Same citation against a $1.71B truth is NOT a faithful rounding — still rejected.
  const bad = validateGrounded('Market cap $1.6B', { prices: [coin(1710000000)] });
  assert.equal(bad.ok, false);
  assert.ok(bad.bad.includes(1600000000));
  // A wild invention stays rejected: $1.6B against a $85.5B TVL-only state.
  const wild = validateGrounded('TVL $1.6B', { prices: [], defi: { tvl: 8.55e10 } });
  assert.equal(wild.ok, false);
  assert.ok(wild.bad.includes(1600000000));
});

test('v6.1.13 grounding: a figure from a shown headline is grounded', async () => {
  const { validateGrounded } = await import('../src/ai.js');
  const s = { prices: [], news: [{ title: 'ETF inflows hit $1.6B', src: 'X' }] };
  assert.ok(validateGrounded('ETF inflows hit $1.6B', s).ok);
  assert.equal(validateGrounded('ETF inflows hit $2.4B', s).ok, false);
});

test('v6.1.14 dispatch: trending/volume/daily fire at their approved hours', async () => {
  const { cronDispatch } = await import('../src/senders.js');
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '10:30' }), ['trending']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '16:30' }), ['trending']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '22:30' }), ['trending']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '12:00' }), ['volume']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '18:00' }), ['volume']);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '23:30' }), ['daily']);
  // Nothing else moved: the old jobs still fire only at their own hours.
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '11:30' }), []);
  assert.deepEqual(cronDispatch({ weekday: 'Mon', hm: '23:00' }), []);
});

test('v6.1.14 futures: no Binance data notifies the admin instead of staying silent', async () => {
  const { sendChannelFutures } = await import('../src/senders.js');
  const { __resetCgDerivCache } = await import('../src/data.js');
  __resetCgDerivCache(); // the derivatives cache is shared across tests — an earlier test's rows would defeat this test's empty mock
  const tg = [];
  const realFetch = globalThis.fetch;
  // v6.1.25: CoinGecko /derivatives returns no rows: getBinanceFutures
  // yields all-null fields, so hasData is false (the 2026-11-13 bundle failure).
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('api.coingecko.com/api/v3/derivatives')) return httpRes(200, []);
    return httpRes(200, {});
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: makeKVStub() };
    await sendChannelFutures(env);
    const notice = tg.find((b) => b.chat_id === '999');
    assert.ok(notice, 'admin must be notified when futures has no data');
    assert.ok(notice.text.includes('Futures skipped'), 'notice names the skipped product');
    assert.ok(!tg.some((b) => b.chat_id === '-100123'), 'nothing is posted to the channel');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.14 sticker: skipped sticker returns its status and the bundle notifies', async () => {
  const { sendChannelSticker } = await import('../src/telegram.js');
  // v6.1.20: no KV at all — the lookup + fallback run anyway (the old
  // early-return made a worker without the ALERTS_KV binding skip every
  // sticker with 'no file_id', exactly what the 19:30 bundle hit).
  const tgNoKv = [];
  const realFetchNoKv = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tgNoKv.push(JSON.parse(options.body)); return tgOkRes; }
    return httpRes(200, {});
  };
  try {
    const { FALLBACK_STICKER_FILE_ID } = await import('../src/config.js');
    assert.equal(await sendChannelSticker({ TELEGRAM_CHANNEL_ID: '-100123', TELEGRAM_BOT_TOKEN: 'tok' }), 'sent');
    assert.ok(tgNoKv.some((b) => b.sticker === FALLBACK_STICKER_FILE_ID), 'no-KV worker must still send the verified fallback file_id');
  } finally { globalThis.fetch = realFetchNoKv; }
  // Cached file_id + Telegram OK: the sticker sends.
  const tg = [];
  const seenUrls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { seenUrls.push(u); tg.push(JSON.parse(options.body)); return tgOkRes; }
    return httpRes(200, {});
  };
  try {
    const env = { TELEGRAM_CHANNEL_ID: '-100123', TELEGRAM_BOT_TOKEN: 'tok', ALERTS_KV: makeKVStub({ 'sticker:file_id': 'FILE123' }) };
    assert.equal(await sendChannelSticker(env), 'sent');
    assert.ok(seenUrls.some((u) => u.endsWith('/sendSticker')), 'must call sendSticker');
    assert.ok(tg.some((b) => b.sticker === 'FILE123'), 'must send the cached file_id');
  } finally { globalThis.fetch = realFetch; }
  // v6.1.19: the sticker rides inside the AI senders, not the bundle —
  // the notice lives there now, and the bundle owns no sticker block.
  const sendersSrc = (await import('node:fs')).readFileSync(new URL('../src/senders.js', import.meta.url), 'utf8');
  assert.ok(sendersSrc.includes('sendStickerBeforeAnalysis'), 'AI senders must call the sticker helper');
  assert.ok(sendersSrc.includes('Sticker skipped before AI analysis'), 'a skipped sticker must notify the admin');
  const idxSrc = (await import('node:fs')).readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.ok(!idxSrc.includes('[BUNDLE] Sticker skipped'), 'the bundle no longer owns the sticker notice');
});

test('v6.1.14 trending: no trending data notifies the admin instead of staying silent', async () => {
  const { sendChannelTrending } = await import('../src/senders.js');
  const tg = [];
  const realFetch = globalThis.fetch;
  // CoinGecko returns JSON null: getTrendingCG yields null, no CMC key, so
  // getTrending returns null (the CG-429-day path from the v6.1.14 replay).
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('coingecko.com')) return httpRes(200, null);
    return httpRes(200, {});
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: makeKVStub() };
    await sendChannelTrending(env);
    const notice = tg.find((b) => b.chat_id === '999');
    assert.ok(notice, 'admin must be notified when trending has no data');
    assert.ok(notice.text.includes('Trending skipped'), 'notice names the skipped product');
    assert.ok(!tg.some((b) => b.chat_id === '-100123'), 'nothing is posted to the channel');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.15 sticker: empty set skips with a reason, failed fetch returns the error', async () => {
  const { sendChannelSticker } = await import('../src/telegram.js');
  const realFetch = globalThis.fetch;
  // Empty set: getStickerSet succeeds but lists no stickers. v6.1.16: the
  // verified fallback file_id is used instead, so the sticker sends.
  const tg = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    return httpRes(200, {});
  };
  try {
    const { FALLBACK_STICKER_FILE_ID } = await import('../src/config.js');
    const env = { TELEGRAM_CHANNEL_ID: '-100123', TELEGRAM_BOT_TOKEN: 'tok', ALERTS_KV: makeKVStub() };
    assert.equal(await sendChannelSticker(env), 'sent');
    assert.ok(tg.some((b) => b.sticker === FALLBACK_STICKER_FILE_ID), 'must send the verified fallback file_id');
  } finally { globalThis.fetch = realFetch; }
  // Failed lookup: the verified fallback still sends.
  globalThis.fetch = async (url) => {
    if (String(url).includes('getStickerSet')) return httpRes(200, { ok: false, error_code: 400, description: 'Bad Request: STICKERSET_INVALID' });
    return tgOkRes;
  };
  try {
    const env = { TELEGRAM_CHANNEL_ID: '-100123', TELEGRAM_BOT_TOKEN: 'tok', ALERTS_KV: makeKVStub() };
    assert.equal(await sendChannelSticker(env), 'sent');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.20 sticker: lookup works without KV and the skip notice names the KV state', async () => {
  const { sendChannelSticker } = await import('../src/telegram.js');
  const realFetch = globalThis.fetch;
  // No KV + set HAS a sticker: the live file_id is used, and nothing
  // throws trying to cache it.
  const tg = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [{ file_id: 'LIVE123' }] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    return httpRes(200, {});
  };
  try {
    assert.equal(await sendChannelSticker({ TELEGRAM_CHANNEL_ID: '-100123', TELEGRAM_BOT_TOKEN: 'tok' }), 'sent');
    assert.ok(tg.some((b) => b.sticker === 'LIVE123'), 'must send the live first sticker even without KV');
  } finally { globalThis.fetch = realFetch; }
  // The skip notice must name the KV state so the next skip is
  // diagnosable from the PV alone.
  const sendersSrc = (await import('node:fs')).readFileSync(new URL('../src/senders.js', import.meta.url), 'utf8');
  assert.ok(sendersSrc.includes('KV binding: missing'), 'the sticker-skip notice must name a missing KV binding');
});

test('v6.1.21 wrangler: the KV and Workers AI bindings are declared', async () => {
  const toml = (await import('node:fs')).readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.ok(toml.includes('[[kv_namespaces]]') && toml.includes('binding = "ALERTS_KV"'), 'wrangler.toml must declare the ALERTS_KV binding (v6.1.20 saga: a missing binding fails silently)');
  assert.ok(toml.includes('[ai]') && toml.includes('binding = "AI"'), 'wrangler.toml must declare the Workers AI binding');
});

test('v6.1.19 model name: only the short family name is shown (Nemotron, Qwen, ChatGPT)', async () => {
  const { getShortModelName } = await import('../src/utils.js');
  assert.equal(getShortModelName('nvidia/nemotron-3-ultra-550b-a55b'), 'Nemotron');
  assert.equal(getShortModelName('nvidia/nemotron-3-ultra-550b-a55b:free'), 'Nemotron');
  assert.equal(getShortModelName('openrouter/free'), 'OpenRouter');
  assert.equal(getShortModelName('Workers AI'), 'Qwen');
  assert.equal(getShortModelName('Groq'), 'Llama');
  assert.equal(getShortModelName('Gemini 3.5 Flash-Lite'), 'Gemini');
  assert.equal(getShortModelName('openai/gpt-oss-120b'), 'ChatGPT');
  assert.equal(getShortModelName('google/gemma-3-27b-it'), 'Gemma');
  assert.equal(getShortModelName(undefined), 'AI');
});

test('v6.1.19 AI builders: the byline shows the short name, never the full model ID', async () => {
  const { buildRichAIAnalysis } = await import('../src/rich.js');
  const ai = { text: '<b>Market Overview</b> — Calm.\n---PERSIAN---\n<b>خلاصه بازار</b>\n• یک', source: 'nvidia/nemotron-3-ultra-550b-a55b' };
  const classic = await buildAIAnalysis(ai, todayFixture, null);
  assert.ok(classic.includes('Nemotron'), classic);
  assert.ok(!classic.includes('nvidia/nemotron'), 'full model ID must not leak into the post');
  const rich = buildRichAIAnalysis(ai, todayFixture, null);
  assert.ok(JSON.stringify(rich).includes('Nemotron'), 'rich byline shows Nemotron');
  assert.ok(!JSON.stringify(rich).includes('nvidia/nemotron'), 'rich byline must not leak the full ID');
  const wai = { ...ai, source: 'Workers AI' };
  const classicWai = await buildAIAnalysis(wai, todayFixture, null);
  assert.ok(classicWai.includes('Qwen'), classicWai);
  assert.ok(!classicWai.includes('Workers AI'), 'provider label must not leak into the post');
});

test('v6.1.19 flagship: the sticker is sent before the analysis post', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // OpenRouter, not Gemini: earlier tests memo the Gemini geo-block for
    // 30 min, so a Gemini draft would never arrive in this process.
    if (u.includes('openrouter')) return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'test', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    assert.ok(tg.length >= 2, 'sticker + post');
    assert.ok(tg[0].sticker, 'first Telegram call is the sticker');
    assert.equal(String(tg[0].chat_id), '-100123');
    assert.ok(JSON.stringify(tg.slice(1)).includes('orderly tape'), 'the analysis post follows the sticker');
    assert.ok(!tg.some((b) => String(b.chat_id) === '999'), 'no admin notify on success');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.19 sticker: a failed sticker never blocks the analysis, but the admin is told', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: false, error_code: 400, description: 'Bad Request: STICKERSET_INVALID' });
    if (u.includes('sendSticker')) return httpRes(200, { ok: false, error_code: 400, description: 'Bad Request: sticker rejected' });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // OpenRouter, not Gemini: earlier tests memo the Gemini geo-block for
    // 30 min, so a Gemini draft would never arrive in this process.
    if (u.includes('openrouter')) return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'test', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    assert.ok(JSON.stringify(tg).includes('orderly tape'), 'the analysis still posts when the sticker fails');
    const notice = tg.find((b) => String(b.chat_id) === '999');
    assert.ok(notice, 'admin is told about the skipped sticker');
    assert.ok(notice.text.includes('Sticker skipped before AI analysis'), notice.text);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.23 chain: an already-exhausted shared deadline returns null without calling any provider', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  let aiRuns = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('no HTTP expected'); };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', AI: { run: async () => { aiRuns++; return { response: 'x' }; } } };
    const r = await getAIAnalysis(env, 'test prompt', { deadline: Date.now() - 1000 });
    assert.equal(r, null);
    assert.equal(fetchCalls, 0, 'no provider is called once the shared budget is gone');
    assert.equal(aiRuns, 0, 'Workers AI is not run either');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.23 chain: an explicit future deadline still serves the chain normally', async () => {
  const { getAIAnalysis } = await import('../src/ai.js');
  const realFetch = globalThis.fetch;
  // Gemini cannot be used here: earlier tests memo its geo-block for 30 min
  // in this process, so Workers AI anchors instead — same as the v6.1.18
  // anchor test, plus the explicit deadline.
  globalThis.fetch = async () => httpRes(200, { choices: [{ message: { content: AI_OK }, finish_reason: 'stop' }] });
  try {
    const env = { ALERTS_KV: kvStub(), OPENROUTER_API_KEY: 'o', AI: { run: async () => ({ response: AI_OK }) } };
    const r = await getAIAnalysis(env, 'test prompt', { deadline: Date.now() + 120000 });
    assert.ok(r && r.source === 'Nemotron', JSON.stringify(r));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.23 flagship: attempt 1 rejection is recorded before the retry runs', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const events = [];
  const rejectedPuts = [];
  const origPut = kv.put.bind(kv);
  kv.put = async (k, v, o) => {
    if (k === 'flagship:lastRejected') { rejectedPuts.push(JSON.parse(v)); events.push('rejected-put'); }
    return origPut(k, v, o);
  };
  // The production 13:00 failure shape: head valid, tail (INVALIDATION +
  // PERSIAN) cut off — the draft the model returns when it hits max_tokens.
  const truncDraft = flagshipE2EDraft.split('===INVALIDATION===')[0].trim();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // Gemini is geo-blocked in production AND in this process (an earlier
    // test memos the block for 30 min), so the chain reaches OpenRouter.
    if (u.includes('generativelanguage.googleapis.com')) return httpRes(400, {});
    if (u.includes('openrouter.ai')) { events.push('or-call'); return httpRes(200, { choices: [{ message: { content: truncDraft }, finish_reason: 'length' }] }); }
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'test', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    assert.ok(!tg.some((b) => String(b.chat_id) === '-100123'), 'no channel post on rejected drafts');
    // Nov 21: the retry died with no trace because the rejection was only
    // recorded after it. The attempt-1 record must exist BEFORE the retry.
    assert.ok(rejectedPuts.length >= 2, 'rejection recorded for attempt 1 and again for attempt 2');
    assert.equal(rejectedPuts[0].attempt, 1, 'first record is the attempt-1 rejection');
    assert.equal(rejectedPuts[0].draft, truncDraft, 'attempt-1 record keeps the rejected draft');
    assert.ok(events.indexOf('rejected-put') < events.lastIndexOf('or-call'), 'attempt-1 record precedes the retry call');
    const rej = JSON.parse(await kv.get('flagship:lastRejected'));
    assert.equal(rej.attempt, 2, 'final record is the attempt-2 rejection');
    const notices = tg.filter((b) => String(b.chat_id) === '999' && String(b.text || '').includes('Flagship analysis failed validation'));
    assert.equal(notices.length, 1, 'exactly one failure notice — the early record sends none');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.23 flagship: a successful flagship writes the pre-send attempt record', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    // OpenRouter, not Gemini: earlier tests memo the Gemini geo-block for
    // 30 min, so a Gemini draft would never arrive in this process.
    if (u.includes('openrouter')) return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', OPENROUTER_API_KEY: 'or', COINGECKO_API_KEY: 'test', ALERTS_KV: kv };
    await sendChannelFlagship(env);
    assert.ok(JSON.stringify(tg.slice(1)).includes('orderly tape'), 'the analysis still posts');
    assert.ok(!tg.some((b) => String(b.chat_id) === '999'), 'no admin notify on success');
    const att = JSON.parse(await kv.get('flagship:lastAttempt'));
    assert.ok(att && att.ok === true, 'pre-send attempt record exists');
    assert.equal(att.attempt, 1, 'attempt 1 passed, so no retry ran');
    assert.equal(att.source, 'Nemotron', 'record names the serving provider');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.24 validator: bull and bear sharing one level is rejected (Dec 3 + Dec 4)', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = v6State();
  const sameLevel = flagshipDraft.replace('Level: 76800', 'Level: 81500');
  const v = validateFlagship(sameLevel, s);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('bull and bear levels must differ')), v.errors.join('; '));
});

test('v6.1.24 validator: the Persian typo «اتریش» is rejected (Dec 2 21:00)', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = v6State();
  const typo = flagshipDraft.replace('حکم: بیت‌کوین', 'حکم: اتریش بیت‌کوین');
  const v = validateFlagship(typo, s);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('اتریش')), v.errors.join('; '));
});

test('v6.1.24 prompt: range levels are grounded and printed for the model (RC1)', async () => {
  const { buildFlagshipPrompt, validateGrounded } = await import('../src/ai.js');
  const s = v6State();
  const p = buildFlagshipPrompt(s);
  assert.ok(p.includes('Range 24h: $77,200 – $78,500 · Range 7d: $76,800 – $81,500'), 'ranges in the DATA block');
  assert.ok(p.includes('one of the 24h/7d range bounds, never the current price'), 'Level instruction names the ranges, never the current price');
  assert.ok(validateGrounded('A break above the $78,500 24h high', s).ok, '24h high is grounded');
  assert.equal(validateGrounded('BTC will bounce from the $48,000 support zone', s).ok, false, 'the Dec 4 invented $48k still fails');
});

test('v6.1.24 digest: null derivatives render as —, never null', async () => {
  const { stateDigest } = await import('../src/ai.js');
  const s = v6State();
  s.derivatives = { fundingBtc: null, fundingEth: null, fundingSol: null, oiUsd: null, oiDeltaPct: null, dvol: null };
  s.onchain = null;
  delete s._levels;
  const d = stateDigest(s);
  assert.ok(!d.includes('null'), 'no literal null may reach the AI prompt');
  assert.ok(d.includes('Derivatives: funding BTC — / ETH — / SOL — · Open Interest — · DVOL —'), d);
  assert.ok(!d.includes('Range 24h'), 'no range line without levels');
});

test('v6.1.25 futures: fapi is never called — funding + OI come straight from CoinGecko /derivatives', async () => {
  const { getBinanceFutures, __resetCgDerivCache } = await import('../src/data.js');
  __resetCgDerivCache(); // fetch the mock rows for real, not an earlier test's cached rows
  const realFetch = globalThis.fetch;
  let fapiCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('fapi.binance.com')) { fapiCalls++; return httpRes(451, { code: 0, msg: 'Unavailable For Legal Reasons' }); }
    if (u.includes('api.coingecko.com/api/v3/derivatives')) return httpRes(200, cgDerivRows);
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    const btc = await getBinanceFutures('BTCUSDT', { COINGECKO_API_KEY: 'demo-key' });
    assert.ok(Math.abs(btc.fundingRate - 0.795) < 1e-9, `funding ${btc.fundingRate}`);
    assert.equal(btc.openInterest, 6304106634.15);
    assert.equal(btc.longShortRatio, null, 'L/S has no CoinGecko equivalent');
    const eth = await getBinanceFutures('ETHUSDT', { COINGECKO_API_KEY: 'demo-key' });
    assert.ok(Math.abs(eth.fundingRate - 0.47) < 1e-9, `funding ${eth.fundingRate}`);
    assert.equal(eth.openInterest, 4275519243.26);
    assert.equal(fapiCalls, 0, 'fapi.binance.com must never be fetched (Dec 4 21:00: 27 wasted subrequests killed the flagship AI step)');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.25 subrequests: a flagship tick with Deribit + macro dead stays far under the 50-subrequest cap', async () => {
  // Dec 4 21:00, live: Deribit ticker + DVOL both failed, macro failed, and
  // the state build had already spent ~48 subrequests before the flagship
  // AI step, so all 6 providers failed "Too many subrequests" and the slot
  // posted bundle-only. The fapi retry storm (27 fetches) was the load.
  const { buildMarketState } = await import('../src/state.js');
  const { __resetCgDerivCache } = await import('../src/data.js');
  __resetCgDerivCache(); // count the real CoinGecko fetch, not a cache hit from an earlier test
  const coins = senderCoins();
  const realFetch = globalThis.fetch;
  let fetches = 0;
  let fapiCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetches++;
    if (u.includes('fapi.binance.com')) { fapiCalls++; return httpRes(451, { code: 0, msg: 'Unavailable For Legal Reasons' }); }
    if (u.includes('deribit.com') || u.includes('mempool.space')) throw new Error('dead source');
    if (u.includes('showmytrades.com')) throw new Error('macro dead');
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const s = await buildMarketState({ COINGECKO_API_KEY: 'demo-key' });
    assert.equal(fapiCalls, 0, 'no fapi fetch at all on the tick');
    assert.ok(fetches <= 25, `state build must leave headroom for the AI chain: ${fetches} fetches`);
    assert.ok(Math.abs(s.derivatives.fundingBtc - 0.795) < 1e-9, `funding still comes from CoinGecko: ${s.derivatives.fundingBtc}`);
    assert.equal(s.derivatives.oiUsd, 6304106634.15, 'Deribit dead → OI falls back to CoinGecko /derivatives (v6.1.28)');
    assert.equal(s.macro, null, 'macro dead → null, not a crash');
    assert.equal(s.prices.length, 32);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.30 deribit: dead DVOL falls back to realized vol, OI from CoinGecko', async () => {
  const { buildMarketState } = await import('../src/state.js');
  const coins = senderCoins();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('deribit.com/api/v2/public/ticker')) return httpRes(200, { result: { open_interest: 919989780 } });
    if (u.includes('get_volatility_index_data')) throw new Error('dvol dead');
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const s = await buildMarketState({ COINGECKO_API_KEY: 'x', ALERTS_KV: kvStub() }, null);
    // v6.1.30: no Deribit ticker call at all — OI is the CoinGecko row,
    // and DVOL falls back to 7d realized vol from the sparkline (RV7d).
    assert.equal(s.derivatives.oiUsd, 6304106634.15, 'OI from CoinGecko /derivatives');
    assert.equal(typeof s.derivatives.dvol, 'number', 'volatility column filled, not a crash');
    assert.equal(s.derivatives.dvolKind, 'RV7d', 'labelled realized vol, never fake DVOL');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.24 dedup: a falsy result does not stamp, a truthy one does', async () => {
  const { dedupSend, DEDUP_SKIPPED } = await import('../src/store.js');
  const kv = makeKVStub();
  const env = { ALERTS_KV: kv };
  let runs = 0;
  const failing = async () => { runs++; return undefined; };
  await dedupSend(env, 'flagship', failing);
  await dedupSend(env, 'flagship', failing);
  assert.equal(runs, 2, 'a failed flagship must not block an immediate manual retry');
  const succeeding = async () => { runs++; return { result: { message_id: 1 } }; };
  await dedupSend(env, 'flagship', succeeding);
  assert.equal(await dedupSend(env, 'flagship', succeeding), DEDUP_SKIPPED, 'a real send still locks for 10 min');
  assert.equal(runs, 3);
});

test('v6.1.26 flagship: the retry still runs when attempt 1 returns nothing (invalid draft, no completion)', async () => {
  // The Dec 4 13:00 shape (truncated draft) is now repaired in place by
  // the v6.1.26 completion path, so it no longer reaches the retry — see
  // the v6.1.26 E2E test below. The retry now runs only when attempt 1's
  // whole chain returns nothing: here Nemotron returns a COMPLETE draft
  // with a bad BASE lean (invalid, not truncated → no completion), and the
  // Gemma/free fallbacks return garbage whose completion never validates.
  const { sendChannelFlagship } = await import('../src/senders.js');
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  let orCalls = 0;
  const invalidDraft = flagshipE2EDraft.replace('Lean: FLAT', 'Lean: SIDEWAYS');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('generativelanguage.googleapis.com')) return httpRes(400, {});
    if (u.includes('openrouter.ai')) {
      const body = JSON.parse(options.body);
      const content = body.messages[0].content;
      // A completion call never produces a valid draft in this scenario.
      if (content.includes('CUT-OFF')) return httpRes(200, { choices: [{ message: { content: 'x'.repeat(150) }, finish_reason: 'stop' }] });
      orCalls++;
      if (body.model.includes('nemotron')) {
        // Attempt 1: invalid draft; attempt 2: the full valid draft.
        return httpRes(200, { choices: [{ message: { content: orCalls === 1 ? invalidDraft : flagshipE2EDraft }, finish_reason: 'stop' }] });
      }
      return httpRes(200, { choices: [{ message: { content: 'x'.repeat(150) }, finish_reason: 'stop' }] });
    }
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: kv, GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', COINGECKO_API_KEY: 'test' };
    await sendChannelFlagship(env);
    assert.ok(orCalls >= 2, 'the retry actually ran');
    assert.ok(JSON.stringify(tg.slice(1)).includes('orderly tape'), 'the retry draft posts to the channel');
    const att = JSON.parse(await kv.get('flagship:lastAttempt'));
    assert.ok(att && att.ok === true, 'attempt record is success');
    assert.equal(att.attempt, 2, 'the post came from attempt 2');
    const rej = JSON.parse(await kv.get('flagship:lastRejected'));
    assert.ok(rej && rej.attempt === 1, 'the attempt-1 rejection record survives');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.26 chain: a truncated Gemini draft is completed in place instead of burning the attempt', async () => {
  // Dec 5 13:00, live: Gemini returned a 700-char flagship draft cut
  // mid-sentence ("The Fear and") and raw mode accepted it as chain
  // success, so the chain stopped and the attempt died on validation.
  // With a caller validator the chain completes the draft with the same
  // provider and returns the joined, valid text.
  const { getAIAnalysis, validateFlagship, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock(); // the geo-block test's memo is module-level; a clean slate for Gemini here
  const s = v6State();
  const validateDraft = (text) => {
    const v = validateFlagship(text, s);
    const truncated = !text.includes('===PERSIAN===') && !v.errors.some((e) => e.includes('ungrounded') || e.includes('typo'));
    return { ok: v.ok, truncated, errors: v.errors };
  };
  const partial = flagshipDraft.split('===SCENARIOS===')[0].trim();
  const tail = flagshipDraft.slice(flagshipDraft.indexOf('===SCENARIOS==='));
  assert.ok(!validateDraft(partial).ok && validateDraft(partial).truncated, 'the fixture partial must read as truncated');
  const realFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('generativelanguage')) {
      geminiCalls++;
      const body = JSON.parse(options.body).contents[0].parts[0].text;
      return geminiRes(body.includes('CUT-OFF') ? tail : partial);
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'test prompt', { raw: true, validateDraft });
    assert.ok(r && r.source === 'Gemini', JSON.stringify(r));
    assert.ok(validateFlagship(r.text, s).ok, 'the joined draft must validate');
    assert.ok(r.text.includes('===PERSIAN==='), 'the tail sections must be present');
    assert.equal(geminiCalls, 2, 'initial draft + one completion, then the chain stops');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.26 flagship: Gemini 503 + Workers AI timeout + truncated Nemotron draft still posts (Dec 5 13:00 shape)', async () => {
  // Dec 5 13:00, live: attempt 1 was Gemini 503 → Workers AI 15s timeout →
  // Nemotron draft (rejected, errors lost); attempt 2 was Gemini's 700-char
  // draft cut mid-sentence, which raw mode accepted as chain success and
  // the attempt died on validation. With in-chain validation the truncated
  // Nemotron draft is completed in place and the slot posts from attempt 1.
  const { sendChannelFlagship } = await import('../src/senders.js');
  const { getLastAIFailureReasons, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock(); // the geo-block test's memo is module-level; a clean slate for Gemini here
  const coins = senderCoins();
  const kv = makeKVStub();
  const tg = [];
  const cutAt = '57.5% with price';
  const partial = flagshipE2EDraft.split(cutAt)[0];
  const tail = cutAt + flagshipE2EDraft.split(cutAt)[1];
  let orCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('getStickerSet')) return httpRes(200, { ok: true, result: { name: 'TradeAgentIVstickers', stickers: [] } });
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('generativelanguage.googleapis.com')) return httpRes(503, 'capacity');
    if (u.includes('openrouter.ai')) {
      orCalls++;
      const content = JSON.parse(options.body).messages[0].content;
      return httpRes(200, { choices: [{ message: { content: content.includes('CUT-OFF') ? tail : partial }, finish_reason: 'stop' }] });
    }
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: kv, GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', COINGECKO_API_KEY: 'test', AI: { run: async () => { throw new Error('Timeout after 15000ms'); } } };
    await sendChannelFlagship(env);
    assert.ok(orCalls >= 2, 'Nemotron initial draft + completion');
    assert.ok(JSON.stringify(tg.filter((b) => String(b.chat_id) === '-100123')).includes('orderly tape'), 'the completed draft posts to the channel');
    assert.ok(!tg.some((b) => String(b.chat_id) === '999'), 'no admin failure notify');
    const att = JSON.parse(await kv.get('flagship:lastAttempt'));
    assert.ok(att && att.ok === true, 'attempt record is success');
    assert.equal(att.attempt, 1, 'the post came from attempt 1 — no retry needed');
    const reasons = getLastAIFailureReasons().join(' ');
    assert.ok(reasons.includes('503') && !reasons.includes('workers-ai'), 'Gemini retries stay in diagnostics; Workers AI never runs');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.27 F&G: CoinGecko /global field is used with zero extra fetches when the caller passes globalData', async () => {
  // Dec 5, owner-approved: F&G switches from Alternative.me to CoinGecko
  // /global (fear_and_greed_index, live on the free endpoint — verified
  // Dec 5: value 15, extreme_fear). The field rides in the /global
  // response the tick already fetches, so no fetch happens here at all.
  const { getFearGreed } = await import('../src/data.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no fetch expected — the field rides in the passed /global response'); };
  try {
    const kv = makeKVStub();
    const env = { ALERTS_KV: kv, COINGECKO_API_KEY: 'demo-key' };
    const globalData = { data: { total_market_cap: { usd: 3e12 }, market_cap_percentage: { btc: 57.5 }, fear_and_greed_index: { value: 15, sentiment: 'extreme_fear' }, updated_at: 1764931200 } };
    const f = await getFearGreed(env, globalData);
    assert.ok(f?.data?.[0], 'a today row is returned');
    assert.equal(f.data[0].value, '15');
    assert.equal(f.data[0].value_classification, 'Extreme Fear');
    assert.equal(f.data[0].timestamp, 1764931200);
    assert.equal(f.data.length, 1, 'no yesterday row on a cold cache');
    const cached = JSON.parse(await kv.get('fng:today'));
    assert.equal(cached.value, 15, "today's value is cached for tomorrow");
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.27 F&G: yesterday comes from the KV cache and rolls only once per day', async () => {
  const { getFearGreed } = await import('../src/data.js');
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const kv = makeKVStub({ 'fng:today': JSON.stringify({ value: 55, date: yesterday }) });
  const env = { ALERTS_KV: kv, COINGECKO_API_KEY: 'demo-key' };
  const globalData = { data: { fear_and_greed_index: { value: 60, sentiment: 'greed' } } };
  const f = await getFearGreed(env, globalData);
  assert.equal(f.data[0].value, '60');
  assert.equal(f.data[1].value, '55', "yesterday's cached value is the second row");
  assert.equal(JSON.parse(await kv.get('fng:yday')).value, 55);
  assert.equal(JSON.parse(await kv.get('fng:today')).value, 60);
  // Same day again: no re-roll — yesterday stays 55, today stays 60.
  const f2 = await getFearGreed(env, globalData);
  assert.equal(f2.data[1].value, '55');
  assert.equal(JSON.parse(await kv.get('fng:today')).value, 60);
});

test('v6.1.27 F&G: no CoinGecko field anywhere falls back to Alternative.me in the same shape', async () => {
  const { getFearGreed } = await import('../src/data.js');
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('api.coingecko.com/api/v3/global')) return httpRes(200, { data: { total_market_cap: { usd: 3e12 }, market_cap_percentage: { btc: 57.5 } } });
    if (u.includes('alternative.me')) return httpRes(200, { data: [{ value: '60', value_classification: 'Greed', timestamp: 1764931200 }, { value: '55', value_classification: 'Greed', timestamp: 1764844800 }] });
    throw new Error('unexpected ' + u);
  };
  try {
    const f = await getFearGreed({ ALERTS_KV: makeKVStub(), COINGECKO_API_KEY: 'demo-key' });
    assert.equal(f.data[0].value, '60');
    assert.equal(f.data[1].value, '55');
    assert.ok(seen.some((u) => u.includes('alternative.me')), 'fallback was actually used');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.27 F&G: CoinGecko sentiment snake_case maps to Title Case, unknown maps to Neutral', async () => {
  const { getFearGreed } = await import('../src/data.js');
  const env = { ALERTS_KV: makeKVStub() };
  const cases = [['extreme_greed', 'Extreme Greed'], ['greed', 'Greed'], ['neutral', 'Neutral'], ['fear', 'Fear'], ['extreme_fear', 'Extreme Fear'], ['weird', 'Neutral']];
  for (const [sentiment, expected] of cases) {
    const f = await getFearGreed(env, { data: { fear_and_greed_index: { value: 50, sentiment } } });
    assert.equal(f.data[0].value_classification, expected, sentiment);
  }
});

test('v6.1.27 F&G post: the channel post shows the CoinGecko value and the cached yesterday', async () => {
  const { sendChannelFng } = await import('../src/senders.js');
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const kv = makeKVStub({ 'fng:today': JSON.stringify({ value: 9, date: yesterday }) });
  const tg = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tg.push(JSON.parse(options.body)); return tgOkRes; }
    if (u.includes('api.coingecko.com/api/v3/global')) return httpRes(200, { data: { fear_and_greed_index: { value: 15, sentiment: 'extreme_fear' }, updated_at: 1764931200 } });
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHANNEL_ID: '-100123', ADMIN_ID: '999', ALERTS_KV: kv, COINGECKO_API_KEY: 'demo-key' };
    await sendChannelFng(env);
    const post = tg.find((b) => String(b.chat_id) === '-100123');
    assert.ok(post, 'F&G post sent to the channel');
    const txt = JSON.stringify(post);
    assert.ok(txt.includes('15/100'), 'CoinGecko value, not Alternative.me');
    assert.ok(txt.includes('Extreme Fear'), 'CoinGecko classification');
    assert.ok(txt.includes('Yesterday: 9/100'), 'cached yesterday shown');
    assert.ok(!txt.includes('unavailable'), 'no unavailable fallback text');
  } finally { globalThis.fetch = realFetch; }
});

// ── v6.1.28 — flagship content: the Dec 5 21:00 analysis covered 0 of 8
// benchmarks (no liquidations, ETF, Metaplanet, Nvidia/OpenAI, payrolls,
// quantum) and set BASE to the current price. Measured causes: the prompt
// never asked for news (the Headlines line was inert), the RSS filter
// missed the stories (no openai/margin/leverag keywords; one topic cluster
// crowded the list), Deribit OI was null while CoinGecko OI sat unused,
// and the digest printed 2-decimal percentages the model copied.
test('v6.1.28 flagship: a draft covering none of the shown headlines is rejected; one naming a headline event passes', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = v6State();
  s.news = [
    { title: 'Ripple CEO Says 2028 No Longer Soon Enough for Quantum-Safe XRP', src: 'Decrypt', ts: Date.now(), impact: 'normal' },
    { title: 'Binance announces post-quantum upgrade for blockchain security', src: 'CoinTelegraph', ts: Date.now(), impact: 'normal' },
    { title: 'From Bitcoin to Zcash: How Crypto Projects Are Moving to Go Quantum-Safe', src: 'Decrypt', ts: Date.now(), impact: 'normal' },
    { title: 'If an AI Helps Hack Your Company, Who Pays? Big Companies Don’t Really Know', src: 'Decrypt', ts: Date.now(), impact: 'high' },
  ];
  const v = validateFlagship(flagshipDraft, s);
  assert.equal(v.ok, false);
  // v6.1.30: >=4 topic words shown → TWO drivers must name headline events.
  assert.ok(v.errors.some((e) => e.includes('at least two drivers must name headline events')), v.errors.join('; '));
  const oneNews = flagshipDraft.replace(
    '2. Calm leverage — funding is 0.01% and DVOL is 38.5, with Deribit open interest at $650M (up 1.2%)',
    '2. Post-quantum rush — Binance announces a post-quantum upgrade while Fear & Greed sits at 60',
  );
  assert.equal(validateFlagship(oneNews, s).ok, false, 'one news driver is no longer enough');
  const withNews = oneNews.replace(
    '1. Stablecoin outflows — supply is $298.7B, down 1.39% in 7 days, so sideline money is shrinking',
    '1. Ripple quantum deadline — XRP quantum-safe push lands while supply is $298.7B, down 1.39% in 7 days',
  );
  const v2 = validateFlagship(withNews, s);
  assert.ok(v2.ok, v2.errors.join('; '));
});

test('v6.1.28 flagship: a scenario level at the current price is rejected; a range-bound level passes', async () => {
  const { validateFlagship } = await import('../src/ai.js');
  const s = v6State();
  const atPrice = flagshipDraft.replace('Lean: FLAT\nLevel: NONE\nSide: NONE', 'Lean: DOWN\nLevel: 77910\nSide: BELOW');
  const v = validateFlagship(atPrice, s);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('BASE: level must be a range bound')), v.errors.join('; '));
  const atBound = flagshipDraft.replace('Lean: FLAT\nLevel: NONE\nSide: NONE', 'Lean: DOWN\nLevel: 77200\nSide: BELOW');
  const v2 = validateFlagship(atBound, s);
  assert.ok(v2.ok, v2.errors.join('; '));
});

test('v6.1.28 flagship prompt: the news-driver requirement and the range-bound Level rule are in the prompt (EN + FA)', async () => {
  const { buildFlagshipPrompt } = await import('../src/ai.js');
  const s = v6State();
  const en = buildFlagshipPrompt(s);
  assert.ok(en.includes('At least TWO of the three drivers MUST be distinct news events from the Headlines line'), 'drivers must cite news');
  assert.ok(en.includes("Lead with the day's most important news event from the Headlines line"), 'overview leads with news');
  assert.ok(en.includes('one of the 24h/7d range bounds, never the current price'), 'Level is a range bound');
  assert.ok(en.includes('Cite every number EXACTLY as printed in the DATA'), 'no added precision');
  const fa = buildFlagshipPrompt(s, 'fa');
  assert.ok(fa.includes('At least TWO of the three drivers MUST be distinct news events from the Headlines line'), 'FA drivers must cite news');
  assert.ok(fa.includes('one of the 24h/7d range bounds, never the current price'), 'FA Level is a range bound');
});

test('v6.1.28 news: one topic cluster cannot crowd out the day — cap 2 per topic, widened keywords, entities decoded', async () => {
  const { buildMarketState } = await import('../src/state.js');
  const coins = senderCoins();
  const item = (title, hh) => { const [h,m=0]=String(hh).split(':').map(Number); return `<item><title>${title}</title><pubDate>${new Date(Date.now()-((24-h)*60-m)*60000).toUTCString()}</pubDate></item>`; };
  const rssCT = `<rss><channel>${item('From Bitcoin to Zcash: How Crypto Projects Are Moving to Go Quantum-Safe', '20')}${item('Bitcoin defends $50K as stocks ignore US jobs miss over Nvidia woes', '19:30')}${item('Why Metaplanet might sell Bitcoin to buy back its stock', '12')}</channel></rss>`;
  const rssDecrypt = `<rss><channel>${item('Ethereum\u0027s next post-quantum test puts 65,536 validators on the clock', '19')}${item('Quantum security scare aside, don\u0027t forget the dollar and U.S. payrolls data', '18')}${item('Trump Media transfers $25M to cover margin call on Bitcoin-backed loan: Report', '11')}${item('Cathie Wood&#39;s ARK Buys $37 Million in Crypto Stocks, Bitcoin ETF as Market Crashes', '09')}</channel></rss>`;
  const rssCD = `<rss><channel>${item('Bitcoin falls below $42,000, leaving leveraged traders and bitcoin-backed borrowers exposed', '10:30')}${item('OpenAI revenue said to fall short of target, sparking global AI selloff', '10')}</channel></rss>`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('cointelegraph.com/rss')) return { ok: true, status: 200, json: async () => ({}), text: async () => rssCT };
    if (u.includes('decrypt.co/feed')) return { ok: true, status: 200, json: async () => ({}), text: async () => rssDecrypt };
    if (u.includes('coindesk.com/arc/outboundfeeds/rss')) return { ok: true, status: 200, json: async () => ({}), text: async () => rssCD };
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const s = await buildMarketState({ COINGECKO_API_KEY: 'test' });
    const titles = (s.news || []).map((n) => n.title);
    assert.equal(titles.filter((t) => /quantum/i.test(t)).length, 2, 'quantum cluster capped at 2 (third telling dropped)');
    assert.ok(titles.some((t) => t.includes('Metaplanet')), 'Metaplanet survives the crowd-out');
    assert.ok(titles.some((t) => t.includes('margin call')), 'Trump Media margin call kept (new keyword)');
    assert.ok(titles.some((t) => t.includes('leveraged traders')), 'leveraged-trader liquidation story kept (new keyword)');
    assert.ok(titles.some((t) => t.includes('OpenAI')), 'OpenAI revenue miss kept (new keyword)');
    assert.ok(titles.some((t) => t.includes("Cathie Wood's ARK")), 'HTML entity decoded');
    assert.ok(!titles.some((t) => t.includes('&#39;')), 'no raw entities reach the prompt');
    assert.ok(titles.length <= 12, 'kept list bounded');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.28 digest: one-decimal percentages like the rich table, and the OI label carries no dead venue', async () => {
  const { stateDigest } = await import('../src/ai.js');
  const d = stateDigest(v6State());
  assert.ok(d.includes('(24h -0.2%, 7d -3.1%)'), 'BTC line prints 1 decimal: ' + d.split('\n')[1]);
  assert.ok(!d.includes('-0.20%') && !d.includes('-3.10%'), 'no 2-decimal percentages for the model to copy');
  assert.ok(d.includes('Open Interest $650.00M'), 'OI label is venue-neutral');
  assert.ok(!d.includes('Deribit OI'), 'no Deribit claim when the value may come from CoinGecko');
});

test('v6.1.28 news topics: the keyword that kept a headline, and every word it matches', async () => {
  const { newsTopic, newsTopics } = await import('../src/state.js');
  assert.equal(newsTopic('Why Metaplanet might sell Bitcoin to buy back its stock'), 'metaplanet');
  assert.equal(newsTopic('OpenAI revenue said to fall short of target, sparking global AI selloff'), 'openai');
  assert.equal(newsTopic('Trump Media transfers $25M to cover margin call on Bitcoin-backed loan: Report'), 'margin');
  assert.equal(newsTopic('Bitcoin holds steady ahead of PMI'), null, 'no topic word → no topic');
  assert.equal(newsTopic('Kraken parent Payward clears key hurdle to become U.S. crypto trust bank'), null, "'war' inside Payward is not a topic");
  assert.deepEqual(newsTopics('US economy loses 6,000 jobs in November ahead of Fed rate decision'), ['fed', 'rate', 'job']);
  assert.deepEqual(newsTopics('Binance announces post-quantum upgrade for blockchain security'), ['binance', 'quantum']);
});

// ── v6.1.30 Round 6: OI '$$', DVOL/stablecoins '—', thin benchmarks,
// chain exhaustion (Dec 8/9/10 + Dec 11 13:00 attempt 1).
test('v6.1.30 rich flagship: OI carries one $, RV labelled, stablecoins numeric', async () => {
  const { buildRichFlagship } = await import('../src/rich.js');
  const { parseFlagship } = await import('../src/ai.js');
  const s = v6State();
  s.derivatives.oiUsd = 5.39e9;
  s.derivatives.dvol = 68.4; s.derivatives.dvolKind = 'RV7d';
  const h = buildRichFlagship(s, parseFlagship(flagshipDraft));
  assert.ok(h.includes('$5.39B') && !h.includes('$$'), 'single $ on OI');
  assert.ok(h.includes('Realized vol 7d') && h.includes('68.4'), 'RV filled and labelled');
  assert.ok(h.includes('-1.39%'), 'stablecoins 7d numeric');
});

test('v6.1.30 state: stablecoin 7d from USDT+USDC market_caps, realizedVol math', async () => {
  const { buildMarketState, realizedVol } = await import('../src/state.js');
  assert.equal(realizedVol(Array(10).fill(100)), null, 'too few points');
  const flat = realizedVol(Array.from({ length: 168 }, () => 100));
  assert.ok(Math.abs(flat) < 1e-9, 'flat series → 0 vol');
  const coins = senderCoins();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/coins/tether/market_chart')) return httpRes(200, { prices: [[0, 1], [1, 1]], market_caps: [[0, 170e9], [1, 172e9]] });
    if (u.includes('/coins/usd-coin/market_chart')) return httpRes(200, { prices: [[0, 1], [1, 1]], market_caps: [[0, 70e9], [1, 69e9]] });
    return httpRes(200, stateDataRoute(u, coins));
  };
  try {
    const s = await buildMarketState({ COINGECKO_API_KEY: 'test' });
    assert.equal(s.defi.stableSupply, 241e9);
    assert.ok(Math.abs(s.defi.stableDelta7dPct - (241 / 240 - 1) * 100) < 1e-9, `delta ${s.defi.stableDelta7dPct}`);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.30 chain: Gemini 503 + Nemotron down still reaches Gemma in ONE attempt', async () => {
  const { getAIAnalysis, getLastAIFailedSources, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock();
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('generativelanguage.googleapis.com')) { calls.push('gemini'); return httpRes(503, { error: { code: 503, message: 'high demand' } }); }
    if (u.includes('openrouter.ai')) {
      const model = JSON.parse(options.body).model;
      calls.push(model);
      if (model.includes('nemotron')) return httpRes(503, { error: { message: 'down' } });
      return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
    const r = await getAIAnalysis(env, 'prompt', { raw: true, deadline: Date.now() + 60000, geminiWaitsMs: [1, 1] });
    assert.ok(r && r.source === 'Gemma', JSON.stringify(r && r.source));
    assert.deepEqual(calls.filter((c) => c !== 'gemini').length, 2, 'Nemotron then Gemma both tried');
    const failed = getLastAIFailedSources();
    assert.ok(failed.includes('Gemini') && failed.includes('Nemotron'), failed.join(','));
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.31 chain: a Nemotron body that stalls after headers is cut at its cap, Gemma still runs', async () => {
  const { getAIAnalysis, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('generativelanguage.googleapis.com')) return httpRes(503, { error: { code: 503, message: 'high demand' } });
    if (u.includes('openrouter.ai')) {
      const model = JSON.parse(options.body).model;
      if (model.includes('nemotron')) {
        // Headers arrive, body stalls until the request signal aborts —
        // the Dec 11 21:00 attempt-1 shape.
        const signal = options.signal;
        return { ok: true, status: 200, text: async () => '',
          json: async () => { await new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })); } };
      }
      return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
    const t0 = Date.now();
    const r = await getAIAnalysis(env, 'prompt', { raw: true, deadline: Date.now() + 9000, geminiWaitsMs: [1, 1] });
    assert.ok(r && r.source === 'Gemma', JSON.stringify(r && r.source));
    assert.ok(Date.now() - t0 < 8000, 'chain did not burn the whole deadline on the stalled body');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.32 Gemini-first: 503 retries Google, invalid drafts get exact repair, fallback is last', async () => {
  const { getAIAnalysis, validateFlagship, getLastAIFailureReasons, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock();
  const s = v6State();
  const validateDraft = (text) => { const v = validateFlagship(text, s); return { ok: v.ok, truncated: false, errors: v.errors, ...(v.text ? { text: v.text } : {}) }; };
  const realFetch = globalThis.fetch;
  const run = async (handler, opts = {}) => {
    const calls = []; let aiRuns = 0;
    globalThis.fetch = async (url, options = {}) => handler(String(url), options, calls);
    const env = { ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', AI: { run: async () => { aiRuns++; return { response: AI_OK }; } } };
    const r = await getAIAnalysis(env, 'prompt', { raw: true, validateDraft, deadline: Date.now() + 60000, geminiWaitsMs: [1, 1], ...opts });
    return { r, calls, aiRuns };
  };
  try {
    // 503 then success: no external provider, no Workers AI.
    let n = 0;
    let x = await run((u, o, calls) => { calls.push(u); if (u.includes('generativelanguage')) return ++n === 1 ? httpRes(503, { error: { message: 'high demand' } }) : geminiRes(flagshipDraft); throw new Error('fallback reached'); });
    assert.equal(x.r.source, 'Gemini'); assert.equal(x.aiRuns, 0); assert.ok(getLastAIFailureReasons()[0].includes('#1'));
    // Missing سناریو, then a repair carrying the exact validator error.
    const missing = flagshipDraft.split('\n').filter((l) => !l.startsWith('سناریو:')).join('\n'); n = 0; let repair = '';
    x = await run((u, o) => { n++; if (n === 2) repair = JSON.parse(o.body).contents[0].parts[0].text; return geminiRes(n === 1 ? missing : flagshipDraft); });
    assert.equal(x.r.source, 'Gemini'); assert.ok(repair.includes('persian summary missing field سناریو') && repair.includes('REJECTED RESPONSE'));
    // Too-short/no-Persian and ungrounded drafts are repaired, never accepted as-is.
    n = 0;
    x = await run(() => geminiRes(++n === 1 ? 'x'.repeat(68) : flagshipDraft));
    assert.equal(x.r.source, 'Gemini');
    // v6.1.45: ungrounded-only draft — figure deleted deterministically on
    // the first call, no repair round burned (Dec 25/26 repairs repeated it).
    const bad = flagshipDraft.replace('ISM Manufacturing PMI lands today;', 'ISM Manufacturing PMI lands today near invented $64,250 support;'); n = 0;
    x = await run(() => geminiRes(++n === 1 ? bad : flagshipDraft));
    assert.equal(x.r.source, 'Gemini'); assert.equal(n, 1); assert.ok(!x.r.text.includes('64,250'), x.r.text);
    // Persistent ungrounded output is scrubbed the same way, never shipped raw.
    x = await run((u) => u.includes('generativelanguage') ? geminiRes(bad) : httpRes(503, { error: { message: 'down' } }));
    assert.ok(x.r && !x.r.text.includes('64,250'));
    // Emergency OpenRouter only after Flash-Lite retries + Gemini 3.6.
    const order = [];
    x = await run((u, o) => {
      if (u.includes('gemini-3.5')) { order.push('lite'); return httpRes(503, { error: { message: 'high demand' } }); }
      if (u.includes('gemini-3.6')) { order.push('3.6'); return httpRes(503, { error: { message: 'high demand' } }); }
      order.push('or'); return httpRes(200, { choices: [{ message: { content: flagshipDraft }, finish_reason: 'stop' }] });
    });
    assert.deepEqual(order, ['lite', 'lite', '3.6', 'or']); assert.equal(x.aiRuns, 0);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.32 Gemini body stall is cut by its step signal and reserve still serves fallback', async () => {
  const { getAIAnalysis, __resetGeminiGeoBlock } = await import('../src/ai.js');
  __resetGeminiGeoBlock();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('generativelanguage')) {
      const signal = options.signal;
      return { ok: true, status: 200, text: async () => '', json: async () => { await new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })); } };
    }
    return httpRes(200, { choices: [{ message: { content: flagshipE2EDraft }, finish_reason: 'stop' }] });
  };
  try {
    const t0 = Date.now();
    const r = await getAIAnalysis({ ALERTS_KV: kvStub(), GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' }, 'prompt', { raw: true, deadline: Date.now() + 6000, geminiWaitsMs: [1, 1] });
    assert.ok(r && r.source === 'Nemotron', JSON.stringify(r));
    assert.ok(Date.now() - t0 < 6500);
  } finally { globalThis.fetch = realFetch; }
});
