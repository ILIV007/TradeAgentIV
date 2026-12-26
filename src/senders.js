// TradeAgent IV — alert logic, market-data collection, channel senders.
import { COINS, ALERT_PRESETS, VERSION } from './config.js';
import { fmt, esc } from './utils.js';
import { getCoins, getGlobal, getTrending, getFearGreed, getTopGainersLosers, getMarketChart, getBinanceFutures, calculateEmotionState } from './data.js';
import { getAIAnalysis, getLastAIFailureReasons, getLastAIRateLimitedSources, getLastAIValidation, getLastAIRunDiagnostics, aiDiagnosticsDetails, buildAIPrompt, buildFlagshipPrompt, buildFlashPrompt, validateFlagship, validateGrounded, scrubUngrounded } from './ai.js';
import { buildPrice, buildVolume, buildDaily, buildTrending, buildFng, buildAIAnalysis, buildAlert, buildFutures, buildMovers, buildFlagshipClassic, buildBriefClassic, buildFlashClassic, buildWeeklyClassic, buildMacroCalendarClassic } from './posts.js';
import { sendMessage, sendRich, sendPoll, sendChannelStickerDetailed, tgMethod } from './telegram.js';
import { dedupSend, recordProductRun, DEDUP_SKIPPED, sendOutcome, getConfig, getSnapshot, storeSnapshot, getMarketState, putMarketState, kvGetJSON, kvPutJSON } from './store.js';
import { buildMarketState, getMacroEvents, sparkLevels } from './state.js';
import { buildRichSnapshot, buildRichMorningBrief, buildRichFlagship, buildRichAIAnalysis, buildRichEventFlash, buildRichMacroWatch, buildRichWeekly, buildRichMovers, buildRichMacroCalendar, tehranTime } from './rich.js';
import { L, footerClassic, regimeName, dateStr } from './i18n.js';
import { makeRunContext, childRun, formatAdminReport } from './reports.js';

async function getLang(env) { const l = await getConfig(env, 'lang', 'en'); return l === 'fa' ? 'fa' : 'en'; }
async function persistAIDiagnostics(env, run, outcome, diags) {
  const clean = d => d ? { ...d, validation: d.validation ? { errors: d.validation.errors, source: d.validation.source, truncated: d.validation.truncated } : null } : null;
  const list = (Array.isArray(diags) ? diags : [diags]).filter(Boolean).map(clean);
  if (list.length) try { await kvPutJSON(env, 'ai:lastDiagnostics', { ...list.at(-1), attempts: list, job: run.job, outcome, version: VERSION }, 30 * 86400); } catch {}
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 18. ALERTS KV & LOGIC
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function getAlertState(env, key) {
  if (!env.ALERTS_KV) return false;
  try {
    return (await env.ALERTS_KV.get(`alert:cfg:${key}`)) === '1';
  } catch (e) { return false; }
}

async function setAlertState(env, key, enabled) {
  if (!env.ALERTS_KV) return false;
  try {
    if (enabled) await env.ALERTS_KV.put(`alert:cfg:${key}`, '1');
    else await env.ALERTS_KV.delete(`alert:cfg:${key}`);
    return true;
  } catch (e) { console.error(`[KV] alert ${key} failed:`, e.message); return false; }
}

async function getAlertLast(env, key) {
  if (!env.ALERTS_KV) return null;
  try {
    return await env.ALERTS_KV.get(`alert:last:${key}`);
  } catch (e) { return null; }
}

async function setAlertLast(env, key, val) {
  if (!env.ALERTS_KV) return;
  try {
    await env.ALERTS_KV.put(`alert:last:${key}`, val);
  } catch (e) {}
}

async function clearAlertLast(env, key) {
  if (!env.ALERTS_KV) return;
  try {
    await env.ALERTS_KV.delete(`alert:last:${key}`);
  } catch (e) {}
}

async function getAllAlertStates(env) {
  const states = {};
  if (!env.ALERTS_KV) return states;
  const promises = [];
  for (const coinId of Object.keys(ALERT_PRESETS)) {
    promises.push(getAlertState(env, `${coinId}:above`).then(v => { states[`${coinId}:above`] = v; }));
    promises.push(getAlertState(env, `${coinId}:below`).then(v => { states[`${coinId}:below`] = v; }));
  }
  await Promise.all(promises);
  return states;
}

async function checkAlerts(env, coins) {
  if (!env.ALERTS_KV) return;
  const states = await getAllAlertStates(env);
  for (const c of coins) {
    const cfg = ALERT_PRESETS[c.id];
    if (!cfg || !Number.isFinite(c.price_change_percentage_24h)) continue;
    const ch = c.price_change_percentage_24h;
    for (const dir of ['above', 'below']) {
      const key = `${c.id}:${dir}`;
      if (!states[key]) continue;
      const last = await getAlertLast(env, key);
      let triggered = false;
      if (dir === 'above' && ch >= cfg.pct) triggered = true;
      if (dir === 'below' && ch <= -cfg.pct) triggered = true;

      if (triggered && last !== 'triggered') {
        try {
          await sendMessage(env, env.TELEGRAM_CHANNEL_ID, buildAlert(c.id, c.current_price, dir, ch, await getLang(env)));
          await setAlertLast(env, key, 'triggered');
        } catch (e) { console.error(`[ALERTS] ${key} failed, remaining alerts continue:`, e.message); }
      } else if (!triggered && last) {
        await clearAlertLast(env, key);
      }
    }
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 19. DATA COLLECTOR
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function collectMarketData(env) {
  const [{ source, data }, globalData, trending, gainersLosers] = await Promise.all([
    getCoins(env),
    getGlobal(env),
    getTrending(env),
    getTopGainersLosers(env).catch(e => { console.error('[COLLECT] Movers error:', e.message); return null; }),
  ]);
  // v6.1.27: F&G rides in the /global response already fetched above.
  const fear = await getFearGreed(env, globalData);

  const changes7d = {}, changes30d = {};
  if (env.COINGECKO_API_KEY) {
    const chartCoins = ['bitcoin', 'ethereum', 'solana'];
    await Promise.all(chartCoins.map(async (id) => {
      const c = data.find((x) => x.id === id);
      if (c?.price_change_percentage_7d_in_currency == null) changes7d[id] = await getMarketChart(id, 7, env);
      if (c?.price_change_percentage_30d_in_currency == null) changes30d[id] = await getMarketChart(id, 30, env);
    }));
  }

  const futures = {};
  if (env.ENABLE_FUTURES !== 'false') {
    for (const [id, sym] of Object.entries({ bitcoin: 'BTCUSDT', ethereum: 'ETHUSDT', solana: 'SOLUSDT' })) {
      futures[sym] = await getBinanceFutures(sym, env);
    }
  }

  const btc = data.find(c => c.id === 'bitcoin');
  const eth = data.find(c => c.id === 'ethereum');
  const sol = data.find(c => c.id === 'solana');

  const g = globalData?.data || {};
  const f = fear?.data?.[0] || {};
  const fv = f.value != null && Number.isFinite(parseInt(f.value)) ? parseInt(f.value) : null;

  return {
    date: fmt.date(), time: fmt.time(), source, coins: data,
    totalMarketCap: g.total_market_cap?.usd ?? null,
    totalVolume: g.total_volume?.usd ?? null,
    btcDominance: g.market_cap_percentage?.btc ?? null,
    fearGreed: fv, fearClassification: f.value_classification || null,
    trending: trending?.coins || [],
    btcPrice: btc?.current_price ?? null, btcChange: btc?.price_change_percentage_24h ?? null,
    ethPrice: eth?.current_price ?? null, ethChange: eth?.price_change_percentage_24h ?? null,
    solPrice: sol?.current_price ?? null, solChange: sol?.price_change_percentage_24h ?? null,
    changes7d, changes30d, gainersLosers, futures,
  };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 20. CHANNEL SENDERS — DEDUP v3 + AI Fallback Bypass Dedup
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function ensureChannel(env) {
  if (!env.TELEGRAM_CHANNEL_ID) throw new Error('TELEGRAM_CHANNEL_ID not set');
}

async function sendChannelPrice(env, shared = null) {
  ensureChannel(env);
  // A dedup-skipped snapshot must not suppress a newly crossed alert when
  // the cron already paid for the shared state.
  if (shared) await checkAlerts(env, shared.prices).catch((e) => console.error('[ALERTS] failed, snapshot continues:', e.message));
  return await dedupSend(env, 'price', async () => {
    // v6: the snapshot is built from the unified Market State (persisted
    // to KV for the AI cycle) and delivered rich-first with the classic
    // HTML post as automatic fallback.
    const s = shared ?? await getFreshState(env);
    if (!shared) await checkAlerts(env, s.prices).catch((e) => console.error('[ALERTS] failed, snapshot continues:', e.message));
    const sorted = s.prices.filter((c) => Number.isFinite(c.price_change_percentage_24h)).sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h);
    const sym = (c) => COINS[c.id]?.symbol || c.id;
    const ctx = {
      btcDominance: s.global.btcDominance ? s.global.btcDominance.toFixed(1) : null,
      fearGreed: s.fearGreed.now,
      best: sorted.length ? `${sym(sorted[0])} ${sorted[0].price_change_percentage_24h >= 0 ? '+' : ''}${sorted[0].price_change_percentage_24h.toFixed(1)}%` : null,
      weakest: sorted.length ? `${sym(sorted[sorted.length - 1])} ${sorted[sorted.length - 1].price_change_percentage_24h >= 0 ? '+' : ''}${sorted[sorted.length - 1].price_change_percentage_24h.toFixed(1)}%` : null,
      btcSpark: s.btcSpark,
      regime: s.regime,
    };
    const lang = await getLang(env);
    return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichSnapshot(s.prices, s.source, ctx, lang), () => buildPrice(s.prices, s.source, ctx, lang), null, lang);
  });
}

async function sendChannelVolume(env, shared = null, run = makeRunContext('volume')) {
  ensureChannel(env);
  return await dedupSend(env, 'volume', async () => {
    const { source, data } = shared ? { source: shared.source, data: shared.prices } : await getCoins(env);
    if (!data.some((c) => Number.isFinite(c.total_volume))) {
      await notifyAdmin(env, formatAdminReport({ title: 'Volume skipped — no data', run, outcome: 'skipped; no channel post', details: [`source: ${source || 'unknown'} returned no finite 24h volumes`] }));
      return;
    }
    return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildVolume(data, source, await getLang(env)));
  });
}

async function sendChannelDaily(env, shared = null) {
  ensureChannel(env);
  return await dedupSend(env, 'daily', async () => {
    if (shared) {
      const globalData = { data: { total_market_cap: { usd: shared.global.marketCap }, total_volume: { usd: shared.global.volume24h }, market_cap_percentage: { btc: shared.global.btcDominance } } };
      const fear = shared.fearGreed.now != null ? { data: [{ value: String(shared.fearGreed.now), value_classification: shared.fearGreed.label || '' }, ...(shared.fearGreed.yday != null ? [{ value: String(shared.fearGreed.yday) }] : [])] } : null;
      return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildDaily(shared.prices, globalData, await getTrending(env), fear, shared.source, await getLang(env)));
    }
    const [{ source, data }, globalData, trending] = await Promise.all([
      getCoins(env), getGlobal(env), getTrending(env),
    ]);
    const fear = await getFearGreed(env, globalData);
    return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildDaily(data, globalData, trending, fear, source, await getLang(env)));
  });
}

async function sendChannelTrending(env, run = makeRunContext('trending'), shared = null) {
  ensureChannel(env);
  return await dedupSend(env, 'trending', async () => {
    const trending = await getTrending(env);
    if (!trending?.coins?.length) {
      // v6.1.14: same silent-skip trap as Futures — the replay showed the
      // trending job skipping with no trace on a CoinGecko-429 day.
      console.log('[TRENDING] No data, staying silent');
      await notifyAdmin(env, formatAdminReport({ title: 'Trending skipped — no data', run, outcome: 'skipped; no channel post', details: ['source: CoinGecko/CMC returned no trending data'] }));
      return;
    }
    return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildTrending(trending, await trendingPriceMap(env, shared?.prices), await getLang(env)));
  });
}

async function sendChannelFng(env, run = makeRunContext('Fear & Greed')) {
  ensureChannel(env);
  return await dedupSend(env, 'fng', async () => {
    const fear = await getFearGreed(env);
    if (!fear?.data?.[0]) { await notifyAdmin(env, formatAdminReport({ title: 'Fear & Greed skipped — no data', run, outcome: 'skipped; no channel post', details: ['source: CoinGecko/Alternative.me returned no value'] })); return; }
    return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildFng(fear, await getLang(env)));
  });
}

// v6.1.19: the sticker always precedes an AI analysis post so the
// analysis stands out in the channel. Called only AFTER the analysis
// is ready — a failed analysis stays silent (rule 1: no placeholder
// posts), so the sticker never lands alone. Best-effort: a sticker
// failure never blocks the analysis; the admin hears about a skip
// (the bundle used to go silent on this, 2026-11-13).
async function sendStickerBeforeAnalysis(env, parentRun = makeRunContext('AI analysis')) {
  const run = childRun(parentRun, `${parentRun.job} sticker`);
  try {
    const { status, message_id } = await sendChannelStickerDetailed(env);
    if (status === 'sent') { console.log('[AI] ✅ Sticker sent before analysis'); return message_id; }
    console.log(`[AI] ⚠️ Sticker skipped (${status}) before analysis`);
    // v6.1.20: name the KV state in the notice — a missing ALERTS_KV
    // binding degrades dedup/state too, and the next skip is diagnosable
    // from the PV alone.
    const kvState = env.ALERTS_KV ? '' : ' (KV binding: missing)';
    await notifyAdmin(env, formatAdminReport({ title: 'Sticker skipped before AI analysis', run, outcome: 'partial; sticker skipped, analysis continues', details: [`status: ${status}`, 'check: sticker set / file_id', ...(kvState ? ['KV binding: missing'] : [])] }));
    return null;
  } catch (e) {
    console.error('[AI] ❌ Sticker before analysis:', e.message);
    await notifyAdmin(env, formatAdminReport({ title: 'Sticker failed before AI analysis', run, outcome: 'partial; sticker skipped, analysis continues', details: [`error: ${e.message}`] }));
  }
}

async function deleteOrphanSticker(env, messageId, error) {
  if (messageId && !error?.partial && [400, 403, 429].includes(error?.code)) { // a partial post keeps its sticker
    try { await tgMethod(env.TELEGRAM_BOT_TOKEN, 'deleteMessage', { chat_id: env.TELEGRAM_CHANNEL_ID, message_id: messageId }); } catch {}
  }
}

function bundleValidateDraft(today, yesterday, emotion) {
  const prices = today.coins.map((c) => ({ ...c,
    price_change_percentage_7d_in_currency: c.price_change_percentage_7d_in_currency ?? today.changes7d?.[c.id] ?? null,
    price_change_percentage_30d_in_currency: c.price_change_percentage_30d_in_currency ?? today.changes30d?.[c.id] ?? null }));
  for (const g of [...(today.gainersLosers?.gainers || []), ...(today.gainersLosers?.losers || [])]) prices.push({ id: g.symbol, ...g });
  const state = { prices, global: { marketCap: today.totalMarketCap, volume24h: today.totalVolume, btcDominance: today.btcDominance },
    fearGreed: { now: today.fearGreed, yday: yesterday?.fearGreed ?? null }, derivatives: {}, news: [], macro: null,
    _extraNumbers: [emotion?.intensity, yesterday?.btcDominance, today.btcDominanceChange, today.fearGreed != null && yesterday?.fearGreed != null ? today.fearGreed - yesterday.fearGreed : null, ...[today.date, yesterday?.date].flatMap((d) => String(d || '').match(/\d+/g) || []),
      ...Object.values(today.futures || {}).flatMap((f) => [f?.fundingRate, f?.openInterest]),
      ...(today.trending || []).map((x) => x.item?.market_cap_rank)] };
  return (text) => {
    const g = validateGrounded(String(text).replace(/\/100\b/g, ''), state);
    if (g.ok) return { ok: true, truncated: false, errors: [] };
    // Dec 26 03:30 bundle: sole defect [51], repairs repeated it. Delete
    // the figure deterministically; accept only a clean re-validation.
    const scrubbed = scrubUngrounded(String(text), state);
    if (scrubbed && validateGrounded(scrubbed.replace(/\/100\b/g, ''), state).ok) return { ok: true, truncated: false, errors: [], text: scrubbed };
    return { ok: false, truncated: false, errors: [`ungrounded numbers: [${g.bad.slice(0, 5).join(', ')}]`] };
  };
}

async function sendChannelAI(env, customPrompt = null, run = makeRunContext(customPrompt ? 'custom AI analysis' : 'bundle AI analysis')) {
  ensureChannel(env);
  return await dedupSend(env, 'ai', async () => {
    const mode = await getConfig(env, 'ai_mode', 'normal');
    const scenario = await getConfig(env, 'scenario', 'neutral');

    const today = await collectMarketData(env);
    const yesterday = await getSnapshot(env);

    const yesterdayMarketCap = yesterday?.totalMarketCap || today.totalMarketCap;
    today.yesterdayMarketCap = yesterdayMarketCap;
    today.btcDominanceChange = today.btcDominance != null && yesterday?.btcDominance != null ? today.btcDominance - yesterday.btcDominance : null;
    const emotion = calculateEmotionState(today);
    today.mode = mode;

    let aiResult;
    if (customPrompt) {
      const fullPrompt = `${customPrompt}\n\nUse ONLY numbers that appear in the DATA below. Never invent a price, level, percentage or figure.\n\nDATA:\n${JSON.stringify(today, null, 2)}`;
      // Raw mode: a short custom answer is legitimate and must not be
      // trapped by the legacy section/Persian/conclusion format, but its
      // numbers get exactly the bundle grounding and repair path.
      aiResult = await getAIAnalysis(env, fullPrompt, { raw: true, validateDraft: bundleValidateDraft(today, yesterday, emotion) });
    } else {
      const prompt = buildAIPrompt(today, yesterday, mode, scenario, emotion, await getLang(env));
      aiResult = await getAIAnalysis(env, prompt, { validateDraft: bundleValidateDraft(today, yesterday, emotion) });
    }

    // Dec 15 19:30 diagnostics lived only in the admin PV; persist the
    // secret-free chain record (no draft) before any send/notify.
    await persistAIDiagnostics(env, run, aiResult ? 'draft accepted' : 'no post', getLastAIRunDiagnostics());
    if (!aiResult) {
      console.error('[AI] Analysis failed from all providers; staying silent in channel');
      await notifyAdmin(env, formatAdminReport({ title: 'AI analysis failed', run, outcome: 'no channel post', details: aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI') }));
      return;
    }

    const lang = await getLang(env);
    await kvPutJSON(env, 'last:ai_payload', { ts: Date.now(), aiResult: { text: aiResult.text, source: aiResult.source }, today, emotion, lang });
    const stickerId = await sendStickerBeforeAnalysis(env, run);
    let sent;
    try { sent = await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichAIAnalysis(aiResult, today, emotion, lang), () => buildAIAnalysis(aiResult, today, emotion, lang), null, lang); }
    catch (e) { await deleteOrphanSticker(env, stickerId, e); throw e; }
    await storeSnapshot(env, today);
    return sent;
  });
}

async function sendChannelFutures(env, run = makeRunContext('futures')) {
  ensureChannel(env);
  return await dedupSend(env, 'futures', async () => {
    const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'HYPEUSDT', 'DOGEUSDT'];
    const futures = {};
    for (const sym of symbols) {
      futures[sym] = await getBinanceFutures(sym, env);
    }
    const hasData = Object.values(futures).some(f => f && (f.fundingRate != null || f.openInterest != null));
    if (!hasData) {
      // v6.1.14: a no-data skip used to die in console.log only — Futures
      // missed all 3 bundle ticks on 2026-11-13 with nobody told.
      console.log('[FUTURES] No data, staying silent');
      await notifyAdmin(env, formatAdminReport({ title: 'Futures skipped — no data', run, outcome: 'skipped; no channel post', details: [`source: CoinGecko derivatives returned no data for any of ${symbols.length} symbols`, `symbols: ${symbols.join(', ')}`] }));
      return;
    }
    const snap = await getSnapshot(env);
    return await sendMessage(env, env.TELEGRAM_CHANNEL_ID, await buildFutures(futures, snap?.futures || {}, await getLang(env)));
  });
}

async function sendChannelMovers(env, run = makeRunContext('top movers')) {
  ensureChannel(env);
  return await dedupSend(env, 'movers', async () => {
    console.log('[MOVERS] Starting send...');
    const gl = await getTopGainersLosers(env);
    console.log('[MOVERS] Data:', gl ? `G:${gl.gainers?.length} L:${gl.losers?.length}` : 'null');
    if (!gl || (!gl.gainers?.length && !gl.losers?.length)) { console.log('[MOVERS] No data, staying silent'); await notifyAdmin(env, formatAdminReport({ title: 'Top movers skipped — no data', run, outcome: 'skipped; no channel post', details: ['source: Binance/CoinGecko movers returned no gainers or losers'] })); return; }
    const lang = await getLang(env);
    return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichMovers(gl, lang), () => buildMovers(gl, lang), null, lang);
  });
}

async function sendChannelAll(env, ctx, run = makeRunContext('send all')) {
  return await dedupSend(env, 'all_bundle', async () => {
    // v6.1.19: no opener sticker here anymore — the sticker rides inside
    // sendChannelAI, right before the AI Daily post it belongs to.
    const results = [];
    const sent = [];
    const senders = [
      { name: 'Price', fn: sendChannelPrice }, 
      { name: 'Volume', fn: sendChannelVolume },
      { name: 'AI Daily', fn: (e) => sendChannelAI(e, null, childRun(run, 'send all / bundle AI analysis')) },
      { name: 'Trending', fn: (e) => sendChannelTrending(e, childRun(run, 'send all / trending')) },
      { name: 'F&G', fn: (e) => sendChannelFng(e, childRun(run, 'send all / Fear & Greed')) },
      { name: 'Futures', fn: (e) => sendChannelFutures(e, childRun(run, 'send all / futures')) },
      { name: 'Movers', fn: (e) => sendChannelMovers(e, childRun(run, 'send all / top movers')) },
    ];
    for (const s of senders) {
      try {
        const r = await s.fn(env); // no fake race: a timed-out promise would keep posting
        const outcome = sendOutcome(r);
        if (outcome === 'sent') sent.push(r);
        results.push(outcome === 'sent' ? `✅ ${s.name}` : `⏭️ ${s.name} (${outcome})`);
      }
      catch (e) { 
        results.push(`❌ ${s.name}: ${e.message}`); 
      }
    }
    console.log('[SEND ALL]\n' + results.join('\n'));
    if (results.some((r) => !r.startsWith('✅'))) await notifyAdmin(env, formatAdminReport({ title: 'Send all outcomes', run, outcome: sent.length ? 'partial; per-job outcomes below' : 'no channel posts; per-job outcomes below', details: results }));
    if (results.every(r => r.startsWith('❌'))) throw new Error('All sends failed');
    return sent.length ? sent : undefined;
  });
}

async function trendingPriceMap(env, coins = null) {
  try {
    const data = coins || (await getCoins(env)).data;
    const map = {};
    for (const c of data) if (COINS[c.id]) map[COINS[c.id].symbol] = { price: c.current_price, change: c.price_change_percentage_24h };
    return map;
  } catch (e) { return {}; }
}

export { sendStickerBeforeAnalysis, deleteOrphanSticker, trendingPriceMap, getAllAlertStates, getAlertState, setAlertState, getLang, checkAlerts, collectMarketData, sendChannelPrice, sendChannelVolume, sendChannelDaily, sendChannelTrending, sendChannelFng, sendChannelAI, sendChannelFutures, sendChannelMovers, sendChannelAll, sendChannelMorningBrief, sendChannelFlagship, sendChannelWeekly, sendChannelMacroCalendar, checkMacroEvents, evaluateScorecard, getFreshState, tehranParts, cronDispatch, normalizeTickTs, notifyAdmin };

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// v6 SENDERS — Morning Brief, Flagship, Weekly, Macro Watcher
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function notifyAdmin(env, text) {
  if (env.ADMIN_ID) { try { await sendMessage(env, env.ADMIN_ID, text); } catch (e) {} }
}

async function getFreshState(env) {
  const prev = await getMarketState(env);
  const s = await buildMarketState(env, prev);
  s._levels = sparkLevels(s.btcSpark);
  await putMarketState(env, s);
  return s;
}

async function sendChannelMorningBrief(env, shared = null) {
  ensureChannel(env);
  return await dedupSend(env, 'brief', async () => {
    const s = shared ?? await getFreshState(env);
    const lang = await getLang(env);
    const ds = dateStr(lang);
    return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichMorningBrief(s, ds, lang), () => buildBriefClassic(s, ds, lang), null, lang);
  });
}

// v6.1.29: the failure-notice detail, kept pure so the Dec 6 13:00
// duplication is regression-tested. When attempt 1 exhausted the budget
// (no retry ran), `reasons` IS `firstReasons` — the chain never ran again,
// so nothing reset the diagnostics — and appending both printed the
// Gemini + Workers AI failures twice in the admin notice. The retry's
// reasons are shown only when a retry actually ran (attempt 2).
export function buildFlagshipFailureDetail({ source, text, preview, errors, attempt, firstReasons, reasons, firstMeta = [], meta = [] }) {
  return [
    `source: ${source || 'unknown'}`,
    ...(text ? [`rejected draft: ${text.length} chars`, ...(preview ? [`preview: “${preview}”`] : [])] : ['AI returned no result']),
    ...errors.slice(0, 6).map((e) => `validation error: ${e}`),
    ...(attempt === 1 ? ['retry skipped: shared 120s budget exhausted'] : []),
    // v6.1.30: 4+4, not 2+2 — the Dec 8/9 notices hid whether steps 5-6
    // ever ran; the full failure list is the diagnosis.
    ...firstMeta,
    ...firstReasons,
    ...(attempt === 2 ? [...meta, ...reasons] : []),
  ];
}

async function recordFlagshipRun(env, run, runId, entry) {
  const runs = (await kvGetJSON(env, 'flagship:runs')) || [];
  runs.push({ ts: Date.now(), version: VERSION, runId, run: { job: run.job, trigger: run.trigger, cron: run.cron, scheduledTs: run.scheduledTs, startedTs: run.startedTs }, message_id: null, error: null, ...entry });
  await kvPutJSON(env, 'flagship:runs', runs.slice(-60), 30 * 86400);
}

async function sendChannelFlagship(env, shared = null, run = makeRunContext('flagship analysis')) {
  ensureChannel(env);
  const runId = `${run.startedTs}-${run.scheduledTs || 'manual'}`;
  const dedupResult = await dedupSend(env, 'flagship', async () => {
    const s = shared ?? await getFreshState(env);
    const lang = await getLang(env);
    const prompt = buildFlagshipPrompt(s, lang);
    // v6.1.26: the chain validates flagship drafts in-flight and completes
    // a truncated one with the same provider (Dec 5 13:00: Gemini's
    // 700-char draft cut mid-sentence counted as chain success in raw mode,
    // so the chain stopped and the attempt died on validation). A draft
    // missing its terminal section is truncated, not wrong — completion can
    // repair it; anything else rotates to the next provider.
    const terminalMarker = lang === 'fa' ? '===WATCH===' : '===PERSIAN===';
    const validateDraft = (text) => {
      const v = validateFlagship(text, s, lang);
      const truncated = !text.includes(terminalMarker) && !v.errors.some((e) => e.includes('ungrounded') || e.includes('typo'));
      return { ok: v.ok, truncated, errors: v.errors, ...(v.text ? { text: v.text } : {}) };
    };
    // v6.1.23: ONE shared 120s budget for attempt 1 + retry. Nov 21: attempt
    // 1 burned ~90s, the retry took a fresh 90s, and the tick died past 3
    // min with no record, no notice, no post. The retry gets only the
    // remainder of this budget, never a fresh one.
    // v6.1.24: attempt 1 is capped at 55s of that budget. Dec 4 13:00 it
    // ran ~115s (Gemini 15s + Workers AI 25s + Nemotron 18s + fallbacks at
    // their caps), so the retry gate never opened and the tick died with
    // only a KV record. The retry now always gets >=60s.
    // v6.1.29: 55s → 60s. Workers AI is 25s now (it timed out at 15s on
    // the Dec 5 and Dec 6 13:00 flagships), and 15 + 25 + 18 = 58s fits
    // 60s; the retry keeps exactly 60s of the 120s budget.
    const flagshipDeadline = Date.now() + 120000;
    const attempt1Deadline = Date.now() + 60000;
    let attempt = 1;
    // Per-tick trace: lastAttempt used to be written only on success, so a
    // failure left the Dec 3 21:00 record standing as if it were current.
    await kvPutJSON(env, 'flagship:lastAttempt', { ts: Date.now(), ok: false, stage: 'started', attempt: 1 }, 7 * 86400);
    let result = null, attempt1Error = null, attempt2Error = null, secondDiagnostics = null;
    try { result = await getAIAnalysis(env, prompt, { raw: true, deadline: attempt1Deadline, validateDraft }); }
    catch (e) {
      attempt1Error = e.message;
      await recordFlagshipRun(env, run, runId, { attempt: 1, outcome: 'attempt1_threw', draftLen: 0, error: e.message, attempts: [{ attempt: 1, calls: getLastAIRunDiagnostics()?.calls || [] }] });
    }
    let text = result?.text ?? null;
    let v = text ? validateFlagship(text, s, lang) : null;
    // v6.1.26: when the chain returns nothing, the drafts it validated and
    // rejected in-flight are still the diagnosis — the last one is what the
    // record, the retry note and the admin notice describe, instead of
    // 'AI returned no result' with no draft and no errors.
    if (!text) {
      const lastInvalid = getLastAIValidation();
      if (lastInvalid?.draft) { text = lastInvalid.draft; v = validateFlagship(text, s, lang); }
    }
    // v6.1.17: the retry must not re-run the identical chain — same order,
    // same first-live-provider, temperature 0.3 means the same failure mode
    // reproduces (Nov 13: same cap, same number; Nov 14: a 62-char stub
    // would come back again). Rotate: skip the provider that produced the
    // rejected draft. And keep the first attempt's diagnostics — every
    // getAIAnalysis call resets them, so the notice would otherwise show
    // only attempt 2.
    const firstSource = result?.source || getLastAIValidation()?.source || null;
    const firstErrors = v?.errors || [];
    const firstReasons = getLastAIFailureReasons();
    const firstRateLimited = getLastAIRateLimitedSources();
    const firstValidation = getLastAIValidation();
    const firstDiagnostics = getLastAIRunDiagnostics();
    if (!v?.ok) {
      const errs = v ? v.errors.join('; ') : 'AI unavailable';
      console.error('[FLAGSHIP] draft rejected:', errs);
      // v6.1.23: record attempt 1 NOW, before the retry — if the retry dies
      // mid-flight, this record survives. No notice here: the retry may
      // still recover, and a notice would be a false alarm.
      await kvPutJSON(env, 'flagship:lastRejected', { ts: Date.now(), errors: firstErrors, source: firstSource, draftLen: text?.length || 0, draft: text || null, reasons: firstReasons, attempt: 1 }, 7 * 86400);
      if (Date.now() < flagshipDeadline - 5000) {
        attempt = 2;
        try {
          // With in-chain validation the retry only runs when attempt 1
          // returned nothing, so there is no rejected draft to describe —
          // the note goes in only when one actually existed.
          const retryPrompt = firstErrors.length
            ? `${prompt}\n\nIMPORTANT: a previous draft was rejected (${errs}). Rewrite completely, fixing every issue.`
            : prompt;
          // Only an actual validator-rejected draft bans its producer.
          // Timeouts and truncated responses stay eligible in the remaining
          // budget (Dec 15 21:00 both were skipped with 37s left); a 429
          // is remembered accurately and never retried this slot.
          const rejected = firstValidation?.draft && !firstValidation.truncated ? firstValidation.source : null;
          const skipRetry = [rejected].filter((x) => x && x !== 'Gemini');
          const skipReasons = Object.fromEntries(firstRateLimited.filter((x) => x !== 'Gemini').map((x) => [x, 'HTTP 429 in attempt 1']));
          result = await getAIAnalysis(env, retryPrompt, { raw: true, skipSources: skipRetry, skipReasons, deadline: flagshipDeadline, validateDraft });
        } catch (e) {
          // A throwing retry used to die silently with no record and no
          // notice; fall through to the failure branch below, which records
          // lastRejected (attempt 2) and notifies the admin.
          console.error('[FLAGSHIP] retry threw:', e.message);
          attempt2Error = e.message;
          result = null;
        }
        secondDiagnostics = getLastAIRunDiagnostics();
        text = result?.text ?? null;
        v = text ? validateFlagship(text, s, lang) : null;
        if (!text) {
          const lastInvalid = getLastAIValidation();
          if (lastInvalid?.draft) { text = lastInvalid.draft; v = validateFlagship(text, s, lang); }
        }
      }
    }
    await persistAIDiagnostics(env, run, v?.ok ? 'draft accepted' : 'no post', [firstDiagnostics, secondDiagnostics]);
    const attemptCalls = [{ attempt: 1, calls: firstDiagnostics?.calls || [], error: attempt1Error }, ...(attempt === 2 ? [{ attempt: 2, calls: secondDiagnostics?.calls || [], error: attempt2Error }] : [])];
    if (!v?.ok) {
      const reasons = getLastAIFailureReasons();
      const errors = v?.errors?.length ? v.errors : firstErrors;
      const preview = text ? text.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      const detail = buildFlagshipFailureDetail({
        source: result?.source || firstSource, text, preview, errors, attempt, firstReasons, reasons,
        firstMeta: aiDiagnosticsDetails(firstDiagnostics, 'AI attempt 1', { includeDraft: false }).slice(0, 1),
        meta: attempt === 2 ? aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI attempt 2', { includeDraft: false }).slice(0, 1) : [],
      });
      // Keep the rejected draft for inspection — the notice alone cannot show
      // whether the model stopped early (truncated) or skipped the sections.
      await kvPutJSON(env, 'flagship:lastRejected', { ts: Date.now(), errors, source: result?.source || firstSource || null, draftLen: text?.length || 0, draft: text || null, reasons: attempt === 2 ? [...firstReasons, ...reasons] : firstReasons, attempt }, 7 * 86400);
      await kvPutJSON(env, 'flagship:lastAttempt', { ts: Date.now(), ok: false, attempt, errors }, 7 * 86400);
      await recordFlagshipRun(env, run, runId, { attempt, outcome: 'validation_failed', source: result?.source || firstSource || null, draftLen: text?.length || 0, errors, error: attempt2Error || attempt1Error || null, attempts: attemptCalls });
      await notifyAdmin(env, formatAdminReport({ title: 'Flagship analysis failed validation', run, outcome: 'no channel post', details: [`attempts: ${attempt}; shared budget: 120.0s`, ...detail] }));
      return;
    }
    // v6.1.23: durable pre-send trace — if sendRich throws, the loud
    // dispatch catch notifies, and this record shows validation had passed.
    await kvPutJSON(env, 'flagship:lastAttempt', { ts: Date.now(), ok: true, source: result?.source || firstSource || null, draftLen: text?.length || 0, draft: text, attempt }, 7 * 86400);
    await recordFlagshipRun(env, run, runId, { attempt, outcome: 'validated', source: result?.source || firstSource || null, winningCall: result?.winningCall || null, draftLen: text?.length || 0, draft: text, attempts: attemptCalls });
    const stickerId = await sendStickerBeforeAnalysis(env, run);
    let sent;
    try { sent = await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichFlagship(s, v.parsed, lang), () => buildFlagshipClassic(s, v.parsed, lang), null, lang); }
    catch (e) {
      await deleteOrphanSticker(env, stickerId, e);
      await recordFlagshipRun(env, run, runId, { attempt, outcome: e.partial ? 'send_partial' : 'send_failed', source: result?.source || firstSource || null, winningCall: result?.winningCall || null, draftLen: text?.length || 0, draft: text, error: e.message, errorCode: e.code ?? null, message_id: e._messages?.at(-1)?.result?.message_id ?? null, message_ids: (e._messages || []).map((m) => m?.result?.message_id ?? null), attempts: attemptCalls });
      throw e;
    }
    await recordFlagshipRun(env, run, runId, { attempt, outcome: 'sent', source: result?.source || firstSource || null, winningCall: result?.winningCall || null, draftLen: text?.length || 0, message_id: sent?.result?.message_id ?? null, format: sent?._format || null, attempts: attemptCalls });
    const recs = (await kvGetJSON(env, 'scen:records')) || [];
    recs.push({ ts: Date.now(), btc: s.prices.find((c) => c.id === 'bitcoin')?.current_price || 0, scenarios: v.parsed.scenarios.map(({ kind, lean, level, side }) => ({ kind, lean, level, side })) });
    await kvPutJSON(env, 'scen:records', recs.slice(-40));
    return sent;
  });
  if (dedupResult === DEDUP_SKIPPED) await recordFlagshipRun(env, run, runId, { attempt: 0, outcome: 'dedup_skipped', draftLen: 0, attempts: [] });
  return dedupResult;
}

function evaluateScorecard(records, path) {
  const out = { posts: records.length, baseFired: 0, bullFired: 0, bullHit: 0, bullUngraded: 0, bearFired: 0, bearHit: 0, bearUngraded: 0 };
  for (const rec of records) {
    const win = path.filter((p) => p.ts > rec.ts && p.btc > 0);
    if (!win.length) continue;
    const evalSide = (sc, isBull) => {
      if (!sc || sc.level == null) return { fired: false };
      const idx = win.findIndex((p) => (isBull ? p.btc > sc.level : p.btc < sc.level));
      if (idx < 0) return { fired: false };
      const later = win.find((p) => p.ts >= win[idx].ts + 86400000);
      return { fired: true, ungraded: !later, hit: !!later && (isBull ? later.btc > sc.level : later.btc < sc.level) };
    };
    const bull = evalSide(rec.scenarios.find((x) => x.kind === 'BULL'), true);
    const bear = evalSide(rec.scenarios.find((x) => x.kind === 'BEAR'), false);
    if (bull.fired) { out.bullFired++; if (bull.hit) out.bullHit++; if (bull.ungraded) out.bullUngraded++; }
    if (bear.fired) { out.bearFired++; if (bear.hit) out.bearHit++; if (bear.ungraded) out.bearUngraded++; }
    if (!bull.fired && !bear.fired) out.baseFired++;
  }
  return out;
}

async function sendChannelWeekly(env, shared = null) {
  ensureChannel(env);
  return await dedupSend(env, 'weekly', async () => {
    const s = shared ?? await getFreshState(env);
    let path = [], regimePath = '';
    try {
      if (env.ALERTS_KV?.list) {
        const { keys } = await env.ALERTS_KV.list({ prefix: 'state:hist:' });
        const states = [];
        for (const k of keys.slice(-200)) { const st = await kvGetJSON(env, k.name); if (st) states.push(st); }
        states.sort((a, b) => a.ts - b.ts);
        path = states.map((st) => ({ ts: st.ts, btc: st.prices?.find((c) => c.id === 'bitcoin')?.current_price || 0 })).filter((p) => p.btc > 0);
        const byDay = {};
        for (const st of states) { const date = new Date(st.ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' }); if (!byDay[date] && st.regime) byDay[date] = { day: new Date(st.ts).toLocaleDateString('en-GB', { timeZone: 'Asia/Tehran', weekday: 'short' }), regime: st.regime }; }
        const lang0 = await getLang(env);
        regimePath = Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).slice(-7).map(([, x]) => `${x.day} ${regimeName(x.regime.label, lang0)} ${x.regime.score}`).join(' → ');
      }
    } catch (e) { console.error('[WEEKLY] history read fail:', e.message); }
    const now = Date.now();
    path.push({ ts: now, btc: s.prices.find((c) => c.id === 'bitcoin')?.current_price || 0 });
    const recs = ((await kvGetJSON(env, 'scen:records')) || []).filter((r) => now - r.ts >= 86400000 && now - r.ts <= 7 * 86400000); // only mature calls
    const week = { regimePath, scorecard: evaluateScorecard(recs, path) };
    const lang = await getLang(env);
    return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichWeekly(s, week, lang), () => buildWeeklyClassic(s, week, lang), null, lang);
  });
}

const macroKey = (e) => e.id || `${e.title}|${e.ts}`;
// Enabled 2026-12-14 after the CAD CPI actual matched Reuters live.
const MACRO_WATCH_FLASH_ENABLED = true;

async function checkMacroEvents(env, shared = null, run = makeRunContext('macro watcher')) {
  ensureChannel(env);
  const lang = await getLang(env);
  const T = L(lang);
  // v6.1.11 CPU diet: the tick's shared state already carries the macro
  // calendar (buildMarketState fetched it); re-fetching it here cost
  // ~1.5-2ms of parse per tick. Only fetch when no shared state was given
  // (e.g. the manual /admin watch trigger).
  const macro = shared ? shared.macro : await getMacroEvents(env).catch(() => null);
  const now = Date.now();
  const markers = (await kvGetJSON(env, 'watch:markers')) || { watched: [], flashed: [], spikeDay: '' };
  const saveMarkers = () => kvPutJSON(env, 'watch:markers', { watched: markers.watched.slice(-30), flashed: markers.flashed.slice(-30), spikeDay: markers.spikeDay, flashBaselineAt: markers.flashBaselineAt || null });
  const pollOrNotify = async (label, question, options) => { try { await sendPoll(env, env.TELEGRAM_CHANNEL_ID, question, options); } catch (e) { await notifyAdmin(env, formatAdminReport({ title: 'Poll failed', run: childRun(run, label), outcome: 'partial; channel post sent, poll missing', details: [`error: ${e.message}`] })); } };
  // A labelled last-good calendar may be shown, never acted on.
  const events = MACRO_WATCH_FLASH_ENABLED && macro && !macro.stale ? [...(macro.today || []), ...(macro.recent || []), ...(macro.ahead || [])].filter((e) => /high/i.test(e.impact || '')) : [];
  if (events.length && !markers.flashBaselineAt) {
    // First enabled tick: actuals already printed are backlog, not news.
    for (const e of events) if (e.actual && e.ts <= now && !markers.flashed.includes(macroKey(e))) markers.flashed.push(macroKey(e));
    markers.flashBaselineAt = now; await saveMarkers();
  }
  const seen = new Set();
  const flashSkipReasons = {}; // 429/503 providers stay out for later flashes this tick
  for (const e of events) {
    const key = macroKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    if (e.ts > now && e.ts - now <= 75 * 60000 && !markers.watched.includes(key)) {
      await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichMacroWatch(e, lang), () => `👀 <b>${T.watchTitle} — ${esc(e.title)}</b>\n${T.forecast} ${esc(e.forecast || '—')} · ${T.previous} ${esc(e.previous || '—')}\n\n${footerClassic(lang)}`, null, lang);
      markers.watched.push(key); await saveMarkers();
      await pollOrNotify(`macro poll: ${e.title}`, lang === 'fa'
        ? `📊 ${e.title} (${e.country}) ساعت ${tehranTime(e.ts)} تهران منتشر می‌شود — بالاتر از انتظار یا پایین‌تر؟`
        : `📊 ${e.title} (${e.country}) prints at ${tehranTime(e.ts)} Tehran — beat or miss?`,
        lang === 'fa' ? ['بالاتر از انتظار 📈', 'مطابق انتظار ⚖️', 'پایین‌تر از انتظار 📉'] : ['Beat expectations 📈', 'In line ⚖️', 'Miss expectations 📉']);
    }
    if (e.actual && e.ts <= now && now - e.ts <= 3 * 3600000 && !markers.flashed.includes(key)) {
      const s = shared ?? await getFreshState(env);
      // Flash runs before flagship dispatch: 60s, no Gemini 503 retry,
      // 12s Google caps, 36s reserved so fallbacks get real shares.
      const flashRun = childRun(run, `event flash: ${e.title}`);
      const aiResult = await getAIAnalysis(env, buildFlashPrompt(s, e, lang), { raw: true, deadline: Date.now() + 60000, geminiWaitsMs: [], geminiCapMs: 12000, fallbackReserveMs: 36000, skipReasons: flashSkipReasons });
      for (const src of getLastAIRateLimitedSources()) flashSkipReasons[src] = 'HTTP 429 earlier this tick';
      if (aiResult?.source !== 'Gemini' && getLastAIFailureReasons().some((r) => /gemini.*HTTP 503/i.test(r))) flashSkipReasons.Gemini = 'HTTP 503 earlier this tick';
      let aiText = aiResult?.text ?? null;
      let grounded = aiText ? validateGrounded(aiText, s, [e]) : null;
      if (aiText && !grounded.ok) { const scrubbed = scrubUngrounded(aiText, s, [e]); if (scrubbed && validateGrounded(scrubbed, s, [e]).ok) { aiText = scrubbed; grounded = { ok: true, bad: [] }; } }
      if (aiText && !grounded.ok) aiText = null;
      if (!aiText) await notifyAdmin(env, formatAdminReport({ title: 'Event flash AI unavailable', run: flashRun, outcome: 'partial; deterministic channel post continues', details: [...(grounded?.bad?.length ? [`validation error: ungrounded numbers [${grounded.bad.join(', ')}]`, `rejected draft source: ${aiResult?.source || 'unknown'}; length: ${aiResult.text.length} chars`] : []), ...aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI')] }));
      if (!aiText) {
        const btc = s.prices.find((c) => c.id === 'bitcoin') || {};
        aiText = lang === 'fa'
          ? `${e.title} با عدد ${e.actual} منتشر شد؛ پیش‌بینی ${e.forecast || '—'} و مقدار قبلی ${e.previous || '—'} بود. بیت‌کوین روی $${fmt.price(btc.current_price)} (${fmt.pct(btc.price_change_percentage_24h)} روزانه) معامله می‌شود و بازار در حال هضم این خبر است.`
          : `${e.title} printed at ${e.actual} versus ${e.forecast || '—'} expected (previous ${e.previous || '—'}). Bitcoin trades at $${fmt.price(btc.current_price)} (${fmt.pct(btc.price_change_percentage_24h)} on the day) as the market digests the release.`;
      }
      let sent;
      try { sent = await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichEventFlash(s, e, aiText, lang), () => buildFlashClassic(s, e, aiText, lang), null, lang); }
      catch (err) { await recordProductRun(env, 'event-flash', 'failed', err?._messages || null, err); throw err; }
      markers.flashed.push(key); await saveMarkers();
      await recordProductRun(env, 'event-flash', sendOutcome(sent), sent);
    }
  }
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tehran' });
  if (markers.spikeDay !== todayStr) {
    const s = shared ?? await getMarketState(env);
    const btc = s?.prices?.find((c) => c.id === 'bitcoin');
    if (s && btc && Math.abs(btc.price_change_percentage_24h || 0) >= 5) {
      const up = btc.price_change_percentage_24h > 0;
      const dir = up ? 'surged' : 'dropped';
      await sendMessage(env, env.TELEGRAM_CHANNEL_ID, lang === 'fa'
        ? `🎯 <b>حرکت تند:</b> بیت‌کوین در ۲۴ ساعت ${fmt.pct(btc.price_change_percentage_24h)} ${up ? 'جهش' : 'ریزش'} کرده و به $${fmt.price(btc.current_price)} رسیده. یک سؤال برای کانال 👇`
        : `🎯 <b>Sharp move:</b> BTC has ${dir} ${fmt.pct(btc.price_change_percentage_24h)} in 24h to $${fmt.price(btc.current_price)}. One question for the channel 👇`);
      markers.spikeDay = todayStr; await saveMarkers();
      await pollOrNotify('spike poll', lang === 'fa'
        ? `بیت‌کوین ${fmt.pct(btc.price_change_percentage_24h)} در ۲۴ ساعت — این حرکت چیه؟`
        : `BTC ${fmt.pct(btc.price_change_percentage_24h)} in 24h — what is this move?`,
        lang === 'fa' ? ['شروع یک روند واقعی 🚀', 'تله است — برگشت در راهه 🪤', 'نویزه — رنج ادامه داره ⚖️'] : ['The start of a real trend 🚀', 'A trap — reversal coming 🪤', 'Noise — range continues ⚖️']);
    }
  }
}

async function sendChannelMacroCalendar(env, shared = null, run = makeRunContext('macro calendar')) {
  ensureChannel(env);
  return await dedupSend(env, 'macro', async () => {
    // The calendar needs no prices: a dead price API must not kill it.
    const s = shared ?? { macro: await getMacroEvents(env).catch(() => null) };
    if (!s.macro) {
      const e = await kvGetJSON(env, 'macro:lastError');
      const exact = e ? `${e.kind || 'unknown'}${e.status ? ` HTTP ${e.status}` : ''}${e.message ? `: ${e.message}` : ''} at ${new Date(e.ts).toISOString()}; cache ${e.cacheFetchedAt ? `last good ${new Date(e.cacheFetchedAt).toISOString()} (too old)` : 'none'}` : 'no source error recorded';
      await notifyAdmin(env, formatAdminReport({ title: 'Macro calendar skipped — no data', run, outcome: 'skipped; no channel post', details: [`source: ShowMyTrades calendar unavailable; ${exact}; watch/flash skipped without fresh data`] }));
      return;
    }
    const lang = await getLang(env);
    const ds = dateStr(lang);
    return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichMacroCalendar(s, ds, lang), () => buildMacroCalendarClassic(s, ds, lang), null, lang);
  });
}

// The cron PATTERN count never changes (3, as in production). The */30
// price cron additionally dispatches the daily products by Tehran clock
// so each post lands at its own time.
// scheduledTime is documented as a ms epoch, but a seconds-epoch (or
// string) value silently shifts dispatch off its minute: a seconds epoch
// replays as hm 21:58, so cronDispatch returns [] and every product misses
// while the price snapshot posts (2026-11-12, third flagship miss in a row).
// Normalize defensively; garbage falls back to the wall clock.
function normalizeTickTs(v) {
  if (v == null) return Date.now();
  const n = typeof v === 'number' ? v : Number(v);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const p = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(p) ? p : Date.now();
}

const tehranFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function tehranParts(ts = Date.now()) {
  const parts = tehranFmt.formatToParts(new Date(ts));
  const g = (t) => parts.find((x) => x.type === t)?.value;
  return { weekday: g('weekday'), hm: `${g('hour')}:${g('minute')}` };
}

function cronDispatch(parts) {
  const out = [];
  if (parts.hm === '08:00') out.push('macro');
  if (parts.hm === '09:30') out.push('brief');
  if (parts.hm === '13:00' || parts.hm === '21:00') out.push('flagship');
  if (parts.weekday === 'Fri' && parts.hm === '20:00') out.push('weekly');
  // v6.1.14: Trending/Volume/Daily finally have fixed hours — they were
  // manual-only, so they never posted unless someone tapped the panel
  // (audit 2026-11-13: zero auto posts all day).
  if (parts.hm === '10:30' || parts.hm === '16:30' || parts.hm === '22:30') out.push('trending');
  if (parts.hm === '12:00' || parts.hm === '18:00') out.push('volume');
  if (parts.hm === '23:30') out.push('daily');
  return out;
}
