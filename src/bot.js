// TradeAgent IV — private-chat handlers and webhook processing.
import { VERSION, COINS, TIER_1, TIER_2, TIER_3, AI_MODES, SCENARIOS, FOOTER, ALERT_PRESETS } from './config.js';
import { esc, fmt, isAdmin } from './utils.js';
import { getCoins, getGlobal, getTrending, getFearGreed, getCoinsCG, getCoinsBinance, getBinanceFutures, getTopGainersLosers } from './data.js';
import { testGeminiConnection, getAIAnalysis, buildFlagshipPrompt, validateFlagship, getLastAIRunDiagnostics, aiDiagnosticsDetails } from './ai.js';
import { makeRunContext, formatAdminReport, formatTehran } from './reports.js';
import { buildPrice, buildVolume, buildDaily, buildTrending, buildFng, buildAIAnalysis, buildFlagshipClassic } from './posts.js';
import { buildRichFlagship, buildRichAIAnalysis } from './rich.js';
import { footerClassic } from './i18n.js';
import { sendMessage, sendRich, editMessage, answerCallback, copyToAdmin, mainKeyboard, getAdminInline, aiModeInline, scenarioInline, alertsInline } from './telegram.js';
import { getConfig, setConfig, getUserState, setUserState, sendOutcome, kvGetJSON, dedupSend } from './store.js';
import { getAllAlertStates, getAlertState, setAlertState, getLang, trendingPriceMap, sendChannelPrice, sendChannelVolume, sendChannelDaily, sendChannelTrending, sendChannelFng, sendChannelAI, sendChannelFutures, sendChannelMovers, sendChannelAll, sendChannelMorningBrief, sendChannelFlagship, sendChannelWeekly, sendChannelMacroCalendar, getFreshState, sendStickerBeforeAnalysis, deleteOrphanSticker } from './senders.js';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 21. BOT HANDLERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const outcomeText = (res) => ({ sent: '✅ Done!', dedup: '⏭️ Dedup — no new post.', 'no post': '⚠️ No post was sent.', unknown: '❔ Unknown delivery outcome — check the channel before retrying.' })[sendOutcome(res)];
async function reportSend(env, chatId, res) { await copyToAdmin(env, res); await sendMessage(env, chatId, outcomeText(res)); }
async function panelEdit(env, chatId, msgId, text, markup) {
  try { await editMessage(env, chatId, msgId, text, markup); }
  catch (e) { await sendMessage(env, chatId, `${text}\n\n⚠️ Panel edit failed: ${esc(e.message)}`, markup); }
}

async function panelKb(env) {
  const mode = await getConfig(env, 'ai_mode', 'normal');
  const scenario = await getConfig(env, 'scenario', 'neutral');
  const autoPosts = await getConfig(env, 'auto_posts', 'true');
  const lang = await getLang(env);
  const richMode = await getConfig(env, 'rich_mode', 'on');
  return getAdminInline(mode, scenario, autoPosts, lang, richMode);
}

async function handleStart(chatId, userId, env) {
  const admin = isAdmin(userId, env);
  const lang = await getLang(env);
  const text = lang === 'fa'
    ? (admin ? `👋 <b>خوش آمدی ادمین!</b>\n\nپنل کنترل TradeAgent IV.` : `👋 <b>به TradeAgent IV خوش آمدی!</b>\n\nداشبورد هوشمند بازار کریپتو.`)
    : (admin ? `👋 <b>Welcome Admin!</b>\n\nTradeAgent IV Control Panel.` : `👋 <b>Welcome to TradeAgent IV!</b>\n\nAI Crypto Intelligence Dashboard.`);
  await sendMessage(env, chatId, text, mainKeyboard(admin, lang));
}

async function handlePrices(chatId, env) {
  const [{ source, data }, globalData] = await Promise.all([getCoins(env), getGlobal(env)]);
  // v6.1.27: F&G rides in the /global response already fetched above.
  const fear = await getFearGreed(env, globalData);
  const ctx = { btcDominance: globalData?.data?.market_cap_percentage?.btc != null ? Number(globalData.data.market_cap_percentage.btc).toFixed(1) : null, fearGreed: fear?.data?.[0] ? parseInt(fear.data[0].value) : null };
  await sendMessage(env, chatId, await buildPrice(data, source, ctx, await getLang(env)));
}

async function handleVolume(chatId, env) {
  const { source, data } = await getCoins(env);
  await sendMessage(env, chatId, await buildVolume(data, source, await getLang(env)));
}

async function handleDaily(chatId, env) {
  const [{ source, data }, globalData, trending] = await Promise.all([
    getCoins(env), getGlobal(env), getTrending(env),
  ]);
  // v6.1.27: F&G rides in the /global response already fetched above.
  const fear = await getFearGreed(env, globalData);
  await sendMessage(env, chatId, await buildDaily(data, globalData, trending, fear, source, await getLang(env)));
}

async function handleTrending(chatId, env) {
  const trending = await getTrending(env);
  if (!trending) {
    const lang = await getLang(env);
    await sendMessage(env, chatId, `🔥 <b>${lang === 'fa' ? 'کوین‌های ترند' : 'TRENDING COINS'}</b>\n\n<i>${lang === 'fa' ? 'داده موجود نیست' : 'Data unavailable'}</i>\n\n${footerClassic(lang)}`);
    return;
  }
  await sendMessage(env, chatId, await buildTrending(trending, await trendingPriceMap(env), await getLang(env)));
}

async function handleFng(chatId, env) {
  const fear = await getFearGreed(env);
  await sendMessage(env, chatId, await buildFng(fear, await getLang(env)));
}

async function handlePVFlagship(chatId, userId, env) {
  const run = makeRunContext('private flagship analysis');
  if (!isAdmin(userId, env)) {
    if (!env.ALERTS_KV) { await sendMessage(env, chatId, '⚠️ AI analysis unavailable right now.'); return; }
    const [userCool, globalCool] = await Promise.all([env.ALERTS_KV.get(`pv-ai:user:${userId}`), env.ALERTS_KV.get('pv-ai:global')]);
    if (userCool || globalCool) { await sendMessage(env, chatId, '⏳ AI analysis is cooling down — try again later.'); return; }
    await env.ALERTS_KV.put(`pv-ai:user:${userId}`, String(Date.now()), { expirationTtl: 900 });
    await env.ALERTS_KV.put('pv-ai:global', String(Date.now()), { expirationTtl: 120 });
  }
  await sendMessage(env, chatId, '⏳ ...');
  try {
    const lang = await getLang(env);
    const s = await getFreshState(env);
    const terminal = lang === 'fa' ? '===WATCH===' : '===PERSIAN===';
    const validateDraft = (text) => { const v = validateFlagship(text, s, lang); return { ok: v.ok, truncated: !text.includes(terminal) && !v.errors.some((e) => e.includes('ungrounded') || e.includes('typo')), errors: v.errors, ...(v.text ? { text: v.text } : {}) }; };
    const result = await getAIAnalysis(env, buildFlagshipPrompt(s, lang), { raw: true, validateDraft });
    const text = result?.text ?? null;
    const v = text ? validateFlagship(text, s, lang) : null;
    if (!v?.ok) {
      await sendMessage(env, chatId, isAdmin(userId, env)
        ? formatAdminReport({ title: 'Private flagship analysis failed', run, outcome: 'no private analysis post', details: [...(v?.errors || []).map((e) => `validation error: ${e}`), ...(text ? [`rejected draft source: ${result?.source || 'unknown'}; length: ${text.length} chars`, `preview: “${text.replace(/\s+/g, ' ').trim().slice(0, 120)}”`] : []), ...aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI', { includeDraft: !text })] })
        : '⚠️ AI analysis unavailable right now.');
      return;
    }
    await sendRich(env, chatId, buildRichFlagship(s, v.parsed, lang), () => buildFlagshipClassic(s, v.parsed, lang), null, lang);
  } catch (e) {
    await sendMessage(env, chatId, isAdmin(userId, env) ? formatAdminReport({ title: 'Private flagship analysis failed', run, outcome: 'no private analysis post', details: [`error: ${e.message}`] }) : '⚠️ AI analysis unavailable right now.');
  }
}

async function handleAlerts(chatId, env) {
  const states = await getAllAlertStates(env);
  let text = `🚨 <b>Move Alert Settings</b>\n\nChannel alerts when the 24h move crosses a threshold:\n\n`;
  for (const [coinId, cfg] of Object.entries(ALERT_PRESETS)) {
    const c = COINS[coinId];
    text += `${c.emoji} <b>${c.symbol}</b> — ±${cfg.pct}% (24h)\n\n`;
  }
  await sendMessage(env, chatId, text, alertsInline(states));
}

async function handleSettings(chatId, env, userId) {
  const sources = [];
  if (env.COINGECKO_API_KEY) sources.push('CoinGecko');
  if (env.CMC_API_KEY) sources.push('CoinMarketCap');
  sources.push('Binance');
  
  const aiStatus = env.GEMINI_API_KEY ? '✅ Gemini' : '⚠️ Off';
  const orStatus = env.OPENROUTER_API_KEY ? '✅ OpenRouter' : '⚠️ Off';
  const mode = await getConfig(env, 'ai_mode', 'normal');
  const scenario = await getConfig(env, 'scenario', 'neutral');
  const autoPosts = await getConfig(env, 'auto_posts', 'true');
  const lang = await getLang(env);
  if (!isAdmin(userId, env)) { await sendMessage(env, chatId, `⚙️ <b>Settings</b>\n\nCoins: ${Object.keys(COINS).length}\nChannel Language: ${lang === 'fa' ? '🇮🇷 فارسی' : '🇬🇧 English'}`); return; }
  await sendMessage(env, chatId,
    `⚙️ <b>Settings</b>\n\n` +
    `Channel: ${env.TELEGRAM_CHANNEL_ID || 'Not set'}\n` +
    `Coins: ${Object.keys(COINS).length} (T1:${Object.keys(TIER_1).length} T2:${Object.keys(TIER_2).length} T3:${Object.keys(TIER_3).length})\n` +
    `Sources: ${sources.join(', ')}\n` +
    `AI: ${aiStatus} | ${orStatus}\n` +
    `Mode: ${AI_MODES[mode]} | Scenario: ${SCENARIOS[scenario]}\n` +
    `Auto Posts: ${autoPosts === 'true' ? 'On' : 'Off'}\n` +
    `Channel Language: ${lang === 'fa' ? '🇮🇷 فارسی' : '🇬🇧 English'}\n\n` +
    `Use /admin for admin panel.`
  );
}

async function showAdminPanel(chatId, env) {
  const lang = await getLang(env);
  const autoPosts = await getConfig(env, 'auto_posts', 'true');
  const richMode = await getConfig(env, 'rich_mode', 'on');
  const text = `📣 <b>Admin Control Panel</b> · v${VERSION}\n\nChannel language: ${lang === 'fa' ? '🇮🇷 فارسی' : '🇬🇧 English'} · Auto posts: ${autoPosts === 'true' ? '✅ On' : '⏸ Off'} · Rich: ${richMode === 'off' ? '❌ Off' : '✅ On'}\nSend any post now, switch the channel language, tune the AI, or check system status:`;
  await sendMessage(env, chatId, text, await panelKb(env));
}

async function handleHelp(chatId, env, userId) {
  const admin = isAdmin(userId, env);
  let text = `📖 <b>TradeAgent IV Commands</b>\n\n`;
  text += `/start — Main menu\n`;
  text += `/price — Live prices\n`;
  text += `/volume — Volume leaders\n`;
  text += `/daily — Daily report\n`;
  text += `/marketreport — Daily market report (alias)\n`;
  text += `/trending — Hot coins\n`;
  text += `/fng — Fear & Greed index\n`;
  text += `/feargreed — Fear & Greed (alias)\n`;
  text += `/fg — Fear & Greed (short alias)\n`;
  text += `/alerts — Alert settings\n`;
  text += `/settings — Bot config\n`;
  text += `/help — This menu\n`;
  
  if (admin) {
    text += `\n<b>Admin Commands:</b>\n`;
    text += `/admin — Admin panel\n`;
    text += `/sendprice — Send snapshot to channel\n`;
    text += `/sendvolume — Send volume to channel\n`;
    text += `/sendai — Send AI analysis to channel\n`;
    text += `/senddaily — Send daily report to channel\n`;
    text += `/sendfutures — Send funding rates to channel\n`;
    text += `/sendmovers — Send top movers to channel\n`;
    text += `/sendbrief — Send morning brief to channel\n`;
    text += `/sendflagship — Send flagship analysis to channel\n`;
    text += `/sendmacro — Send macro calendar to channel\n`;
    text += `/sendweekly — Send weekly deep dive to channel\n`;
    text += `/sendall — Send everything to channel\n`;
    text += `/aiprompt — Custom AI prompt\n`;
  }
  await sendMessage(env, chatId, text);
}

async function handleAIStatus(chatId, env) {
  const geminiTest = await testGeminiConnection(env);
  const lastProvider = await getConfig(env, 'last_ai_provider', 'Unknown');
  const lastTime = await getConfig(env, 'last_ai_time', 'Never');
  
  let text = `🤖 <b>AI System Status</b>\n\n`;
  text += `<b>Gemini 3.5 Flash-Lite:</b> ${geminiTest.ok ? '✅ Active' : `⚠️ ${esc(geminiTest.error)}`}\n`;
  text += `<b>OpenRouter:</b> ${env.OPENROUTER_API_KEY ? '✅ Configured' : '⚠️ No Key'}\n`;
  text += `<b>Last Provider:</b> ${esc(lastProvider)}\n`;
  text += `<b>Last Analysis:</b> ${esc(lastTime)}\n`;
  text += `\nUse /debug for full API diagnostics.`;
  await sendMessage(env, chatId, text);
}

async function handleAPIStatus(chatId, env) {
  const checks = [];
  try { const cg = await getCoinsCG(env); checks.push(`CoinGecko: ${cg ? '✅' : '⚠️'}`); } catch(e) { checks.push(`CoinGecko: ❌`); }
  try { const bin = await getCoinsBinance(); checks.push(`Binance: ${bin ? '✅' : '⚠️'}`); } catch(e) { checks.push(`Binance: ❌`); }
  try { const f = await getBinanceFutures('BTCUSDT', env); checks.push(`Futures: ${f.fundingRate != null ? '✅' : '⚠️'}`); } catch(e) { checks.push(`Futures: ❌`); }
  try { const fng = await getFearGreed(env); checks.push(`F&G: ${fng?.data ? '✅' : '⚠️'}`); } catch(e) { checks.push(`F&G: ❌`); }
  try { const mov = await getTopGainersLosers(env); checks.push(`Movers: ${mov ? '✅' : '⚠️'}`); } catch(e) { checks.push(`Movers: ❌`); }
  
  let text = `📊 <b>API Health Check</b>\n\n${checks.join('\n')}\n\nUse /debug for detailed report.`;
  await sendMessage(env, chatId, text);
}

async function handleAutoPosts(chatId, env, msgId = null) {
  const current = await getConfig(env, 'auto_posts', 'true');
  const newVal = current === 'true' ? 'false' : 'true';
  if (!(await setConfig(env, 'auto_posts', newVal))) { await sendMessage(env, chatId, '❌ Auto-post setting was not saved.'); return; }
  const statusText = `⏸ <b>Auto Posts</b>\n\nStatus: ${newVal === 'true' ? '✅ Enabled' : '⏸ Disabled'}\n\nCron jobs will ${newVal === 'true' ? 'run normally' : 'be skipped'}.`;
  
  if (msgId) {
    const mode = await getConfig(env, 'ai_mode', 'normal');
    const scenario = await getConfig(env, 'scenario', 'neutral');
    await panelEdit(env, chatId, msgId, statusText, await panelKb(env));
  } else {
    await sendMessage(env, chatId, statusText);
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 22. WEBHOOK PROCESSOR — FIXED COMMAND ROUTING
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function processWebhook(update, env, ctx) {
  const webhookStartedTs = Date.now();
  const manualReport = (job, e, outcome = 'no channel post for this job') => formatAdminReport({ title: `Manual ${job} failed`, run: makeRunContext(job, { startedTs: webhookStartedTs }), outcome: e?.partial ? 'partial channel post; check the channel before retrying' : outcome, details: [`error: ${e.message}`] });
  try {
    if (update.message) {
      const msg = update.message;
      const chatId = msg.chat.id;
      const userId = msg.from.id;
      const rawText = msg.text || '';
      let text = rawText.replace(/^(\/[A-Za-z0-9_]+)@[A-Za-z0-9_]+/, '$1');

      const state = await getUserState(env, userId);
      if (state === 'awaiting_prompt' && text !== '/cancel') {
        await setUserState(env, userId, null);
        if (!isAdmin(userId, env) || !text.trim()) { await sendMessage(env, chatId, '⛔️ Forbidden or empty prompt.'); return; }
        await sendMessage(env, chatId, '⏳ Processing custom prompt...');
        try {
          await reportSend(env, chatId, await sendChannelAI(env, text.trim()));
        } catch (e) {
          await sendMessage(env, chatId, manualReport('custom AI analysis', e));
        }
        return;
      }
      if (state === 'awaiting_prompt' && text === '/cancel') {
        await setUserState(env, userId, null);
        await sendMessage(env, chatId, '❌ Cancelled.');
        return;
      }

      if (/^\/[A-Za-z0-9_]+(?:\s|$)/.test(text) && !text.startsWith('/aiprompt')) text = text.split(/\s+/)[0];
      console.log(`[BOT] ${userId}: ${text}`);

      if (text === '/start') await handleStart(chatId, userId, env);
      else if (text === '/price' || text === '📊 Prices' || text === '📊 قیمت‌ها') await handlePrices(chatId, env);
      else if (text === '/volume' || text === '📈 Volume' || text === '📈 حجم') await handleVolume(chatId, env);
      else if (text === '/daily' || text === '📉 Market Report' || text === '📈 Market Report' || text === '/marketreport' || text === '📉 گزارش بازار') await handleDaily(chatId, env);
      else if (text === '/trending' || text === '🔥 Trending' || text === '🔥 ترند') await handleTrending(chatId, env);
      else if (text === '/fng' || text === '🧭 F&G' || text === '🧠 F&G' || text === '/feargreed' || text === '/fg' || text === '🧭 ترس و طمع') await handleFng(chatId, env);
      else if (text === '🧠 AI Analysis' || text === '🧠 تحلیل AI') { if (msg.chat.type === 'private' || String(chatId) === String(userId)) await handlePVFlagship(chatId, userId, env); else await sendMessage(env, chatId, '🧠 AI analysis is available in private chat.'); }
      else if (text === '/alerts' || text === '🚨 Alerts' || text === '🚨 هشدارها') await handleAlerts(chatId, env);
      else if (text === '/settings' || text === '⚙️ Settings' || text === '⚙️ تنظیمات') await handleSettings(chatId, env, userId);
      else if (text === '/help' || text === '❓ Help' || text === '❓ راهنما') await handleHelp(chatId, env, userId);
      else if (text === '/admin' || text === '📣 Admin Panel' || text === '📣 پنل ادمین') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ <b>Access Denied</b>'); return; }
        await showAdminPanel(chatId, env);
      }
      else if (text === '/sendprice') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending snapshot...'); await reportSend(env, chatId, await sendChannelPrice(env));
      }
      else if (text === '/sendvolume') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending volume...'); await reportSend(env, chatId, await sendChannelVolume(env));
      }
      else if (text === '/sendai') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Generating AI analysis...'); 
        try {
          await reportSend(env, chatId, await sendChannelAI(env));
        } catch (e) {
          await sendMessage(env, chatId, manualReport('bundle AI analysis', e));
        }
      }
      else if (text === '/senddaily') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending daily report...'); await reportSend(env, chatId, await sendChannelDaily(env));
      }
      else if (text === '/sendfutures') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending futures...'); await reportSend(env, chatId, await sendChannelFutures(env));
      }
      else if (text === '/sendmovers') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending movers...'); await reportSend(env, chatId, await sendChannelMovers(env));
      }
      else if (text === '/sendbrief' || text === '/sendflagship' || text === '/sendmacro' || text === '/sendweekly') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending to channel...');
        let sent;
        try {
          if (text === '/sendbrief') sent = await sendChannelMorningBrief(env);
          if (text === '/sendflagship') sent = await sendChannelFlagship(env);
          if (text === '/sendmacro') sent = await sendChannelMacroCalendar(env);
          if (text === '/sendweekly') sent = await sendChannelWeekly(env);
          await reportSend(env, chatId, sent);
        } catch (e) { await sendMessage(env, chatId, manualReport(text.replace('/send', '') === 'flagship' ? 'flagship analysis' : text.replace('/send', ''), e)); }
      }
      else if (text === '/sendall') {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending all reports...'); 
        try {
          await reportSend(env, chatId, await sendChannelAll(env, ctx));
        } catch (e) {
          await sendMessage(env, chatId, manualReport('send all', e, 'no channel posts'));
        }
      }
      else if (text.startsWith('/aiprompt')) {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        const prompt = text.replace('/aiprompt', '').trim();
        if (!prompt) {
          await sendMessage(env, chatId, '🧪 <b>Custom AI Prompt</b>\n\nEnter your prompt below, or use /cancel.\n\nExample: "Focus on Ethereum staking flows and macro correlation"');
          await setUserState(env, userId, 'awaiting_prompt', 600);
          return;
        }
        await sendMessage(env, chatId, '⏳ Processing...');
        try {
          await reportSend(env, chatId, await sendChannelAI(env, prompt));
        } catch (e) {
          await sendMessage(env, chatId, manualReport('custom AI analysis', e));
        }
      }
      else if (text.startsWith('/')) {
        await sendMessage(env, chatId, '❓ Unknown command. Use /help for available commands.');
      }
    }

    if (update.callback_query) {
      const q = update.callback_query;
      if (!q.message?.chat?.id || !q.from?.id || typeof q.data !== 'string') return;
      const chatId = q.message.chat.id;
      const userId = q.from.id;
      const data = q.data;
      const msgId = q.message.message_id;

      await answerCallback(env, q.id);

      if (data === 'noop') return;

      if (data.startsWith('send_')) {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        await sendMessage(env, chatId, '⏳ Sending to channel...');
        let sent;
        try {
          if (data === 'send_price') sent = await sendChannelPrice(env);
          if (data === 'send_brief') sent = await sendChannelMorningBrief(env);
          if (data === 'send_flagship') sent = await sendChannelFlagship(env);
          if (data === 'send_macro') sent = await sendChannelMacroCalendar(env);
          if (data === 'send_weekly') sent = await sendChannelWeekly(env);
          if (data === 'send_volume') sent = await sendChannelVolume(env);
          if (data === 'send_ai') sent = await sendChannelAI(env);
          if (data === 'send_trending') sent = await sendChannelTrending(env);
          if (data === 'send_fng') sent = await sendChannelFng(env);
          if (data === 'send_all') sent = await sendChannelAll(env, ctx);
          if (data === 'send_futures') sent = await sendChannelFutures(env);
          if (data === 'send_movers') sent = await sendChannelMovers(env);
          await copyToAdmin(env, sent);
          const mode = await getConfig(env, 'ai_mode', 'normal');
          const scenario = await getConfig(env, 'scenario', 'neutral');
          const autoPosts = await getConfig(env, 'auto_posts', 'true');
          await panelEdit(env, chatId, msgId, `${outcomeText(sent)}\n🕒 ${fmt.time()}`, await panelKb(env));
        } catch (e) {
          const mode = await getConfig(env, 'ai_mode', 'normal');
          const scenario = await getConfig(env, 'scenario', 'neutral');
          const autoPosts = await getConfig(env, 'auto_posts', 'true');
          await panelEdit(env, chatId, msgId, manualReport(data.replace('send_', '') === 'flagship' ? 'flagship analysis' : data.replace('send_', ''), e), await panelKb(env));
        }
        return;
      }

      if (data === 'admin:lang:en' || data === 'admin:lang:fa') {
        if (!isAdmin(userId, env)) return;
        const lang = data === 'admin:lang:fa' ? 'fa' : 'en';
        if (!(await setConfig(env, 'lang', lang))) { await sendMessage(env, chatId, '❌ Language was not saved.'); return; }
        await panelEdit(env, chatId, msgId, `📣 <b>Admin Control Panel</b>\n\n✅ Channel language: <b>${lang === 'fa' ? '🇮🇷 فارسی — همه پست‌های کانال از این به بعد فارسی ارسال می‌شن' : '🇬🇧 English — all channel posts will be sent in English'}</b>`, await panelKb(env));
        return;
      }

      if (data === 'admin:rich_toggle') {
        if (!isAdmin(userId, env)) return;
        const next = (await getConfig(env, 'rich_mode', 'on')) === 'off' ? 'on' : 'off';
        if (!(await setConfig(env, 'rich_mode', next))) { await sendMessage(env, chatId, '❌ Rich mode was not saved.'); return; }
        await panelEdit(env, chatId, msgId, `📣 <b>Admin Control Panel</b>\n\n✨ Rich Mode: <b>${next === 'off' ? '❌ Off — posts will be sent in the classic format' : '✅ On — posts will be sent in the rich format'}</b>`, await panelKb(env));
        return;
      }

      if (data === 'admin:ai_mode') {
        if (!isAdmin(userId, env)) return;
        await panelEdit(env, chatId, msgId, `🤖 <b>Select AI Mode</b>\n\nCurrent: ${AI_MODES[await getConfig(env, 'ai_mode', 'normal')]}`, aiModeInline);
        return;
      }

      if (data === 'admin:scenario') {
        if (!isAdmin(userId, env)) return;
        await panelEdit(env, chatId, msgId, `🎛 <b>Select Scenario</b>\n\nCurrent: ${SCENARIOS[await getConfig(env, 'scenario', 'neutral')]}`, scenarioInline);
        return;
      }

      if (data.startsWith('set_mode:')) {
        if (!isAdmin(userId, env)) return;
        const mode = data.replace('set_mode:', '');
        if (!AI_MODES[mode] || !(await setConfig(env, 'ai_mode', mode))) { await sendMessage(env, chatId, '❌ AI mode was not saved.'); return; }
        const scenario = await getConfig(env, 'scenario', 'neutral');
        const autoPosts = await getConfig(env, 'auto_posts', 'true');
        await panelEdit(env, chatId, msgId, `📣 <b>Admin Panel</b>\n\n✅ AI Mode: <b>${AI_MODES[mode]}</b>`, await panelKb(env));
        return;
      }

      if (data.startsWith('set_scenario:')) {
        if (!isAdmin(userId, env)) return;
        const scenario = data.replace('set_scenario:', '');
        if (!SCENARIOS[scenario] || !(await setConfig(env, 'scenario', scenario))) { await sendMessage(env, chatId, '❌ Scenario was not saved.'); return; }
        const mode = await getConfig(env, 'ai_mode', 'normal');
        const autoPosts = await getConfig(env, 'auto_posts', 'true');
        await panelEdit(env, chatId, msgId, `📣 <b>Admin Panel</b>\n\n✅ Scenario: <b>${SCENARIOS[scenario]}</b>`, await panelKb(env));
        return;
      }

      if (data === 'admin:custom') {
        if (!isAdmin(userId, env)) return;
        await sendMessage(env, chatId, '🧪 <b>Custom AI Prompt</b>\n\nEnter your prompt below, or use /cancel.\n\nExample: "Focus on Ethereum staking flows and macro correlation"');
        await setUserState(env, userId, 'awaiting_prompt', 600);
        return;
      }

      if (data === 'admin:resend') {
        if (!isAdmin(userId, env)) return;
        await sendMessage(env, chatId, '⏳ Resending last AI analysis...');
        try {
          const payload = await kvGetJSON(env, 'last:ai_payload');
          if (payload?.aiResult && payload?.today && payload.ts && Date.now() - payload.ts <= 86400000) {
            const age = ((Date.now() - payload.ts) / 3600000).toFixed(1);
            const lang = payload.lang || await getLang(env);
            const run = makeRunContext('resend AI analysis', { startedTs: webhookStartedTs });
            const notice = lang === 'fa'
              ? `بازارسال تحلیل — تولید اصلی: ${formatTehran(payload.ts).slice(0, 16)} تهران (${age} ساعت پیش)`
              : `Resent analysis — originally generated ${formatTehran(payload.ts).slice(0, 16)} Asia/Tehran (${age}h ago)`;
            const today = { ...payload.today, notice };
            const sent = await dedupSend(env, 'resend_ai', async () => {
              const stickerId = await sendStickerBeforeAnalysis(env, run);
              try { return await sendRich(env, env.TELEGRAM_CHANNEL_ID, buildRichAIAnalysis(payload.aiResult, today, payload.emotion, lang), () => buildAIAnalysis(payload.aiResult, today, payload.emotion, lang), null, lang); }
              catch (e) { await deleteOrphanSticker(env, stickerId, e); throw e; }
            });
            await copyToAdmin(env, sent);
            await sendMessage(env, chatId, `${outcomeText(sent)} Analysis age: ${age}h.`);
          } else {
            await sendMessage(env, chatId, formatAdminReport({ title: 'Resend skipped — no fresh analysis', run: makeRunContext('resend AI analysis', { startedTs: webhookStartedTs }), outcome: 'skipped; no channel post', details: [payload?.ts ? `last payload age: ${((Date.now() - payload.ts) / 3600000).toFixed(1)}h (limit 24h)` : 'KV: last:ai_payload missing'] }));
          }
        } catch (e) {
          await sendMessage(env, chatId, manualReport('resend AI analysis', e));
        }
        return;
      }

      if (data === 'admin:ai_status') {
        if (!isAdmin(userId, env)) return;
        await handleAIStatus(chatId, env);
        return;
      }

      if (data === 'admin:api_status') {
        if (!isAdmin(userId, env)) return;
        await handleAPIStatus(chatId, env);
        return;
      }

      if (data === 'admin:auto_posts') {
        if (!isAdmin(userId, env)) return;
        await handleAutoPosts(chatId, env, msgId);
        return;
      }

      if (data === 'admin:page:main') {
        if (!isAdmin(userId, env)) return;
        const mode = await getConfig(env, 'ai_mode', 'normal');
        const scenario = await getConfig(env, 'scenario', 'neutral');
        const autoPosts = await getConfig(env, 'auto_posts', 'true');
        await panelEdit(env, chatId, msgId, `📣 <b>Admin Control Panel</b>\n\nManage posts, AI config, and system status:`, await panelKb(env));
        return;
      }

      if (data.startsWith('toggle:')) {
        if (!isAdmin(userId, env)) { await sendMessage(env, chatId, '⛔️ Forbidden'); return; }
        const key = data.replace('toggle:', '');
        // Callback keys are coin:direction (bitcoin:above); presets are
        // keyed by coin alone, so validate the split parts, not the key.
        const [coin, direction, extra] = key.split(':');
        const current = await getAlertState(env, key);
        if (extra || !Object.hasOwn(ALERT_PRESETS, coin) || !['above', 'below'].includes(direction) || !(await setAlertState(env, key, !current))) { await sendMessage(env, chatId, '❌ Alert setting was not saved.'); return; }
        const states = await getAllAlertStates(env);
        await panelEdit(env, chatId, msgId, `🚨 <b>Alert Settings</b>\n\nUpdated!`, alertsInline(states));
        return;
      }

      if (data === 'back_main') {
        const admin = isAdmin(userId, env);
        await sendMessage(env, chatId, '👋 <b>Main Menu</b>', mainKeyboard(admin, await getLang(env)));
      }
    }
  } catch (err) {
    console.error('[BOT] CRASH:', err.message);
    try {
      const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
      const userId = update.message?.from?.id || update.callback_query?.from?.id;
      if (chatId) await sendMessage(env, chatId, isAdmin(userId, env) ? manualReport('webhook', err, 'request failed; outcome may be partial') : '❌ <b>Error</b>');
    } catch (e) {}
  }
}

export { processWebhook };
