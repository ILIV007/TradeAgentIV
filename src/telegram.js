// TradeAgent IV — Telegram API wrappers, stickers, keyboards.
import { STICKER_SET_NAME, FALLBACK_STICKER_FILE_ID, AI_MODES, SCENARIOS, ALERT_PRESETS, COINS } from './config.js';
import { fetchWithTimeout } from './utils.js';
import { getConfig } from './store.js';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 15. TELEGRAM API
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const NON_IDEMPOTENT = new Set(['sendMessage', 'sendRichMessage', 'sendSticker', 'sendPoll', 'copyMessage']);
async function tgMethod(token, method, body) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  let retried429 = false;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, NON_IDEMPOTENT.has(method) ? 30000 : 15000);
      const d = await r.json();
      if (!d.ok) {
        const err = new Error(d.description || `TG ${method} error`);
        err.code = d.error_code || r.status; err.retryAfter = d.parameters?.retry_after; throw err;
      }
      return d;
    } catch (e) {
      // A bare "Timeout after 15000ms" hid the source on 2026-12-15, when
      // the price Rich post had actually landed (channel message 14258).
      if (!String(e.message || '').startsWith(`Telegram ${method}:`)) e.message = `Telegram ${method}: ${e.message || 'unknown error'}`;
      if (NON_IDEMPOTENT.has(method) && (e.code >= 500 || !e.code)) {
        e.ambiguous = true;
        if (!e.message.includes('(ambiguous;')) e.message += ' (ambiguous; may have posted, not retried)';
      }
      const msg = (e.message || '').toLowerCase();
      if (msg.includes('not modified')) throw e;
      if (e.code === 429 && !retried429 && i < 2) {
        const raw = Number(e.retryAfter);
        const wait = Number.isFinite(raw) && raw >= 0 ? raw : 1;
        // Cap the sleep truthfully: a retry_after past 10s is surfaced,
        // never slept through unbounded and never retried early.
        if (wait > 10) throw e;
        retried429 = true;
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      // Deterministic client errors will fail identically. A timeout/5xx
      // on a send is ambiguous — Telegram may have posted it — so never
      // risk a duplicate channel post by retrying it.
      if ([400, 401, 403, 404, 429].includes(e.code)) throw e;
      if (NON_IDEMPOTENT.has(method) && (e.code >= 500 || !e.code)) throw e;
      if (i === 2) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
}

async function sendRich(env, chatId, richHtml, fallback, markup = null, lang = 'en') {
  const resolveFallback = async () => (typeof fallback === 'function' ? await fallback() : fallback);
  if ((await getConfig(env, 'rich_mode', 'on')) === 'off') {
    const sent = await sendMessage(env, chatId, await resolveFallback(), markup);
    if (sent) sent._format = 'classic';
    return sent;
  }
  const body = { chat_id: chatId, rich_message: { html: richHtml } };
  if (markup) body.reply_markup = markup;
  try {
    const sent = await tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendRichMessage', body);
    if (sent) sent._format = 'rich';
    return sent;
  } catch (e) {
    // Classic on any definite 400 — Telegram posted nothing, whatever its
    // wording (markup, too long, bad entity…). Timeout/5xx may mean the
    // Rich post landed, and 401/403/404 are not fixed by classic.
    if (e.code !== 400) throw e;
    console.error('[TG] sendRichMessage rejected (400), falling back to HTML:', e.message);
    const sent = await sendMessage(env, chatId, await resolveFallback(), markup);
    if (sent) sent._format = 'classic';
    return sent;
  }
}

async function sendPoll(env, chatId, question, options) {
  const body = { chat_id: chatId, question, options: options.map((text) => ({ text })), is_anonymous: true };
  return tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendPoll', body);
}

// PV-COPY RULE (owner, 2026-11-12): a post sent to the channel MANUALLY
// (panel button, /send* command, /admin trigger) is also delivered to the
// admin PV as an exact copy. The cron path NEVER calls this. Never throws:
// a failed copy must not fail the send itself.
async function copyToAdmin(env, res) {
  if (!env.ADMIN_ID || !res) return { copied: 0, failed: [] };
  const flat = [];
  for (const r of (Array.isArray(res) ? res : [res])) flat.push(...(r?._messages?.length ? r._messages : [r]));
  let copied = 0; const failed = [];
  for (const r of flat) {
    const mid = r?.result?.message_id;
    if (!mid) continue;
    try {
      await tgMethod(env.TELEGRAM_BOT_TOKEN, 'copyMessage', { chat_id: env.ADMIN_ID, from_chat_id: env.TELEGRAM_CHANNEL_ID, message_id: mid });
      copied++;
    } catch (e) { console.error('[PV-COPY] failed for msg', mid, e.message); failed.push({ message_id: mid, error: e.message }); }
  }
  if (failed.length) {
    try { await tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: env.ADMIN_ID, text: `PV copy partial: ${copied} copied, ${failed.length} failed (${failed.map((x) => x.message_id).join(', ')}). The channel post itself was sent.` }); } catch {}
  }
  return { copied, failed };
}
function splitTelegramHtml(text, limit = 4096) {
  const src = String(text ?? '');
  if (src.length <= limit) return [src];
  const tags = ['blockquote', 'pre', 'code', 'b', 'i', 'u', 's'];
  const chunks = []; let rest = src; let reopen = [];
  while (rest) {
    const prefix = reopen.map((t) => `<${t}>`).join('');
    if (prefix.length + rest.length <= limit) { chunks.push(prefix + rest); break; }
    let cut = rest.lastIndexOf('\n\n', limit - prefix.length - 80);
    if (cut < limit / 3) cut = rest.lastIndexOf('\n', limit - prefix.length - 80);
    if (cut < limit / 3) cut = rest.lastIndexOf(' ', limit - prefix.length - 80);
    if (cut < 1) cut = limit - prefix.length - 80;
    let chunk = rest.slice(0, cut).trimEnd(); rest = rest.slice(cut).trimStart();
    const open = [...reopen];
    for (const m of chunk.matchAll(/<(\/?)(blockquote|pre|code|b|i|u|s)(?:\s[^>]*)?>/g)) {
      if (!m[1]) open.push(m[2]); else { const i = open.lastIndexOf(m[2]); if (i >= 0) open.splice(i, 1); }
    }
    chunks.push(prefix + chunk + [...open].reverse().map((t) => `</${t}>`).join(''));
    reopen = open.filter((t) => tags.includes(t));
  }
  return chunks;
}

async function sendMessage(env, chatId, text, markup = null) {
  const chunks = splitTelegramHtml(text);
  const sent = [];
  for (let i = 0; i < chunks.length; i++) {
    const body = { chat_id: chatId, text: chunks[i], parse_mode: 'HTML', disable_web_page_preview: true };
    if (markup && i === chunks.length - 1) body.reply_markup = markup;
    try {
      try { sent.push(await tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendMessage', body)); }
      catch (e) {
        if (!/can't parse entities|parse entities|unsupported start tag|unclosed|entity/i.test(e.message || '')) throw e;
        const fallbackBody = { chat_id: chatId, text: chunks[i].replace(/<[^>]*>/g, ''), disable_web_page_preview: true };
        if (body.reply_markup) fallbackBody.reply_markup = body.reply_markup;
        sent.push(await tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendMessage', fallbackBody));
      }
    } catch (e) {
      // Earlier chunks are live: name them on the error so callers record a
      // partial post and dedup never invites a duplicate first chunk.
      if (sent.length) {
        e.partial = true; e._messages = [...sent];
        e.message = `partial send: ${sent.length}/${chunks.length} chunks posted (message_id ${sent.map((m) => m?.result?.message_id ?? '?').join(', ')}); chunk ${i + 1} failed: ${e.message}`;
      }
      throw e;
    }
  }
  const last = sent[sent.length - 1];
  if (last && sent.length > 1) last._messages = sent;
  return last;
}
async function sendSticker(env, chatId, stickerFileId) {
  return tgMethod(env.TELEGRAM_BOT_TOKEN, 'sendSticker', { chat_id: chatId, sticker: stickerFileId });
}

async function answerCallback(env, queryId, text = null) {
  try {
    const body = { callback_query_id: queryId };
    if (text) body.text = text;
    return await tgMethod(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', body);
  } catch (e) {
    console.log(`[CALLBACK] Silently ignoring: ${e.message}`);
    return null;
  }
}

async function editMessage(env, chatId, messageId, text, markup = null) {
  try {
    const body = { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    if (markup) body.reply_markup = markup;
    return await tgMethod(env.TELEGRAM_BOT_TOKEN, 'editMessageText', body);
  } catch (e) {
    const msg = (e.message || '').toLowerCase();
    if (msg.includes('not modified')) {
      console.log(`[EDIT] Ignoring "not modified" for msg ${messageId}`);
      return null;
    }
    throw e;
  }
}

async function getStickerFileId(env) {
  // v6.1.20: the KV cache is optional — every other store helper degrades
  // gracefully without ALERTS_KV, but this one early-returned null, so a
  // worker WITHOUT the binding could never send a sticker at all (the
  // 19:30 bundle on 2026-11-14 skipped with 'no file_id' twice). The
  // lookup + verified fallback run with or without KV now.
  try {
    const cached = env.ALERTS_KV ? await env.ALERTS_KV.get('sticker:file_id') : null;
    if (cached) {
      console.log('[STICKER] Using cached file_id');
      return cached;
    }

    console.log(`[STICKER] Fetching set: ${STICKER_SET_NAME}`);
    const set = await tgMethod(env.TELEGRAM_BOT_TOKEN, 'getStickerSet', { name: STICKER_SET_NAME });

    if (set.result?.stickers?.length > 0) {
      const fileId = set.result.stickers[0].file_id;
      if (env.ALERTS_KV) await env.ALERTS_KV.put('sticker:file_id', fileId, { expirationTtl: 2592000 });
      console.log('[STICKER] Cached new file_id:', fileId.slice(0, 20) + '...');
      return fileId;
    } else {
      // v6.1.16: the worker's getStickerSet returns an empty set at bundle
      // ticks even though the set provably holds this sticker (verified live
      // twice + the repo's own lookup returns it) — cause unknown, worker log
      // unavailable. Fall back to the verified file_id so the sticker posts
      // instead of skipping. Deliberately NOT cached in KV: if the lookup
      // ever recovers, the real first sticker is used and cached again.
      console.error('[STICKER] Set exists but empty:', STICKER_SET_NAME, '— using verified fallback file_id');
      return FALLBACK_STICKER_FILE_ID;
    }
  } catch (e) {
    console.error(`[STICKER] getStickerSet FAILED: ${e.message} | Set: ${STICKER_SET_NAME}`);
    console.error(`[STICKER] HINT: Bot must be owner/admin of sticker set "${STICKER_SET_NAME}"`);
    return FALLBACK_STICKER_FILE_ID; // thrown lookup self-heals like an empty set
  }
}

async function sendChannelStickerDetailed(env) {
  if (!env.TELEGRAM_CHANNEL_ID) return { status: 'skipped: no channel id', message_id: null };
  try {
    const fileId = await getStickerFileId(env);
    if (!fileId) return { status: 'skipped: no file_id', message_id: null };
    try {
      const sent = await sendSticker(env, env.TELEGRAM_CHANNEL_ID, fileId);
      return { status: 'sent', message_id: sent?.result?.message_id ?? null };
    } catch (e) {
      if (fileId === FALLBACK_STICKER_FILE_ID || e.code !== 400) throw e; // only a definite bad-file rejection may self-heal
      await env.ALERTS_KV?.delete('sticker:file_id').catch(() => {});
      const sent = await sendSticker(env, env.TELEGRAM_CHANNEL_ID, FALLBACK_STICKER_FILE_ID);
      return { status: 'sent', message_id: sent?.result?.message_id ?? null };
    }
  } catch (e) {
    console.error('[STICKER] Send error:', e.message);
    return { status: `error: ${e.message}`, message_id: null };
  }
}

async function sendChannelSticker(env) { return (await sendChannelStickerDetailed(env)).status; }

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 16. KEYBOARDS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function mainKeyboard(isAdminUser, lang = 'en') {
  const fa = lang === 'fa';
  const kb = fa ? [
    [{ text: '📊 قیمت‌ها' }, { text: '📈 حجم' }, { text: '🔥 ترند' }],
    [{ text: '🧠 تحلیل AI' }, { text: '🧭 ترس و طمع' }, { text: '📉 گزارش بازار' }],
    [{ text: '🚨 هشدارها' }, { text: '⚙️ تنظیمات' }, { text: '❓ راهنما' }],
  ] : [
    [{ text: '📊 Prices' }, { text: '📈 Volume' }, { text: '🔥 Trending' }],
    [{ text: '🧠 AI Analysis' }, { text: '🧭 F&G' }, { text: '📉 Market Report' }],
    [{ text: '🚨 Alerts' }, { text: '⚙️ Settings' }, { text: '❓ Help' }],
  ];
  if (isAdminUser) kb.push([{ text: fa ? '📣 پنل ادمین' : '📣 Admin Panel' }]);
  return { keyboard: kb, resize_keyboard: true };
}

function getAdminInline(mode, scenario, autoPosts, lang = 'en', richMode = 'on') {
  const m = AI_MODES[mode] || AI_MODES.normal;
  const s = SCENARIOS[scenario] || SCENARIOS.neutral;
  const autoStatus = autoPosts === 'true' ? '✅ On' : '⏸ Off';
  return {
    inline_keyboard: [
      [{ text: '──── 🌐 Language · زبان کانال ────', callback_data: 'noop' }],
      [
        { text: `🇬🇧 English${lang === 'en' ? ' ✓' : ''}`, callback_data: 'admin:lang:en' },
        { text: `🇮🇷 فارسی${lang === 'fa' ? ' ✓' : ''}`, callback_data: 'admin:lang:fa' },
      ],
      [{ text: '──── 📤 Send to Channel ────', callback_data: 'noop' }],
      [
        { text: '📈 Price', callback_data: 'send_price' },
        { text: '🌅 Brief', callback_data: 'send_brief' },
        { text: '🧠 Flagship', callback_data: 'send_flagship' },
      ],
      [
        { text: '🗓 Macro Cal', callback_data: 'send_macro' },
        { text: '🚀 Movers', callback_data: 'send_movers' },
        { text: '🗓 Weekly', callback_data: 'send_weekly' },
      ],
      [
        { text: '📉 Volume', callback_data: 'send_volume' },
        { text: '🔥 Trending', callback_data: 'send_trending' },
        { text: '🧭 F&G', callback_data: 'send_fng' },
      ],
      [
        { text: '⚡ Futures', callback_data: 'send_futures' },
        { text: '🤖 AI (legacy)', callback_data: 'send_ai' },
        { text: '📊 All', callback_data: 'send_all' },
      ],
      [{ text: '──── AI Configuration ────', callback_data: 'noop' }],
      [
        { text: `🤖 ${m}`, callback_data: 'admin:ai_mode' },
        { text: `🎛 ${s}`, callback_data: 'admin:scenario' },
      ],
      [
        { text: '🧪 Custom Prompt', callback_data: 'admin:custom' },
        { text: '📤 Resend Last', callback_data: 'admin:resend' },
      ],
      [{ text: '──── System ────', callback_data: 'noop' }],
      [
        { text: '🤖 AI Status', callback_data: 'admin:ai_status' },
        { text: '📊 API Status', callback_data: 'admin:api_status' },
      ],
      [
        { text: `✨ Rich: ${richMode === 'off' ? '❌ Off' : '✅ On'}`, callback_data: 'admin:rich_toggle' },
        { text: `⏸ Auto: ${autoStatus}`, callback_data: 'admin:auto_posts' },
      ],
      [{ text: '🔙 Back to Menu', callback_data: 'back_main' }],
    ],
  };
}

const aiModeInline = {
  inline_keyboard: [
    [{ text: '🤖 Normal', callback_data: 'set_mode:normal' }, { text: '⚡ Deep', callback_data: 'set_mode:deep' }],
    [{ text: '🎯 Short Signal', callback_data: 'set_mode:short' }, { text: '🧠 Emotion', callback_data: 'set_mode:emotion' }],
    [{ text: '🔙 Back to Admin', callback_data: 'admin:page:main' }],
  ],
};

const scenarioInline = {
  inline_keyboard: [
    [{ text: '🚀 Bullish', callback_data: 'set_scenario:bullish' }, { text: '💀 Bearish', callback_data: 'set_scenario:bearish' }],
    [{ text: '⚖️ Neutral', callback_data: 'set_scenario:neutral' }, { text: '🧨 Volatile', callback_data: 'set_scenario:volatile' }],
    [{ text: '🔙 Back to Admin', callback_data: 'admin:page:main' }],
  ],
};

function alertsInline(states) {
  const rows = [];
  for (const [coinId, cfg] of Object.entries(ALERT_PRESETS)) {
    const c = COINS[coinId]; if (!c) continue;
    const aboveKey = `${coinId}:above`, belowKey = `${coinId}:below`;
    const aboveOn = states[aboveKey] ? '🟢' : '⚪️', belowOn = states[belowKey] ? '🔴' : '⚪️';
    rows.push([
      { text: `${aboveOn} ${c.symbol} 🚀 +${cfg.pct}% (24h)`, callback_data: `toggle:${aboveKey}` },
      { text: `${belowOn} ${c.symbol} 📉 -${cfg.pct}% (24h)`, callback_data: `toggle:${belowKey}` },
    ]);
  }
  rows.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}

export { tgMethod, sendMessage, sendRich, sendPoll, sendSticker, answerCallback, editMessage, getStickerFileId, sendChannelSticker, sendChannelStickerDetailed, splitTelegramHtml, copyToAdmin, mainKeyboard, getAdminInline, aiModeInline, scenarioInline, alertsInline };
