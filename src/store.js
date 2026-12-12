// TradeAgent IV — KV storage: snapshots, config, user state, dedup.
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
// 14. DEDUP — v3 FIX (10min Gap + 5min Lock + Race-Proof)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const DEDUP_SKIPPED = 'dedup-skipped';

function sendOutcome(res) {
  if (res === DEDUP_SKIPPED) return 'dedup';
  if (!res || (Array.isArray(res) && !res.length)) return 'no post';
  const list = Array.isArray(res) ? res : [res];
  return list.some((r) => r?.result?.message_id || r?._messages?.some((m) => m?.result?.message_id)) ? 'sent' : 'unknown';
}

async function dedupSend(env, type, fn) {
  if (!env.ALERTS_KV) { console.log(`[DEDUP] KV not available, running ${type}`); return await fn(); }
  const key = `dedup:send:${type}`, lockKey = `dedup:lock:${type}`, now = Date.now();
  const token = globalThis.crypto?.randomUUID?.() || `${now}-${Math.random()}`;
  const freshStamp = async () => { const v = await env.ALERTS_KV.get(key); return v && now - parseInt(v) < 600000; };
  const readLock = async () => { const v = await env.ALERTS_KV.get(lockKey); if (!v) return null; try { return JSON.parse(v); } catch { return { ts: parseInt(v), token: null }; } };
  if (await freshStamp()) return DEDUP_SKIPPED;
  const lock = await readLock();
  if (lock?.ts && now - lock.ts < 300000) return DEDUP_SKIPPED; // best-effort: KV is not CAS
  await env.ALERTS_KV.put(lockKey, JSON.stringify({ ts: now, token }), { expirationTtl: 300 });
  if (await freshStamp()) { try { await env.ALERTS_KV.delete(lockKey); } catch {} return DEDUP_SKIPPED; }
  let result;
  try { result = await fn(); }
  catch (e) {
    // A partial chunked post is already live: stamp it like a send, or the
    // next attempt duplicates the chunks that landed.
    try { if (e?._messages?.length) await env.ALERTS_KV.put(key, now.toString(), { expirationTtl: 900 }); } catch {}
    try { await env.ALERTS_KV.delete(lockKey); } catch {}
    throw e;
  }
  // The post may already be live: bookkeeping failure must never turn it
  // into a reported no-post or invite an immediate duplicate retry here.
  try {
    if (result && !(Array.isArray(result) && !result.length)) await env.ALERTS_KV.put(key, now.toString(), { expirationTtl: 900 });
    const current = await readLock();
    if (!current?.token || current.token === token) await env.ALERTS_KV.delete(lockKey);
  } catch (e) { console.error(`[DEDUP] post-send bookkeeping for ${type} failed:`, e.message); }
  return result;
}
export { storeSnapshot, getSnapshot, getConfig, setConfig, getUserState, setUserState, DEDUP_SKIPPED, dedupSend, sendOutcome, putMarketState, getMarketState, kvGetJSON, kvPutJSON };
