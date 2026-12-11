// TradeAgent IV — AI layer: Gemini chain, OpenRouter fallback, cache, circuit breaker, prompt.
import { GEMINI_URL, GEMINI_FALLBACK_URL, OPENROUTER_URL, GROQ_URL, COINS } from './config.js';
import { fetchWithTimeout, cleanMarkdown, fmt, getShortModelName, hashPrompt } from './utils.js';
import { getConfig, setConfig } from './store.js';
import { newsTopics } from './state.js';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 10. AI CACHE & CIRCUIT BREAKER — [FIX v4.2.7] ADDED MISSING FUNCTIONS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function getAICache(env, hash) {
  if (!env.ALERTS_KV) return null;
  try {
    const raw = await env.ALERTS_KV.get(`ai:cache:${hash}`);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.error('[AI CACHE] Get error:', e.message);
    return null;
  }
}

async function setAICache(env, hash, result) {
  if (!env.ALERTS_KV) return;
  try {
    await env.ALERTS_KV.put(`ai:cache:${hash}`, JSON.stringify(result), { expirationTtl: 28800 });
  } catch (e) {
    console.error('[AI CACHE] Set error:', e.message);
  }
}

async function isCircuitOpen(env, name) {
  if (!env.ALERTS_KV) return false;
  try {
    const raw = await env.ALERTS_KV.get(`circuit:${name}`);
    if (!raw) return false;
    const data = JSON.parse(raw);
    return Date.now() < data.until;
  } catch (e) { return false; }
}

async function tripCircuit(env, name, durationMs = 300000) {
  if (!env.ALERTS_KV) return;
  try {
    await env.ALERTS_KV.put(`circuit:${name}`, JSON.stringify({ until: Date.now() + durationMs }), { expirationTtl: 600 });
    console.log(`[CIRCUIT] ${name} tripped for ${durationMs}ms`);
  } catch (e) {}
}

async function closeCircuit(env, name) {
  if (!env.ALERTS_KV) return;
  try {
    await env.ALERTS_KV.delete(`circuit:${name}`);
  } catch (e) {}
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 11. AI LAYER — Strict validation + Gemini 3.5 primary
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// Failure diagnostics: one short line per failed/skipped provider attempt,
// reset at the start of every getAIAnalysis call. Senders surface these in
// the admin failure notify so a silent post explains itself.
let lastAIFailureReasons = [];
// v6.1.30: which providers failed this chain run (skip-key names), so the
// flagship retry can rotate past deterministic failures (Workers AI 25s
// timeout, Nemotron aborted at the wall) instead of re-running the exact
// chain that just died — Dec 8/9/10. Gemini is reported too; the caller
// decides (a 503 is transient — Dec 11 13:00 the Gemini retry saved it).
let lastAIFailedSources = new Set();
// Subset that timed out / was aborted at the wall — the deterministic
// failures a retry must not re-run (an invalid draft may differ on retry).
let lastAITimedOutSources = new Set();
function getLastAIFailedSources() { return [...lastAIFailedSources]; }
function getLastAITimedOutSources() { return [...lastAITimedOutSources]; }
// v6.1.26: the last draft the chain validated and rejected in-flight, with
// its errors — so the caller can still record and notify with the real
// diagnosis when the chain returns nothing (otherwise the slot dies as
// 'AI returned no result' with no draft and no errors).
let lastAIValidation = null;
function getLastAIValidation() { return lastAIValidation; }
// Google geo-blocks the Gemini API by the Worker's egress location, which
// varies per run: one 400 'User location is not supported' means EVERY
// Gemini call from this isolate will 400. Memoize it so later Gemini steps
// skip instantly instead of burning the chain deadline (v6.1.6).
let geminiGeoBlockedUntil = 0;
// Test-only: drop the geo-block memo. It is module-level and lives for the
// whole test process — without this, a test that needs Gemini after the
// geo-block test would be skipped for 30 minutes of process time.
function __resetGeminiGeoBlock() { geminiGeoBlockedUntil = 0; }
function noteAIFailure(line) {
  lastAIFailureReasons.push(line);
  const head = String(line).split(':')[0].toLowerCase();
  let src = null;
  if (head.startsWith('gemini')) src = 'Gemini';
  else if (head.startsWith('workers-ai')) src = 'Workers AI';
  else if (head.startsWith('groq')) src = 'Groq';
  else if (head.includes('nemotron')) src = 'Nemotron';
  else if (head.includes('gemma')) src = 'Gemma';
  if (src) {
    lastAIFailedSources.add(src);
    if (/timeout|aborted/i.test(line)) lastAITimedOutSources.add(src);
  }
}
function getLastAIFailureReasons() { return [...lastAIFailureReasons]; }
const shortErr = (s) => String(s || '').replace(/\s+/g, ' ').slice(0, 80);

// Returns '' when valid, otherwise a short reason (same checks, same order
// as the old boolean validator).
// Models answer in different markup dialects (HTML <b>, markdown **, ##
// headings, bare heading lines). Judge the CONTENT, not the dialect:
// normalize to the canonical <b> form before counting sections — a draft
// rejected only for its markup was the v6.1.6 'only 1 section' failure.
const AI_SECTIONS = ['Market Overview', 'Bullish Factors', 'Bearish Factors', 'Risk Factors', 'Sector Rotation', 'Tomorrow Watchlist', 'Conclusion'];
function normalizeForValidation(text) {
  let t = cleanMarkdown(text);
  for (const name of AI_SECTIONS) {
    t = t.replace(new RegExp(`^\\s*${name}\\s*:?\\s*$`, 'gim'), `<b>${name}</b>`);
  }
  return t;
}

function aiValidationReason(text) {
  if (!text || typeof text !== 'string') return 'empty response';
  const trimmed = text.trim();

  // Must be reasonably long (AI often returns short garbage on errors)
  if (trimmed.length < 200) return `too short (${trimmed.length} chars)`;

  // Must have at least 3 sections (Market Overview + 2 more), any dialect
  const norm = normalizeForValidation(trimmed);
  const sectionCount = (norm.match(/<b>[^<]+<\/b>/g) || []).length;
  if (sectionCount < 3) return `only ${sectionCount} section${sectionCount === 1 ? '' : 's'}`;

  // Must have Persian separator OR Persian content
  const hasPersian = trimmed.includes('---PERSIAN---') ||
                     trimmed.includes('خلاصه') ||
                     /[؀-ۿ]/.test(trimmed);
  if (!hasPersian) return 'no Persian section';

  // Must have conclusion
  const hasConclusion = norm.includes('Conclusion') || trimmed.includes('نتیجه') || trimmed.includes('جمع‌بندی');
  if (!hasConclusion) return 'no conclusion';

  return '';
}

// Raw-mode floor (v6.1.17): the flagship/flash callers use raw mode, where
// acceptance was ANY non-empty string — so a 62-char Nemotron stub counted
// as SUCCESS and stopped the chain before Gemma/free were ever tried. The
// floor sits between the observed 62-char degenerate stub and the shortest
// legitimate raw output (a flash analysis: ~115 chars in tests, typically
// 150+ live); anything shorter is not an analysis in any product. Structure
// is the caller's validator's job — a 150-char flagship stub still fails
// validation and the retry rotates to another provider.
const MIN_RAW_DRAFT_LEN = 100;
function isRawDraftUsable(text) {
  return !!text && typeof text === 'string' && text.trim().length >= MIN_RAW_DRAFT_LEN;
}

// v6.1.26: a raw draft cut off mid-generation (Dec 5 13:00: Gemini's
// 700-char flagship draft stopped mid-sentence) used to count as chain
// success, so the chain stopped and the attempt died on the caller's
// validation with no provider left to try. A draft that fails ONLY because
// its tail is missing gets one same-provider continuation; anything else
// is a provider failure and the chain moves on. Returns the validated
// text, or null.
function buildCompletionPrompt(prompt, partial) {
  return `${prompt}\n\nIMPORTANT: Your previous response was cut off mid-sentence before finishing. Continue it EXACTLY from where it stopped — do not repeat anything already written, do not restart, do not add any preamble. Complete every remaining section in the same format.\n\nCUT-OFF RESPONSE (ends mid-sentence):\n${partial}\n\nCONTINUATION:`;
}

function joinPartial(head, tail) {
  const t = String(tail || '').trim();
  if (!t) return head.trim();
  return `${head.trimEnd()} ${t}`;
}

async function finishDraft(name, text, validateDraft, complete, source) {
  const chk = validateDraft(text);
  if (chk.ok) return text.trim();
  if (!chk.truncated) {
    noteAIFailure(`${name}: invalid draft (${(chk.errors || [])[0] || 'validation failed'})`);
    // The chain rejected this draft — keep it for the caller's failure
    // record/notice, so the slot still names the draft, its errors and the
    // provider that produced it. `source` is the display source the chain
    // would have returned on success (Gemini / Workers AI / Groq / the
    // OpenRouter model family), not the internal `name`.
    lastAIValidation = { errors: chk.errors || [], draft: text, truncated: false, source: source || name };
    return null;
  }
  const cont = await complete();
  if (!cont) {
    noteAIFailure(`${name}: truncated draft, no budget left to complete`);
    lastAIValidation = { errors: chk.errors || [], draft: text, truncated: true, source: source || name };
    return null;
  }
  const joined = joinPartial(text, cont);
  const joinedChk = validateDraft(joined);
  if (joinedChk.ok) return joined;
  noteAIFailure(`${name}: truncated draft, completion did not validate`);
  lastAIValidation = { errors: joinedChk.errors || [], draft: text, truncated: true, source: source || name };
  return null;
}

function isValidAIResponse(text) {
  const reason = aiValidationReason(text);
  if (reason) console.log('[AI] Invalid response:', reason);
  return reason === '';
}

async function tryGeminiDirect(env, prompt, modelUrl, name, raw = false, opts = {}) {
  if (!env.GEMINI_API_KEY) {
    console.log(`[AI] ${name} skipped: No GEMINI_API_KEY`);
    noteAIFailure(`${name}: no key`);
    return null;
  }
  if (Date.now() < geminiGeoBlockedUntil) {
    console.log(`[AI] ${name} skipped: Gemini geo-blocked from this location`);
    noteAIFailure(`${name}: skipped (Gemini geo-blocked)`);
    return null;
  }
  if (await isCircuitOpen(env, name)) {
    console.log(`[AI] ${name} circuit OPEN, skipping`);
    noteAIFailure(`${name}: circuit open`);
    return null;
  }
  try {
    console.log(`[AI] Trying Gemini direct: ${name}...`);
    const res = await fetchWithTimeout(modelUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 8192, ...(opts.thinkingLevel ? { thinkingConfig: { thinkingLevel: opts.thinkingLevel } } : {}) }
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }, opts.timeoutMs || 20000);
    
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${txt.slice(0, 100)}`);
    }
    
    const data = await res.json();
    console.log(`[AI] ${name} raw:`, JSON.stringify(data).slice(0, 250));
    
    let text = null;
    if (data?.candidates?.[0]?.content?.parts?.[0]?.text) {
      text = data.candidates[0].content.parts[0].text;
    } else if (data?.candidates?.[0]?.content?.parts) {
      text = data.candidates[0].content.parts.map(p => p.text).join('');
    }
    
    if (raw) {
      // Raw mode: the caller's validator judges structure, but a degenerate
      // stub (<200 chars) is a provider failure, not a draft — the chain
      // must move on to the next provider instead of accepting it.
      if (isRawDraftUsable(text)) {
        // ...but a MAX_TOKENS finish means the draft was cut off at the cap —
        // record it so the caller can tell truncation from a format skip.
        if (data?.candidates?.[0]?.finishReason === 'MAX_TOKENS') noteAIFailure(`${name}: truncated at max_tokens`);
        if (opts.validateDraft) {
          const done = await finishDraft(name, text, opts.validateDraft, async () => {
            const remain = opts.deadline ? opts.deadline - Date.now() : 12000;
            if (remain < 3000) return null;
            return await tryGeminiDirect(env, buildCompletionPrompt(prompt, text), modelUrl, name, true, { timeoutMs: Math.min(12000, remain), ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
          }, 'Gemini');
          if (done) {
            console.log(`[AI] ${name} SUCCESS (raw, validated), length:`, done.length);
            await closeCircuit(env, name);
            return done;
          }
          return null;
        }
        console.log(`[AI] ${name} SUCCESS (raw), length:`, text.length);
        await closeCircuit(env, name);
        return text.trim();
      }
      console.log(`[AI] ${name} returned empty text`);
      noteAIFailure(`${name}: invalid response (${aiValidationReason(text)})`);
      return null;
    }

    if (isValidAIResponse(text)) {
      console.log(`[AI] ${name} SUCCESS, length:`, text.length);
      await closeCircuit(env, name);
      return cleanMarkdown(text.trim());
    }

    console.log(`[AI] ${name} returned empty/invalid text:`, text ? `"${text.slice(0, 50)}..."` : 'null');
    const finishReason = data?.candidates?.[0]?.finishReason;
    noteAIFailure(`${name}: invalid response (${finishReason === 'MAX_TOKENS' ? 'truncated (MAX_TOKENS)' : aiValidationReason(text)})`);
    return null;
  } catch (e) {
    console.error(`[AI] ${name} fail:`, e.message);
    if (e.message.includes('User location is not supported')) {
      geminiGeoBlockedUntil = Date.now() + 30 * 60000;
      noteAIFailure(`${name}: geo-blocked (Gemini API not supported from the worker's egress location)`);
    } else {
      noteAIFailure(`${name}: ${shortErr(e.message)}`);
    }
    if (e.message.includes('429') || e.message.includes('quota') || e.message.includes('exceeded') || e.message.includes('Rate limit')) {
      console.log(`[AI] ${name} 429/quota → tripping circuit`);
      await tripCircuit(env, name);
    }
    return null;
  }
}

async function getAIAnalysis(env, prompt, opts = {}) {
  lastAIFailureReasons = [];
  lastAIFailedSources = new Set();
  lastAITimedOutSources = new Set();
  lastAIValidation = null;
  // Raw mode (v6 flagship/flash): no legacy format gate — the caller's own
  // validator judges the draft — and the legacy cache is neither read nor
  // written, so raw drafts never enter or are served from it.
  const raw = !!opts?.raw;
  const promptHash = raw ? null : await hashPrompt(prompt);
  // v6.1.17: providers that produced a rejected draft are skipped on retry —
  // the retry must rotate to a different provider, not re-run the identical
  // chain (same order, same first-live-provider, temp 0.3 ≈ same output).
  const skip = new Set(opts?.skipSources || []);
  // v6.1.19: skip entries arrive in mixed forms — raw model IDs from older
  // callers, short family names from result.source — so index both forms.
  for (const s of [...skip]) skip.add(getShortModelName(s));

  if (!raw) {
    const cached = await getAICache(env, promptHash);
    if (cached) {
      console.log('[AI] Cache hit for hash:', promptHash);
      return cached;
    }
  }

  // Chain (v6.1.18 order, owner's call): Google's own API is the PRIMARY —
  // the GEMINI_API_KEY secret is registered, so Gemini direct is tried
  // first and the chain falls back only when Google has no capacity (geo-
  // block 400, 503, quota). Workers AI is the same-platform anchor right
  // behind it; every step is a different infrastructure, Gemini is
  // geo-aware, and steps whose binding/secret is absent skip silently. One
  // global deadline bounds the chain; every step gets min(cap, rest).
  // v6.1.23: callers may pass one absolute deadline (opts.deadline) shared
  // across attempts — the flagship shares a single 120s budget for attempt
  // 1 + retry (Nov 21: a fresh 90s retry pushed the tick past 3 min and
  // died with no record, no notice, no post). Default stays 90s.
  const deadline = opts?.deadline || Date.now() + 90000;
  const remain = () => deadline - Date.now();
  if (remain() <= 0) { console.log('[AI] deadline already exhausted, skipping chain'); return null; }
  // v6.1.29 hard wall: the per-step caps are min(cap, remain()), yet Dec 6
  // 13:00 attempt 1 ran ~115s against a 55s deadline and the retry never
  // opened — a step that ignores its own timeout must not stall the chain.
  // One AbortController bounds every fetch in this chain; it fires at the
  // deadline and each step's fetch aborts (body included). The timer is
  // intentionally never cleared: it fires at most once and aborting a
  // finished controller is a no-op.
  const chainAbort = new AbortController();
  setTimeout(() => chainAbort.abort(), Math.max(0, remain()));
  const chainSignal = chainAbort.signal;
  // v6.1.30 root cause (Dec 8 + Dec 9 + Dec 10, again Dec 11 13:00
  // attempt 1): caps 15+25+18 = 58s against a 60s attempt meant Gemini
  // 3.6, Gemma and openrouter/free NEVER got a real chance — the admin
  // notice listed exactly three failures because steps 5-6 never ran.
  // Now every step's cap leaves a reserve for the steps after it, so the
  // whole chain fits one attempt: 12+16+10+7+9+7 = 61 ≈ 60, and a fast
  // 503 hands its unused seconds to the later steps via remain().
  const stepCap = (cap, reserve) => Math.max(2000, Math.min(cap, remain() - reserve));
  // v6.1.31: the cap must bound the BODY read too. fetchWithTimeout clears
  // its internal timer when headers arrive, so a provider that sends
  // headers then stalls the body ran to the chain wall (Dec 11 21:00
  // attempt 1: Nemotron 'operation was aborted', steps 5-6 never ran,
  // despite the v6.1.30 reserves). A per-step signal stays wired through
  // res.json()/res.text() via fetchWithTimeout's external listener.
  const stepSignal = (capMs) => AbortSignal.any([chainSignal, AbortSignal.timeout(capMs)]);
  const geminiResult = async (t) => {
    const result = { text: t, source: 'Gemini' };
    if (!raw) await setAICache(env, promptHash, result);
    await setConfig(env, 'last_ai_provider', 'Gemini');
    await setConfig(env, 'last_ai_time', fmt.time());
    return result;
  };
  const accept = async (t, source) => {
    const result = { text: raw ? t.trim() : cleanMarkdown(t.trim()), source };
    if (!raw) await setAICache(env, promptHash, result);
    await setConfig(env, 'last_ai_provider', source);
    await setConfig(env, 'last_ai_time', fmt.time());
    return result;
  };

  // STEP 1: Gemini 3.5 Flash-Lite direct — Google's own API, first.
  // v6.1.26: the flagship passes its validator (opts.validateDraft), so a
  // truncated draft is completed in place instead of ending the chain.
  const geminiCap = stepCap(12000, 49000);
  let text = skip.has('Gemini') ? null : await tryGeminiDirect(env, prompt, GEMINI_URL, 'gemini-3.5-flash-lite', raw, { timeoutMs: geminiCap, validateDraft: opts.validateDraft, deadline, signal: stepSignal(geminiCap) });
  if (text) return await geminiResult(text);

  // STEP 2: Workers AI Qwen3.8 27B — same platform, cannot geo-block.
  // v6.1.30: 16s cap + 1200 max_tokens (was 25s/2048). It timed out at
  // BOTH 15s and 25s on flagship prompts — a 27B reasoning model does not
  // finish this prompt in any cap the 60s attempt can afford, so the cap
  // now bounds the damage and the reserve keeps steps 4-6 alive. Shorter
  // prompts (daily/flash) still get a real chance inside 16s.
  const wai = !skip.has('Workers AI') && remain() > 3000 ? await tryWorkersAI(env, prompt, raw, stepCap(16000, 33000), { validateDraft: opts.validateDraft, deadline }) : null;
  if (wai) return await accept(wai, 'Workers AI');

  // STEP 3: Groq Llama 3.3 70B — separate infra, ~280 tok/s.
  const groqCap = stepCap(10000, 33000);
  const groq = !skip.has('Groq') && remain() > 3000 ? await tryGroq(env, prompt, raw, groqCap, { validateDraft: opts.validateDraft, deadline, signal: stepSignal(groqCap) }) : null;
  if (groq) return await accept(groq, 'Groq');

  // STEP 4: OpenRouter Nemotron Ultra (reasoning tamed: low effort, 8192 cap).
  const orNemotron = await tryOpenRouter(env, prompt, ['nvidia/nemotron-3-ultra-550b-a55b:free'], raw, promptHash, deadline, skip, opts.validateDraft, chainSignal, [10000], 23000);
  if (orNemotron) return orNemotron;

  // STEP 5: Gemini 3.6 Flash — skipped instantly while geo-blocked.
  if (!skip.has('Gemini') && remain() > 4000) {
    const fbCap = stepCap(7000, 16000);
    text = await tryGeminiDirect(env, prompt, GEMINI_FALLBACK_URL, 'gemini-3.6-flash', raw, { timeoutMs: fbCap, thinkingLevel: 'low', validateDraft: opts.validateDraft, deadline, signal: stepSignal(fbCap) });
    if (text) return await geminiResult(text);
  }

  // STEP 6: OpenRouter final net — Gemma 4 31B, then the free auto-router.
  const orFree = await tryOpenRouter(env, prompt, ['google/gemma-4-31b-it:free', 'openrouter/free'], raw, promptHash, deadline, skip, opts.validateDraft, chainSignal, [9000, 7000], 0);
  if (orFree) return orFree;

  console.log('[AI] All AI sources failed');
  return null;
}

// One extraction for every OpenAI-shaped API (OpenRouter, Groq): content
// may be a string, an array of parts, or absent while an error rides along
// in a 200 body. v6.1.4 read only the string form and called the rest
// 'empty response'.
function extractChatText(data) {
  if (data?.error) return { text: null, error: data.error.message || 'provider error', finish: null };
  const msg = data?.choices?.[0]?.message;
  let text = null;
  if (typeof msg?.content === 'string') text = msg.content;
  else if (Array.isArray(msg?.content)) text = msg.content.map((p) => p?.text || '').join('');
  return { text: text && text.trim() ? text : null, error: null, finish: data?.choices?.[0]?.finish_reason || null };
}

const WAI_MODEL = '@cf/qwen/qwen3.8-27b';
const GROQ_MODEL = 'llama-3.3-70b-versatile';

// Cloudflare Workers AI runs on the same platform as the Worker itself:
// it cannot be geo-blocked or capacity-starved the way external APIs are,
// which makes it the chain's reliability anchor. Active only when the AI
// binding exists (dashboard step); silently skipped until then.
async function tryWorkersAI(env, prompt, raw, timeoutMs, opts = {}) {
  if (!env.AI) return null;
  try {
    console.log('[AI] Trying Workers AI: Qwen3.8 27B...');
    const data = await Promise.race([
      env.AI.run(WAI_MODEL, { messages: [{ role: 'user', content: `/no_think\n${prompt}` }], max_tokens: 1200, temperature: 0.3 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs)),
    ]);
    const text = data?.response ?? data?.result?.response ?? null;
    if (raw ? isRawDraftUsable(text) : isValidAIResponse(text)) {
      if (raw && opts.validateDraft) {
        const done = await finishDraft('workers-ai', text, opts.validateDraft, async () => {
          const remain = opts.deadline ? opts.deadline - Date.now() : 12000;
          if (remain < 3000) return null;
          return await tryWorkersAI(env, buildCompletionPrompt(prompt, text), true, Math.min(12000, remain), {});
        }, 'Workers AI');
        if (done) {
          console.log('[AI] Workers AI SUCCESS (raw, validated), length:', done.length);
          return done;
        }
        return null;
      }
      console.log('[AI] Workers AI SUCCESS, length:', text.length);
      return text;
    }
    noteAIFailure(`workers-ai: invalid response (${aiValidationReason(text)})`);
    return null;
  } catch (e) {
    console.error('[AI] workers-ai fail:', e.message);
    noteAIFailure(`workers-ai: ${shortErr(e.message)}`);
    return null;
  }
}

// Groq (OpenAI-shaped, separate infra, very fast). Active only when the
// GROQ_API_KEY secret exists; silently skipped until then.
async function tryGroq(env, prompt, raw, timeoutMs, opts = {}) {
  if (!env.GROQ_API_KEY) return null;
  try {
    console.log('[AI] Trying Groq: Llama 3.3 70B...');
    const res = await fetchWithTimeout(GROQ_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: GROQ_MODEL, messages: [{ role: 'user', content: prompt }], max_tokens: 8192, temperature: 0.3 }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }, timeoutMs);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${errText.slice(0, 100)}`);
    }
    const { text, error, finish } = extractChatText(await res.json());
    if (error) throw new Error(error);
    if (raw ? isRawDraftUsable(text) : isValidAIResponse(text)) {
      // Raw mode: a non-empty draft passes, but a finish_reason of 'length'
      // means the model was cut off at the token cap — the caller's validator
      // will reject the tail-less draft, so record the cause here.
      if (raw && finish === 'length') noteAIFailure('groq: truncated at max_tokens');
      if (raw && opts.validateDraft) {
        const done = await finishDraft('groq', text, opts.validateDraft, async () => {
          const remain = opts.deadline ? opts.deadline - Date.now() : 12000;
          if (remain < 3000) return null;
          return await tryGroq(env, buildCompletionPrompt(prompt, text), true, Math.min(12000, remain), { ...(opts.signal ? { signal: opts.signal } : {}) });
        }, 'Groq');
        if (done) {
          console.log('[AI] Groq SUCCESS (raw, validated), length:', done.length);
          return done;
        }
        return null;
      }
      console.log('[AI] Groq SUCCESS, length:', text.length);
      return text;
    }
    noteAIFailure(`groq: invalid response (${finish === 'length' ? 'truncated' : aiValidationReason(text)})`);
    return null;
  } catch (e) {
    console.error('[AI] groq fail:', e.message);
    noteAIFailure(`groq: ${shortErr(e.message)}`);
    return null;
  }
}

async function tryOpenRouter(env, prompt, models, raw, promptHash, deadline, skipSources = new Set(), validateDraft, signal = null, caps = [], reserveAfterMs = 0) {
  console.log('[AI] Trying OpenRouter FREE models...');
  if (!env.OPENROUTER_API_KEY) {
    console.log('[AI] No OpenRouter key, giving up');
    noteAIFailure('openrouter: no key');
    return null;
  }

  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    const remaining = deadline - Date.now();
    if (remaining < 3000) { console.log('[AI] Global AI deadline reached, stopping chain'); break; }
    if (skipSources.has(getShortModelName(model))) {
      console.log(`[AI] ${model} skipped: produced the rejected draft`);
      noteAIFailure(`openrouter ${getShortModelName(model)}: skipped (produced the rejected draft)`);
      continue;
    }
    // v6.1.31: reserve = caps of the models after this one PLUS the
    // reserve for chain steps after this call. The v6.1.30 form dropped
    // the reserve on the last model of the call — for the single-model
    // Nemotron call that meant no reserve at all.
    const capMs = Math.max(2000, Math.min(caps[mi] ?? 12000,
      remaining - caps.slice(mi + 1).reduce((a, b) => a + b, 0) - reserveAfterMs));
    try {
      console.log(`[AI] Trying OpenRouter FREE: ${getShortModelName(model)}...`);
      const res = await fetchWithTimeout(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://tradeagent.iv',
          'X-Title': 'TradeAgent IV',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 8192,
          temperature: 0.3,
          // Nemotron Ultra is a reasoning model: at 1500 tokens its chain of
          // thought ate the whole budget and content came back empty.
          ...(model.includes('nemotron') ? { reasoning: { effort: 'low', exclude: true } } : {})
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(capMs)]) : AbortSignal.timeout(capMs),
      }, capMs);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.log(`[AI] ${model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
        noteAIFailure(`openrouter ${getShortModelName(model)}: HTTP ${res.status} ${shortErr(errText)}`.trim());
        if (res.status === 429 && deadline - Date.now() > 12000) {
          console.log(`[AI] ${model} rate limited - waiting 3s before next model...`);
          await new Promise(r => setTimeout(r, 3000));
        }
        continue;
      }

      const data = await res.json();
      const { text, error, finish } = extractChatText(data);
      if (error) {
        console.log(`[AI] ${model} provider error: ${error}`);
        noteAIFailure(`openrouter ${getShortModelName(model)}: ${shortErr(error)}`);
        continue;
      }

      if (raw ? isRawDraftUsable(text) : isValidAIResponse(text)) {
        // Raw mode: a non-empty draft passes, but finish_reason 'length' means
        // the model was cut off at the token cap — the caller's validator will
        // reject the tail-less draft, so record the cause here.
        if (raw && finish === 'length') noteAIFailure(`openrouter ${getShortModelName(model)}: truncated at max_tokens`);
        if (raw && validateDraft) {
          const done = await finishDraft(`openrouter ${getShortModelName(model)}`, text, validateDraft, async () => {
            const remain = deadline - Date.now();
            if (remain < 3000) return null;
            const r = await tryOpenRouter(env, buildCompletionPrompt(prompt, text), [model], true, promptHash, deadline, skipSources, undefined, signal);
            return r?.text || null;
          }, getShortModelName(model));
          if (done) {
            const completed = { text: done, source: getShortModelName(model) };
            await setConfig(env, 'last_ai_provider', getShortModelName(model));
            await setConfig(env, 'last_ai_time', fmt.time());
            console.log(`[AI] ✅ ${getShortModelName(model)} SUCCESS (validated)`);
            return completed;
          }
          continue;
        }
        const result = { text: raw ? text.trim() : cleanMarkdown(text.trim()), source: getShortModelName(model) };
        if (!raw) await setAICache(env, promptHash, result);
        await setConfig(env, 'last_ai_provider', getShortModelName(model));
        await setConfig(env, 'last_ai_time', fmt.time());
        console.log(`[AI] ✅ ${getShortModelName(model)} SUCCESS`);
        return result;
      }
      console.log(`[AI] ${model} returned invalid content`);
      noteAIFailure(`openrouter ${getShortModelName(model)}: invalid response (${finish === 'length' ? 'truncated' : aiValidationReason(text)})`);
    } catch (e) {
      console.error(`[AI] ${model} fail:`, e.message);
      noteAIFailure(`openrouter ${getShortModelName(model)}: ${shortErr(e.message)}`);
    }
  }
  return null;
}

async function testGeminiConnection(env) {
  if (!env.GEMINI_API_KEY) return { ok: false, error: 'No API key configured' };
  try {
    const res = await fetchWithTimeout(GEMINI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reply with exactly: OK' }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 10 }
      })
    }, 10000);
    if (res.status === 429) return { ok: false, error: 'Rate limited (429)', source: 'Gemini' };
    if (res.status === 400) {
      const txt = await res.text().catch(() => '');
      return { ok: false, error: `Bad Request (400): ${txt.slice(0, 100)}`, source: 'Gemini' };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, source: 'Gemini' };
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text && text.toLowerCase().includes('ok')) return { ok: true, source: 'Gemini 3.5 Flash-Lite' };
    return { ok: false, error: `Unexpected: ${text || 'empty'}`, source: 'Gemini' };
  } catch (e) {
    return { ok: false, error: e.message, source: 'Gemini' };
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 12. AI PROMPT BUILDER — [FIX v4.2.7] Shorter, clearer, proven structure
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function buildAIPrompt(today, yesterday, mode, scenario, emotion, lang = 'en') {
  const t = today, y = yesterday || {};
  const emo = emotion || { state: 'NEUTRAL', intensity: 50, tone: 'Neutral, factual.' };

  const coinChanges = [];
  const mainCoins = t.coins.filter(c => ['bitcoin', 'ethereum', 'solana'].includes(c.id));
  const otherCoins = t.coins.filter(c => !['bitcoin', 'ethereum', 'solana'].includes(c.id));

  for (const c of mainCoins) {
    const ch24 = c.price_change_percentage_24h || 0;
    const ch7d = c.price_change_percentage_7d_in_currency || t.changes7d?.[c.id] || 0;
    const ch30d = c.price_change_percentage_30d_in_currency || t.changes30d?.[c.id] || 0;
    const info = COINS[c.id];
    coinChanges.push(`${info.symbol}: $${fmt.price(c.current_price)} | 24h: ${fmt.pct(ch24)} | 7d: ${fmt.pct(ch7d)} | 30d: ${fmt.pct(ch30d)} | Vol: ${fmt.vol(c.total_volume)}`);
  }

  if (otherCoins.length) {
    const tier2 = otherCoins.filter(c => COINS[c.id]?.tier === 2).map(c => `${COINS[c.id].symbol} ${fmt.pct(c.price_change_percentage_24h)}`);
    const tier3 = otherCoins.filter(c => COINS[c.id]?.tier === 3).map(c => `${COINS[c.id].symbol} ${fmt.pct(c.price_change_percentage_24h)}`);
    if (tier2.length) coinChanges.push(`Tier 2: ${tier2.join(', ')}`);
    if (tier3.length) coinChanges.push(`Tier 3: ${tier3.join(', ')}`);
  }

  let futuresText = '';
  if (t.futures?.BTCUSDT) {
    const f = t.futures.BTCUSDT;
    futuresText = `\nBTC Futures: Funding: ${f.fundingRate !== null ? f.fundingRate.toFixed(4) + '%' : 'N/A'} | OI: ${f.openInterest !== null ? fmt.vol(f.openInterest) : 'N/A'} | L/S: ${f.longShortRatio !== null ? f.longShortRatio.toFixed(2) : 'N/A'}`;
  }

  let gainersText = '';
  if (t.gainersLosers?.gainers?.length) {
    gainersText = '\nTop Gainers: ' + t.gainersLosers.gainers.slice(0, 3).map(g => `${g.symbol} ${fmt.pct(g.price_change_percentage_24h)}`).join(', ');
  }
  let losersText = '';
  if (t.gainersLosers?.losers?.length) {
    losersText = '\nTop Losers: ' + t.gainersLosers.losers.slice(0, 3).map(g => `${g.symbol} ${fmt.pct(g.price_change_percentage_24h)}`).join(', ');
  }

  const btcDomChange = y.btcDominance != null ? (t.btcDominance - y.btcDominance).toFixed(1) : '0';
  const fngChange = y.fearGreed != null ? (t.fearGreed - y.fearGreed) : 0;

  const modeDesc = {
    normal: 'Standard professional analysis',
    deep: 'Deep institutional-grade analysis with trend structure, sector rotation, risk scenarios',
    short: 'Give only: trend direction, risk level, and 1 actionable insight. Be extremely concise.',
    emotion: `Analysis must match current market emotion: ${emo.state}. ${emo.tone}`,
  };

  const scenDesc = {
    bullish: 'Assume bullish continuation. Emphasize breakout potential and altseason signals.',
    bearish: 'Assume bearish pressure. Emphasize capital flight to safety and support levels.',
    neutral: 'Balanced view. No directional bias unless data strongly supports it.',
    volatile: 'High volatility expected. Emphasize risk management and wide ranges.',
  };

  return `You are TradeAgent IV: a sharp, bilingual crypto market analyst writing for a Telegram channel. You turn raw numbers into a clear verdict — what the market is doing, why, and what matters next.

MODE: ${mode} — ${modeDesc[mode] || modeDesc.normal}
SCENARIO: ${scenario} — ${scenDesc[scenario] || scenDesc.neutral}
EMOTION: ${emo.state} (intensity ${emo.intensity}/100). Tone: ${emo.tone}

${lang === 'fa' ? `Write the analysis ENTIRELY in Persian (native, professional financial Persian; figures in Latin digits), in EXACTLY this shape:

<b>مرور بازار</b> — 2-3 sentences on the overall condition
<b>عوامل صعودی</b> — the positive signals in the data
<b>عوامل نزولی</b> — the negative signals in the data
<b>عوامل ریسک</b> — what could go wrong
<b>چرخش بخشی</b> — which tiers/categories are strong or weak
<b>زیر نظر فردا</b> — what to watch next, from the data
<b>نتیجه‌گیری</b> — one sentence

Do NOT add a ---PERSIAN--- section — the whole analysis is already in Persian.` : `Write the analysis in EXACTLY this shape:

<b>Market Overview</b> — 2-3 sentences on the overall condition
<b>Bullish Factors</b> — the positive signals in the data
<b>Bearish Factors</b> — the negative signals in the data
<b>Risk Factors</b> — what could go wrong
<b>Sector Rotation</b> — which tiers/categories are strong or weak
<b>Tomorrow Watchlist</b> — what to watch next, from the data
<b>Conclusion</b> — one sentence

Then a line containing only:
---PERSIAN---

Then the Persian summary: a <b>خلاصه بازار</b> heading followed by exactly 7 bullets (•), each one line, dense, same meaning as the English — no additions, no omissions.`}

Five hard rules:
1. Analyze ONLY the data below. Never invent support/resistance levels, price targets, or events.
2. Telegram HTML only (<b>, <i>). No markdown syntax anywhere — it renders broken.
3. Never contradict the emotion state: stress risk in FOMO/PANIC, opportunity in FEAR.
4. Complete every section; total under 700 words; compare 24h moves against 7d/30d trends.
5. End the main part with the disclaimer line (in the same language as the analysis): "⚠️ This analysis is for informational purposes only and is not financial advice."

Example of the expected voice (Market Overview only):
<b>Market Overview</b> — A quiet, defensive tape: majors are treading water while alts bleed slowly. Volume is thin, dominance is inching up, and nobody is chasing risk today.

TODAY'S DATA:
Date: ${t.date}
Market Cap: ${fmt.cap(t.totalMarketCap)} | Volume 24H: ${fmt.vol(t.totalVolume)}
BTC Dominance: ${Number(t.btcDominance || 0).toFixed(1)}% ${y.btcDominance != null ? `(change: ${btcDomChange >= 0 ? '+' : ''}${btcDomChange}%)` : ''}
Fear & Greed: ${t.fearGreed}/100 (${t.fearClassification}) ${y.fearGreed != null ? `(change: ${fngChange >= 0 ? '+' : ''}${fngChange})` : ''}

Coins:
${coinChanges.join('\n')}

${futuresText}

${gainersText}
${losersText}

Trending: ${t.trending.map(x => x.item.symbol).join(', ')}

YESTERDAY'S DATA:
${y.date ? `Date: ${y.date}` : 'No historical data'}
${y.btcDominance != null ? `BTC Dominance: ${y.btcDominance}%` : ''}
${y.fearGreed != null ? `Fear & Greed: ${y.fearGreed}/100` : ''}

Write the analysis now.`;
}

export { getAIAnalysis, getLastAIFailureReasons, getLastAIFailedSources, getLastAITimedOutSources, getLastAIValidation, testGeminiConnection, buildAIPrompt, isValidAIResponse, isRawDraftUsable, stateDigest, buildFlagshipPrompt, buildFlashPrompt, numericCorpus, extractNumbers, validateGrounded, parseFlagship, validateFlagship, __resetGeminiGeoBlock };

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// v6 AI PRODUCTS — prompts + grounding/structure validation (§3)
// Method rules enforced here: scenarios not predictions, every number
// from the Market State, ranked driver, invalidation line mandatory.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// How many of the kept headlines the prompt shows (and the validator's
// headline corpus covers). Dec 5 21:00 showed 4 and the day's stories were
// crowded out by one cluster; 6 spans the day without bloating the prompt.
const SHOWN_HEADLINES = 8; // v6.1.30: 6 crowded out the day's benchmarks (Dec 7: FOMC/CPI/ETF-week/weekend-low/Fireblocks all missing)
// Topic words of the headlines the prompt actually shows (via newsTopics).
// A driver "covers the news" when it names one of these stems.
function headlineTopics(s) {
  const words = [];
  for (const n of (s.news || []).slice(0, SHOWN_HEADLINES)) {
    for (const t of newsTopics(n.title || '')) if (!words.includes(t)) words.push(t);
  }
  return words;
}

function stateDigest(s) {
  const btc = s.prices.find((c) => c.id === 'bitcoin') || {};
  const eth = s.prices.find((c) => c.id === 'ethereum') || {};
  // One decimal, like the rich table: the digest used fmt.pct (2 decimals),
  // so the model faithfully copied 27.15% / 12.11% into the prose while the
  // table printed -27.1% / -12.1% (Dec 5 21:00). The DATA's own precision
  // is what the model cites, so the DATA must print the table's precision.
  const p1 = (v) => `${(v || 0) >= 0 ? '+' : ''}${(v || 0).toFixed(1)}%`;
  const lines = [];
  lines.push(`REGIME: ${s.regime.label} (score ${s.regime.score}/100) — drivers: ${s.regime.reasons.join('; ')}`);
  lines.push(`BTC $${fmt.price(btc.current_price)} (24h ${p1(btc.price_change_percentage_24h)}, 7d ${p1(btc.price_change_percentage_7d_in_currency)}) · ETH $${fmt.price(eth.current_price)} (24h ${p1(eth.price_change_percentage_24h)})`);
  // The range bounds are already in the validator's corpus (s._levels) but
  // were never printed here, so the model could not see them and invented
  // levels like $48k/$63k that the validator then rejected (Dec 1 + Dec 4).
  const lv = s._levels;
  if (lv) lines.push(`Range 24h: $${fmt.price(lv.l24)} – $${fmt.price(lv.h24)} · Range 7d: $${fmt.price(lv.l7)} – $${fmt.price(lv.h7)}`);
  const sorted = [...s.prices].sort((a, b) => (b.price_change_percentage_24h || 0) - (a.price_change_percentage_24h || 0));
  lines.push(`Breadth: ${s.prices.filter((c) => c.price_change_percentage_24h > 0).length}/${s.prices.length} green · Best ${sorted[0]?.id} ${p1(sorted[0]?.price_change_percentage_24h)} · Weakest ${sorted[sorted.length - 1]?.id} ${p1(sorted[sorted.length - 1]?.price_change_percentage_24h)}`);
  lines.push(`Dominance ${Number(s.global.btcDominance || 0).toFixed(1)}% · Market cap ${fmt.cap(s.global.marketCap)} · Volume 24h ${fmt.vol(s.global.volume24h)}`);
  lines.push(`Fear & Greed ${s.fearGreed.now} (yesterday ${s.fearGreed.yday})`);
  const d = s.derivatives || {};
  const f = (v) => (v != null ? p1(v) : '—');
  lines.push(`Derivatives: funding BTC ${f(d.fundingBtc)} / ETH ${f(d.fundingEth)} / SOL ${f(d.fundingSol)} · Open Interest ${d.oiUsd != null ? fmt.vol(d.oiUsd) : '—'}${d.oiDeltaPct != null ? ` (Δ ${p1(d.oiDeltaPct)})` : ''} · ${d.dvolKind === 'RV7d' ? 'Realized vol 7d' : 'DVOL'} ${d.dvol != null ? Number(d.dvol).toFixed(1) : '—'}`);
  if (s.onchain) lines.push(`On-chain: fast fee ${s.onchain.feeFast ?? '—'} sat/vB · hashrate ${s.onchain.hashrateEHs != null ? Number(s.onchain.hashrateEHs).toFixed(1) : '—'} EH/s`);
  if (s.defi) lines.push(`Liquidity: DeFi TVL ${fmt.cap(s.defi.tvl)}` + (s.defi.stableSupply != null ? ` · stablecoin supply ${fmt.cap(s.defi.stableSupply)} (7d ${p1(s.defi.stableDelta7dPct)})` : ''));
  const macroToday = (s.macro?.today || []).filter((e) => /high/i.test(e.impact || '')).slice(0, 3);
  if (macroToday.length) lines.push('Macro today (high impact): ' + macroToday.map((e) => `${e.title} (${e.country}) forecast ${e.forecast || '—'} previous ${e.previous || '—'}${e.actual ? ` actual ${e.actual}` : ''}`).join(' | '));
  if (s.macro?.nextHighImpact) { const e = s.macro.nextHighImpact; lines.push(`Next high-impact macro: ${e.title} (${e.country}) at ${new Date(e.ts).toISOString()} · forecast ${e.forecast || '—'} · previous ${e.previous || '—'}`); }
  if (s.news?.length) lines.push('Headlines: ' + s.news.slice(0, SHOWN_HEADLINES).map((n) => `[${n.src}] ${n.title}`).join(' | '));
  return lines.join('\n');
}

const GROUND_RULES = `HARD RULES:
- Use ONLY numbers that appear in the DATA block. Never invent a price, level, percentage or figure. If a number is not in the DATA, do not write it.
- Cite every number EXACTLY as printed in the DATA (same value, same rounding — never add decimal places or precision the DATA does not show).
- The DATA lists no per-coin market cap or 24h volume — never cite one. Cite only the figures shown (prices, changes, global cap/volume, funding, OI, TVL, F&G).
- No price predictions. Ever. Speak in scenarios with triggers taken from the DATA.
- Scenario Levels are range bounds from the DATA (a 24h or 7d high/low) — never the current price. A level equal to the current price is not a trigger.
- Your read must agree with the REGIME line; if you argue against it, say so explicitly and why.
- Plain, literate, professional English. No hype, no emojis inside the analysis text.`;

function buildFlagshipPrompt(s, lang = 'en') {
  if (lang === 'fa') {
    return `You are TradeAgent IV, a senior crypto market analyst writing the flagship analysis for a Persian-language Telegram channel. This is the channel's ONLY analysis post — everything else is data. Make it count: sharp, clear, and honest.

LANGUAGE: Write EVERYTHING in Persian — native, professional, journalistic financial Persian, never translation-sounding. Keep every $ amount and figure in Latin digits. Begin EVERY line with a Persian word (never with a Latin word, symbol or number) so every paragraph right-aligns correctly. The === markers and the Lean/Level/Side fields stay in English exactly as specified.

DATA (Market State, the only source you may cite):
${stateDigest(s)}

${GROUND_RULES}

Write the analysis in EXACTLY this format (keep the === markers, nothing before or after):
===VERDICT===
One Persian sentence: the market's state and the single most important driver.
===OVERVIEW===
3-4 Persian lines: what happened and why, led by the main driver. Lead with the day's most important news event from the Headlines line — name it, give its number, and say what it means for the market; if the Headlines line is empty, lead with the main price driver. This is the heart of the post — be specific and insightful, not a data readout (the numbers table is shown separately).
===DRIVERS===
Exactly 3 ranked drivers, one Persian line each, most important first, in this form:
1. <driver> — <one short evidence clause with its number>
2. ...
3. ...
At least TWO of the three drivers MUST be distinct news events from the Headlines line (cite each headline's number when it has one) — cover the day's benchmarks: if the DATA shows a macro event (FOMC/CPI/jobs), an ETF flow figure, or a named story (a company, a fund, a hack), one driver MUST cover it; the remaining driver comes from the price/derivatives data (cite the 7d range low/high when price trades near it).
===SCENARIOS===
===SCENARIO:BASE===
Lean: UP, DOWN or FLAT
Level: a BTC price level from the DATA — one of the 24h/7d range bounds, never the current price — or NONE
Side: ABOVE, BELOW or NONE
Text: (in Persian) the trigger (a level or scheduled event from the DATA) → the likely path if it fires.
===SCENARIO:BULL===
Lean: UP
Level: ...
Side: ABOVE
Text: (in Persian) ...
===SCENARIO:BEAR===
Lean: DOWN
Level: ...
Side: BELOW
Text: (in Persian) ...
===WATCH===
One Persian line: the next event or level that matters, with its time if it is in the DATA.
===INVALIDATION===
One Persian line: the single fact that would invalidate this read — phrase it with a number or level FROM THE DATA BLOCK ABOVE (a price, a F&G value, a funding/OI figure, a 24h/7d level). Never invent a threshold: e.g. DO NOT write "Fear & Greed above 50" — 50 is not in the DATA block.`;
  }
  return `You are TradeAgent IV, a senior crypto market analyst writing the flagship analysis for a Telegram channel. This is the channel's ONLY analysis post — everything else is data. Make it count: sharp, clear, and honest.

DATA (Market State, the only source you may cite):
${stateDigest(s)}

${GROUND_RULES}

Write the analysis in EXACTLY this format (keep the === markers, nothing before or after):
===VERDICT===
One line: the market's state and the single most important driver.
===OVERVIEW===
3-4 lines: what happened and why, led by the main driver. Lead with the day's most important news event from the Headlines line — name it, give its number, and say what it means for the market; if the Headlines line is empty, lead with the main price driver. This is the heart of the post — be specific and insightful, not a data readout (the numbers table is shown separately).
===DRIVERS===
Exactly 3 ranked drivers, one line each, most important first, in this form:
1. <driver> — <one short evidence clause with its number>
2. ...
3. ...
At least TWO of the three drivers MUST be distinct news events from the Headlines line (cite each headline's number when it has one) — cover the day's benchmarks: if the DATA shows a macro event (FOMC/CPI/jobs), an ETF flow figure, or a named story (a company, a fund, a hack), one driver MUST cover it; the remaining driver comes from the price/derivatives data (cite the 7d range low/high when price trades near it).
===SCENARIOS===
===SCENARIO:BASE===
Lean: UP, DOWN or FLAT
Level: a BTC price level from the DATA — one of the 24h/7d range bounds, never the current price — or NONE
Side: ABOVE, BELOW or NONE
Text: the trigger (a level or scheduled event from the DATA) → the likely path if it fires.
===SCENARIO:BULL===
Lean: UP
Level: ...
Side: ABOVE
Text: ...
===SCENARIO:BEAR===
Lean: DOWN
Level: ...
Side: BELOW
Text: ...
===WATCH===
One line: the next event or level that matters, with its time if it is in the DATA.
===INVALIDATION===
One line: the single fact that would invalidate this read — phrase it with a number or level FROM THE DATA BLOCK ABOVE (a price, a F&G value, a funding/OI figure, a 24h/7d level). Never invent a threshold: e.g. DO NOT write "Fear & Greed above 50" — 50 is not in the DATA block, and a bare number with no anchor is wrong.
===PERSIAN===
A summary written NATIVELY in Persian for Persian readers (never a word-by-word translation), with exactly these 4 labeled lines — ALL FOUR ARE MANDATORY, the draft is REJECTED if any line is missing, so write all four every time:
حکم: <one sentence — the market verdict>
سطوح: <key support/resistance levels from the DATA, $ figures in Latin digits>
سناریو: <the base case, and what activates the bull and bear cases>
مراقبت: <the next thing to watch, with its time if it is in the DATA>
Copy the four labels exactly as written (حکم: سطوح: سناریو: مراقبت:), each on its own line, in this order, with nothing before the first label and nothing after the last line.
Compact: at most 40% of the total length.`;
}

function buildFlashPrompt(s, event, lang = 'en') {
  if (lang === 'fa') {
    return `You are TradeAgent IV writing a fast event flash for a Persian-language Telegram channel.

LANGUAGE: Write ONLY in Persian — native, professional financial Persian. Keep figures in Latin digits.

DATA (Market State, the only source you may cite):
${stateDigest(s)}

THE EVENT: ${event.title} (${event.country}) — actual ${event.actual}, forecast ${event.forecast || '—'}, previous ${event.previous || '—'}.

${GROUND_RULES}

Write 5-8 short Persian lines ONLY (no markers): what printed vs expectations → how the market has reacted so far (from the DATA) → what it means for today's scenarios. Start with the event name and the actual figure.`;
  }
  return `You are TradeAgent IV writing a fast event flash for a Telegram channel.

DATA (Market State, the only source you may cite):
${stateDigest(s)}

THE EVENT: ${event.title} (${event.country}) — actual ${event.actual}, forecast ${event.forecast || '—'}, previous ${event.previous || '—'}.

${GROUND_RULES}

Write 5-8 short lines ONLY (no markers, no Persian): what printed vs expectations → how the market has reacted so far (from the DATA) → what it means for today's scenarios. Start with the event name and the actual figure.`;
}

// ── Numeric grounding validator (§3.2 rule 2) ─────────────────────
// Targets the catastrophic failure mode: invented levels/figures.
// Large numbers must match the state (within rounding), mid numbers
// must sit near a state value, small numbers (<20) are counts/hours.
function numericCorpus(s, extra = []) {
  const vals = [];
  const push = (v) => { const n = Number(v); if (Number.isFinite(n)) vals.push(n); };
  for (const c of s.prices || []) { push(c.current_price); push(c.price_change_percentage_24h); push(c.price_change_percentage_7d_in_currency); push(c.price_change_percentage_30d_in_currency); push(c.total_volume); push(c.market_cap); }
  push(s.global?.marketCap); push(s.global?.volume24h); push(s.global?.btcDominance);
  push(s.fearGreed?.now); push(s.fearGreed?.yday);
  const d = s.derivatives || {}; push(d.fundingBtc); push(d.fundingEth); push(d.fundingSol); push(d.oiUsd); push(d.oiDeltaPct); push(d.dvol);
  push(s.onchain?.feeFast); push(s.onchain?.feeHalfHour); push(s.onchain?.hashrateEHs);
  push(s.defi?.tvl); push(s.defi?.stableSupply); push(s.defi?.stableDelta7dPct);
  push(s.regime?.score);
  for (const e of [...(s.macro?.today || []), s.macro?.nextHighImpact, ...(extra || [])]) {
    if (!e) continue;
    for (const k of ['forecast', 'previous', 'actual']) { const n = parseFloat(String(e[k] ?? '').replace(/[^0-9.\-]/g, '')); if (Number.isFinite(n)) vals.push(n); }
  }
  const lv = s._levels; if (lv) { push(lv.h24); push(lv.l24); push(lv.h7); push(lv.l7); }
  vals.push(new Date().getFullYear());
  if (s.prices) vals.push(s.prices.length);
  return vals.filter((v) => v !== 0);
}

function extractNumbers(text) {
  const cleaned = String(text).replace(/\d{1,2}:\d{2}/g, ' ').replace(/===?[A-Z:]+===/g, ' ')
    .replace(/\b\d+\s?(?:h|hr|hrs|hours?|d|days?|w|weeks?|mins?|minutes?)\b/gi, ' ');
  const out = [];
  for (const m of cleaned.matchAll(/\$?\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?([kKmMbB](?![A-Za-z]))?/g)) {
    let n = parseFloat(m[1].replace(/,/g, ''));
    if (m[2]) n *= { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()];
    out.push(n);
  }
  return out;
}

// Two-significant-figure rounding ($1.6B for $1.62B, $150B for $146B):
// large values are cited rounded, so the validator must accept the faithful
// rounding, not just the raw figure.
function round2sig(x) {
  if (!x) return 0;
  const m = Math.pow(10, Math.floor(Math.log10(Math.abs(x))) - 1);
  return Math.round(x / m) * m;
}

function isGrounded(n, corpus) {
  // Sign carries no grounding information (direction words do), so all
  // comparisons run on absolute values: "down 1.38%" is grounded by -1.38.
  const a = Math.abs(n);
  if (a < 20) return true;
  for (const v of corpus) {
    const av = Math.abs(v);
    if (a >= 100 || av >= 100) {
      if (av > 0 && Math.abs(a - av) / av <= 0.005) return true;
      // rounded forms of big values (78,000 / 78.0k / 3.2B)
      for (const r of [10, 100, 1000]) if (Math.abs(Math.round(av / r) * r - a) / (av || 1) <= 0.005) return true;
      // rounded to 2 significant figures (1.6B for 1.62B — the ladder above
      // cannot round at B/M scale, so a faithful rounding was rejected)
      const r2 = round2sig(av);
      if (r2 > 0 && Math.abs(a - r2) / r2 <= 0.005) return true;
    } else if (Math.abs(a - av) <= 1.6) return true;
  }
  return false;
}

function validateGrounded(text, s, extra = []) {
  const corpus = numericCorpus(s, extra);
  // Headline figures are shown in the DATA block too — a draft citing them
  // is grounded, not invented. (Only the headlines actually shown.)
  for (const n of (s.news || []).slice(0, SHOWN_HEADLINES)) for (const x of extractNumbers(n.title || '')) corpus.push(x);
  const bad = extractNumbers(text).filter((n) => !isGrounded(n, corpus));
  return { ok: bad.length === 0, bad };
}

// ── Flagship structure ──────────────────────────────────────────────
const FLAGSHIP_SECTIONS = ['VERDICT', 'OVERVIEW', 'DRIVERS', 'SCENARIOS', 'WATCH', 'INVALIDATION', 'PERSIAN'];

function parseFlagship(text) {
  const parts = {};
  const re = /===([A-Z:]+)===\s*/g;
  let last = null, m;
  const marks = [];
  while ((m = re.exec(text))) marks.push({ key: m[1], start: m.index, end: re.lastIndex });
  for (let i = 0; i < marks.length; i++) {
    const seg = text.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].start : undefined).trim();
    parts[marks[i].key] = seg;
  }
  const scenarios = [];
  for (const kind of ['BASE', 'BULL', 'BEAR']) {
    const raw = parts[`SCENARIO:${kind}`] || '';
    const field = (name) => (raw.match(new RegExp(`${name}:\\s*(.+)`)) || [])[1]?.trim() || '';
    const lvl = parseFloat(field('Level').replace(/[^0-9.]/g, ''));
    scenarios.push({
      kind, lean: field('Lean').toUpperCase(), level: Number.isFinite(lvl) ? lvl : null,
      side: field('Side').toUpperCase(),
      text: (raw.split('\n').filter((l) => !/^(Lean|Level|Side):/.test(l)).join(' ').replace(/^Text:\s*/, '') || raw).trim(),
    });
  }
  return {
    verdict: parts.VERDICT || '', overview: parts.OVERVIEW || '',
    drivers: (parts.DRIVERS || '').split(/\n+/).map((l) => l.replace(/^\d+\.\s*/, '').trim()).filter(Boolean),
    watch: parts.WATCH || '',
    invalidation: parts.INVALIDATION || '', persian: parts.PERSIAN || '', scenarios,
    _sections: Object.keys(parts),
  };
}

// v6.1.29: Persian text is judged by its content, not its keyboard —
// Arabic Yeh (ي) / Alef Maksura (ى) / Kaf (ك) are the same letters as the
// Persian ی / ک, and a model that emits the Arabic forms must not fail a
// field check the reader would pass. Dec 6 13:00 Gemini failed on a
// missing سناریو; the label may have been there in an Arabic spelling.
const normFa = (t) => String(t || '').replace(/[يى]/g, 'ی').replace(/ك/g, 'ک');

function validateFlagship(text, s, lang = 'en') {
  const errors = [];
  // Dec 2 21:00: the Persian summary printed «اتریش» (Austria) — a typo
  // no reader can parse as a market term. Reject the draft, don't ship it.
  if (normFa(text).includes('اتریش')) errors.push("persian typo: 'اتریش' must never appear");
  const p = parseFlagship(text);
  const required = lang === 'fa' ? FLAGSHIP_SECTIONS.filter((x) => x !== 'PERSIAN') : FLAGSHIP_SECTIONS;
  for (const sec of required) if (!p._sections.includes(sec) && sec !== 'SCENARIOS') errors.push(`missing section ${sec}`);
  if (!p._sections.some((k) => k.startsWith('SCENARIO:'))) errors.push('missing scenarios');
  if (p.verdict.length < 10) errors.push('verdict too short');
  if (p.drivers.length < 3) errors.push('needs exactly 3 ranked drivers');
  for (const sc of p.scenarios) {
    if (!['UP', 'DOWN', 'FLAT'].includes(sc.lean)) errors.push(`${sc.kind}: bad lean`);
    if (!sc.text || sc.text.length < 20) errors.push(`${sc.kind}: text too short`);
    if (sc.level != null && !['ABOVE', 'BELOW'].includes(sc.side) && sc.lean !== 'FLAT') errors.push(`${sc.kind}: level without side`);
  }
  if (!p.invalidation) errors.push('missing invalidation line');
  // Dec 3 + Dec 4 drafts set BULL and BEAR to the SAME level (the current
  // price), so both scenarios "trigger" at once and neither means anything.
  const bull = p.scenarios.find((sc) => sc.kind === 'BULL');
  const bear = p.scenarios.find((sc) => sc.kind === 'BEAR');
  if (bull?.level != null && bear?.level != null && bull.level === bear.level) errors.push('bull and bear levels must differ');
  // v6.1.28 (Dec 5 21:00): the flagship covered 0 of 4 shown headlines —
  // drivers were all price-derived because nothing required news. When the
  // DATA showed topic headlines, at least one ranked driver must name one.
  // Persian drafts are exempt: the headline words are Latin and a Persian
  // driver transliterates them, so word matching is unreliable there.
  if (lang !== 'fa') {
    const topics = headlineTopics(s);
    if (topics.length) {
      // Short stems need a trailing boundary too ('war' must not match
      // "warning", 'sec' must not match "sector"); longer stems match by
      // prefix ('metapl' can't false-match, and 'fed' must catch "Federal").
      const stemRe = (w) => (w === 'war' || w === 'sec' ? new RegExp(`\\b${w}\\b`) : new RegExp(`\\b${w.slice(0, 6)}`));
      // v6.1.30: one news driver still let the day's benchmarks slip
      // (Dec 7 covered 3 stories, missed FOMC/CPI/ETF-week/weekend-low).
      // When the shown headlines carry >=4 topic words, TWO distinct
      // drivers must name headline events. Stricter, never looser.
      const required = topics.length >= 4 ? 2 : 1;
      const newsDrivers = p.drivers.filter((d) => topics.some((t) => stemRe(t).test(d.toLowerCase()))).length;
      if (newsDrivers < required) errors.push(`at least ${required === 2 ? 'two drivers' : 'one driver'} must name ${required === 2 ? 'headline events' : 'a headline event'} from the DATA (headlines: ${topics.join(', ')})`);
    }
  }
  // v6.1.28 (Dec 5 21:00): BASE level was the current price ($44,328), so
  // it "triggered" at once. A scenario level must be a range bound — or,
  // failing that, at least not the price the market is trading at now.
  const btcNow = (s.prices || []).find((c) => c.id === 'bitcoin') || {};
  const cur = btcNow.current_price;
  const lv = s._levels;
  const isBound = (l) => lv && [lv.h24, lv.l24, lv.h7, lv.l7].some((b) => b != null && Math.abs(l - b) / b <= 0.005);
  for (const sc of p.scenarios) {
    if (sc.level != null && cur && Math.abs(sc.level - cur) / cur <= 0.005 && !isBound(sc.level)) errors.push(`${sc.kind}: level must be a range bound, not the current price`);
  }
  if (lang !== 'fa') {
    if (!/[؀-ۿ]/.test(p.persian)) errors.push('persian summary missing');
    for (const f of ['حکم', 'سطوح', 'سناریو', 'مراقبت']) if (!normFa(p.persian).includes(f)) errors.push(`persian summary missing field ${f}`);
    if (p.persian.length > text.length * 0.4) errors.push('persian summary over 40%');
  }
  const g = validateGrounded(text, s);
  // v6.1.29: bracket the values — Dec 6 13:00 the notice read
  // "ungrounded numbers: 50" and 50 looked like a COUNT of bad numbers,
  // when it was the ONE bad VALUE (the F&G threshold 50). Brackets keep a
  // value from ever being misread as a count again.
  if (!g.ok) errors.push(`ungrounded numbers: [${g.bad.slice(0, 5).join(', ')}]`);
  return { ok: errors.length === 0, errors, parsed: p };
}
