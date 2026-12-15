// TradeAgent IV — KV storage: snapshots, config, user state, dedup.
import { safeReportText } from './reports.js';
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 13. SNAPSHOT & CONFIG KV
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function storeSnapshot(env, data) {
  if (!env.ALERTS_KV) return;
  try {
    // Dated key = real "yesterday" for the next day; legacy key kept for compat.
    await env.ALERTS_KV.put(`snapshot:${data.date}`, JSON.stringify(data), { expirationTtl: 259200 });
    await env.ALERTS_KV.put('snapshot:yesterday', JSON.stringify(data));
  } catch (e) {}
}

// ── Market State (v6 §1): latest + hourly history in KV ──────────────
async function putMarketState(env, s) {
  if (!env.ALERTS_KV) return;
  try {
    const body = JSON.stringify(s);
    await env.ALERTS_KV.put('state:latest', body);
    const hour = new Date(s.ts).toISOString().slice(0, 13);
    await env.ALERTS_KV.put(`state:hist:${hour}`, body, { expirationTtl: 604800 });
  } catch (e) {}
}

async function getMarketState(env) {
  if (!env.ALERTS_KV) return null;
  try {
    const raw = await env.ALERTS_KV.get('state:latest');
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

// Generic JSON KV helpers (v6 records: scenarios, watcher markers).
async function kvGetJSON(env, key) {
  if (!env.ALERTS_KV) return null;
  try { const raw = await env.ALERTS_KV.get(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

async function kvPutJSON(env, key, value, ttl = null) {
  if (!env.ALERTS_KV) return;
  try { await env.ALERTS_KV.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined); } catch (e) { console.error(`[KV] put ${key} failed:`, e.message); }
}

async function getSnapshot(env) {
  if (!env.ALERTS_KV) return null;
  try {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const raw = (await env.ALERTS_KV.get(`snapshot:${yesterday}`)) || (await env.ALERTS_KV.get('snapshot:yesterday'));
    const snap = raw ? JSON.parse(raw) : null;
    return snap?.date === yesterday ? snap : null; // legacy key may be days old
  } catch (e) { return null; }
}

async function getConfig(env, key, def) {
  if (!env.ALERTS_KV) return def;
  try {
    const v = await env.ALERTS_KV.get(`cfg:${key}`);
    return v || def;
  } catch (e) { return def; }
}

async function setConfig(env, key, value) {
  if (!env.ALERTS_KV) return false;
  try { await env.ALERTS_KV.put(`cfg:${key}`, value); return true; }
  catch (e) { console.error(`[KV] config ${key} failed:`, e.message); return false; }
}

async function getUserState(env, userId) {
  if (!env.ALERTS_KV) return null;
  try {
    return await env.ALERTS_KV.get(`state:${userId}`);
  } catch (e) { return null; }
}

async function setUserState(env, userId, value, ttl = null) {
  if (!env.ALERTS_KV) return;
  try {
    if (value) await env.ALERTS_KV.put(`state:${userId}`, value, ttl ? { expirationTtl: ttl } : undefined);
    else await env.ALERTS_KV.delete(`state:${userId}`);
  } catch (e) {}
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 14. DEDUP — 10min gap + renewed best-effort KV lock (KV is not CAS)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const DEDUP_SKIPPED = 'dedup-skipped';

function sendOutcome(res) {
  if (res === DEDUP_SKIPPED) return 'dedup';
  if (!res || (Array.isArray(res) && !res.length)) return 'no post';
  const list = Array.isArray(res) ? res : [res];
  return list.some((r) => r?.result?.message_id || r?._messages?.some((m) => m?.result?.message_id)) ? 'sent' : 'unknown';
}

async function recordProductRun(env, type, outcome, result = null, error = null) {
  try {
    const ts = Date.now();
    const list = Array.isArray(result) ? result : result ? [result] : [];
    const messageIds = list.flatMap((r) => [r?.result?.message_id, ...(r?._messages || []).map((m) => m?.result?.message_id)]).filter(Boolean);
    await kvPutJSON(env, `product:run:${new Date(ts).toISOString()}:${type}`, {
      ts, type, outcome, message_ids: [...new Set(messageIds)],
      error: error ? safeReportText(error.message || error, 300) : null,
    }, 30 * 86400);
  } catch {}
}

async function dedupSend(env, type, fn, { lockMs = 300000, renewMs = 60000 } = {}) {
  if (!env.ALERTS_KV) { console.log(`[DEDUP] KV not available, running ${type}`); return await fn(); }
  const key = `dedup:send:${type}`, lockKey = `dedup:lock:${type}`;
  const token = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  const freshStamp = async () => { const v = await env.ALERTS_KV.get(key); return v && Date.now() - parseInt(v) < 600000; };
  const readLock = async () => { const v = await env.ALERTS_KV.get(lockKey); if (!v) return null; try { return JSON.parse(v); } catch { return { ts: parseInt(v), token: null }; } };
  const writeLock = () => env.ALERTS_KV.put(lockKey, JSON.stringify({ ts: Date.now(), token }), { expirationTtl: Math.max(60, Math.ceil(lockMs / 1000)) });
  const deleteOwnLock = async () => { const current = await readLock(); if (!current?.token || current.token === token) await env.ALERTS_KV.delete(lockKey); };
  const skipped = async () => { await recordProductRun(env, type, 'dedup_skipped'); return DEDUP_SKIPPED; };
  if (await freshStamp()) return await skipped();
  const lock = await readLock();
  if (lock?.ts && Date.now() - lock.ts < lockMs) return await skipped(); // best-effort: KV is not CAS
  await writeLock();
  if (await freshStamp()) { try { await deleteOwnLock(); } catch {} return await skipped(); }
  // Slow AI / Send All can outlive five minutes. Renew only our own lock;
  // a successor's token is never refreshed or deleted by this run.
  const renewal = setInterval(async () => {
    try { if ((await readLock())?.token === token) await writeLock(); } catch {}
  }, renewMs);
  renewal?.unref?.();
  let result;
  try { result = await fn(); }
  catch (e) {
    clearInterval(renewal);
    // A partial chunked post is already live: stamp it like a send, or the
    // next attempt duplicates the chunks that landed.
    try { if (e?._messages?.length || e?.ambiguous) await env.ALERTS_KV.put(key, String(Date.now()), { expirationTtl: 900 }); } catch {}
    try { await deleteOwnLock(); } catch {}
    await recordProductRun(env, type, e?.partial ? 'partial' : e?.ambiguous ? 'unknown' : 'failed', e?._messages || null, e);
    throw e;
  }
  clearInterval(renewal);
  // The post may already be live: bookkeeping failure must never turn it
  // into a reported no-post or invite an immediate duplicate retry here.
  // Stamp completion, not start, so a long job keeps its full 10min gap.
  try {
    if (result && !(Array.isArray(result) && !result.length)) await env.ALERTS_KV.put(key, String(Date.now()), { expirationTtl: 900 });
    await deleteOwnLock();
  } catch (e) { console.error(`[DEDUP] post-send bookkeeping for ${type} failed:`, e.message); }
  await recordProductRun(env, type, sendOutcome(result), result);
  return result;
}
export { storeSnapshot, getSnapshot, getConfig, setConfig, getUserState, setUserState, DEDUP_SKIPPED, dedupSend, recordProductRun, sendOutcome, putMarketState, getMarketState, kvGetJSON, kvPutJSON };
