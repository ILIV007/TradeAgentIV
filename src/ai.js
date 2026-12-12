// TradeAgent IV — AI layer: Gemini chain, OpenRouter fallback, cache, circuit breaker, prompt.
import { GEMINI_URL, GEMINI_FALLBACK_URL, OPENROUTER_URL, GROQ_URL, COINS } from './config.js';
import { fetchWithTimeout, cleanMarkdown, fmt, getShortModelName, hashPrompt } from './utils.js';
import { getConfig, setConfig } from './store.js';
import { newsTopics } from './state.js';
import { formatTehran, formatDuration, safeReportText } from './reports.js';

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
// v6.1.32: structured outcome of the latest Gemini call, so the caller can
// distinguish transient capacity (wait and retry Google) from an invalid
// draft (repair it with the exact validator errors) from a hard stop.
let lastGeminiOutcome = null;
let lastAIRun = null;
// Test-only: drop the geo-block memo. It is module-level and lives for the
// whole test process — without this, a test that needs Gemini after the
// geo-block test would be skipped for 30 minutes of process time.
function __resetGeminiGeoBlock() { geminiGeoBlockedUntil = 0; }
function noteAIFailure(line, callStartedTs = null) {
  const now = Date.now();
  const timing = callStartedTs ? ` [call ${formatTehran(callStartedTs).slice(11, 19)} Tehran; +${formatDuration(callStartedTs - (lastAIRun?.startedTs || callStartedTs))} from AI start; duration ${formatDuration(now - callStartedTs)}]` : '';
  lastAIFailureReasons.push(`${line}${timing}`);
  const head = String(line).split(':')[0].toLowerCase();
  let src = null;
  if (head.includes('gemini')) src = 'Gemini';
  else if (head.includes('workers-ai')) src = 'Workers AI';
  else if (head.includes('groq')) src = 'Groq';
  else if (head.includes('nemotron')) src = 'Nemotron';
  else if (head.includes('gemma')) src = 'Gemma';
  if (src) {
    lastAIFailedSources.add(src);
    if (/timeout|aborted/i.test(line)) lastAITimedOutSources.add(src);
  }
}
function getLastAIFailureReasons() { return [...lastAIFailureReasons]; }
function getLastAIRunDiagnostics() {
  return lastAIRun ? { ...lastAIRun, finishedTs: Date.now(), reasons: [...lastAIFailureReasons], validation: lastAIValidation } : null;
}
function aiDiagnosticsDetails(diag, label = 'AI', { includeDraft = true } = {}) {
  if (!diag) return [];
  const budget = diag.deadline ? `${formatDuration(diag.deadline - diag.startedTs)}; remaining: ${formatDuration(Math.max(0, diag.deadline - diag.finishedTs))}` : 'not set (cache or early return)';
  const v = diag.validation;
  return [
    `${label} started: ${formatTehran(diag.startedTs)}; budget: ${budget}; emergency fallback: ${diag.fallbackRan ? 'ran' : 'did not run'}`,
    ...diag.reasons,
    ...(includeDraft && v?.draft ? [
      `rejected draft source: ${v.source || 'unknown'}; length: ${v.draft.length} chars`,
      ...(v.errors?.length ? [`validation errors: ${v.errors.join('; ')}`] : []),
      `preview: “${String(v.draft).replace(/\s+/g, ' ').trim().slice(0, 120)}”`,
    ] : []),
  ];
}
const shortErr = (x) => safeReportText(x, 200);
function providerMessage(text) {
  try {
    const j = JSON.parse(text);
    if (typeof j === 'string') return providerMessage(j);
    const raw = j?.error?.metadata?.raw;
    if (typeof raw === 'string') { const nested = providerMessage(raw); if (nested) return nested; }
    return j?.error?.message || (typeof j?.error === 'string' ? j.error : '') || j?.message || '';
  } catch { return String(text || '').trim(); }
}
const httpError = (status, text) => `HTTP ${status}${providerMessage(text) ? ` — ${safeReportText(providerMessage(text), 180)}` : ''}`;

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

function buildRepairPrompt(prompt, outcome) {
  const errors = (outcome?.errors?.length ? outcome.errors : ['the response was incomplete or invalid']).join('; ');
  return `${prompt}\n\nIMPORTANT — REPAIR, DO NOT START A DIFFERENT ANALYSIS: your previous response was rejected for exactly these reasons: ${errors}. Return the COMPLETE corrected response in the exact format above. Fix every listed issue, keep every number grounded in the DATA, remove or replace any ungrounded number with a DATA figure, and include every mandatory section and label. No preamble or explanation.${outcome?.draft ? `\n\nREJECTED RESPONSE:\n${outcome.draft}` : ''}`;
}

function joinPartial(head, tail) {
  const t = String(tail || '').trim();
  if (!t) return head.trim();
  return `${head.trimEnd()} ${t}`;
}

async function finishDraft(name, text, validateDraft, complete, source, note = noteAIFailure) {
  const chk = validateDraft(text);
  if (chk.ok) return text.trim();
  if (!chk.truncated) {
    note(`${name}: invalid draft (${(chk.errors || [])[0] || 'validation failed'})`);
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
    note(`${name}: truncated draft, no budget left to complete`);
    lastAIValidation = { errors: chk.errors || [], draft: text, truncated: true, source: source || name };
    return null;
  }
  const joined = joinPartial(text, cont);
  const joinedChk = validateDraft(joined);
  if (joinedChk.ok) return joined;
  note(`${name}: truncated draft, completion did not validate`);
  lastAIValidation = { errors: joinedChk.errors || [], draft: text, truncated: true, source: source || name };
  return null;
}

function isValidAIResponse(text) {
  const reason = aiValidationReason(text);
  if (reason) console.log('[AI] Invalid response:', reason);
  return reason === '';
}

async function tryGeminiDirect(env, prompt, modelUrl, name, raw = false, opts = {}) {
  const label = opts.label || name;
  const callStartedTs = Date.now();
  const note = (line) => noteAIFailure(line, callStartedTs);
  lastGeminiOutcome = null;
  if (!env.GEMINI_API_KEY) {
    console.log(`[AI] ${name} skipped: No GEMINI_API_KEY`);
    note(`${label}: no key`); lastGeminiOutcome = { kind: 'hard' };
    return null;
  }
  if (Date.now() < geminiGeoBlockedUntil) {
    console.log(`[AI] ${name} skipped: Gemini geo-blocked from this location`);
    note(`${label}: skipped (Gemini geo-blocked)`); lastGeminiOutcome = { kind: 'hard' };
    return null;
  }
  if (await isCircuitOpen(env, name)) {
    console.log(`[AI] ${name} circuit OPEN, skipping`);
    note(`${label}: circuit open`); lastGeminiOutcome = { kind: 'hard' };
    return null;
  }
  try {
    console.log(`[AI] Trying Gemini direct: ${name}...`);
    const res = await fetchWithTimeout(modelUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: raw ? 2048 : 4096, ...(opts.thinkingLevel ? { thinkingConfig: { thinkingLevel: opts.thinkingLevel } } : {}) }
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }, opts.timeoutMs || 20000);
    
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(httpError(res.status, txt));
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
        if (data?.candidates?.[0]?.finishReason === 'MAX_TOKENS') note(`${label}: truncated at max_tokens`);
        if (opts.validateDraft) {
          const done = await finishDraft(label, text, opts.validateDraft, async () => {
            const remain = opts.deadline ? opts.deadline - Date.now() : 12000;
            if (remain < 3000) return null;
            return await tryGeminiDirect(env, buildCompletionPrompt(prompt, text), modelUrl, name, true, { timeoutMs: Math.min(12000, remain), ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}), ...(opts.signal ? { signal: opts.signal } : {}), label: `${label} completion` });
          }, 'Gemini', note);
          if (done) {
            console.log(`[AI] ${name} SUCCESS (raw, validated), length:`, done.length);
            await closeCircuit(env, name);
            return done;
          }
          lastGeminiOutcome = { kind: 'invalid', errors: lastAIValidation?.errors || [], draft: lastAIValidation?.draft || text };
          return null;
        }
        console.log(`[AI] ${name} SUCCESS (raw), length:`, text.length);
        await closeCircuit(env, name);
        return text.trim();
      }
      console.log(`[AI] ${name} returned empty text`);
      const reason = aiValidationReason(text) || 'empty response';
      note(`${label}: invalid response (${reason})`);
      lastAIValidation = { errors: [reason], draft: text || null, truncated: false, source: 'Gemini' };
      lastGeminiOutcome = { kind: 'invalid', errors: [reason], draft: text || null };
      return null;
    }

    if (isValidAIResponse(text)) {
      console.log(`[AI] ${name} SUCCESS, length:`, text.length);
      await closeCircuit(env, name);
      return cleanMarkdown(text.trim());
    }

    console.log(`[AI] ${name} returned empty/invalid text:`, text ? `"${text.slice(0, 50)}..."` : 'null');
    const finishReason = data?.candidates?.[0]?.finishReason;
    const reason = finishReason === 'MAX_TOKENS' ? 'truncated (MAX_TOKENS)' : (aiValidationReason(text) || 'empty response');
    note(`${label}: invalid response (${reason})`);
    lastAIValidation = { errors: [reason], draft: text || null, truncated: finishReason === 'MAX_TOKENS', source: 'Gemini' };
    lastGeminiOutcome = { kind: 'invalid', errors: [reason], draft: text || null };
    return null;
  } catch (e) {
    console.error(`[AI] ${name} fail:`, e.message);
    if (e.message.includes('User location is not supported')) {
      geminiGeoBlockedUntil = Date.now() + 30 * 60000;
      note(`${label}: geo-blocked (Gemini API not supported from the worker's egress location)`);
      lastGeminiOutcome = { kind: 'hard' };
    } else {
      note(`${label}: ${shortErr(e.message)}`);
      // Capacity/rate/server/timeout failures are exactly what a spaced
      // Google retry is for. v6.1.31 tripped a 5-minute circuit on 429,
      // guaranteeing the slot could not recover through Gemini.
      lastGeminiOutcome = { kind: /HTTP (429|500|502|503|504)|timeout|aborted|fetch failed/i.test(e.message) ? 'transient' : 'hard' };
    }
    return null;
  }
}

async function getAIAnalysis(env, prompt, opts = {}) {
  lastAIFailureReasons = [];
  lastAIFailedSources = new Set();
  lastAITimedOutSources = new Set();
  lastAIValidation = null;
  lastAIRun = { startedTs: Date.now(), deadline: null, fallbackRan: false };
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

  // v6.1.32 architecture (owner order 2026-12-12, superseding the old
  // chain order): this bot makes only a handful of scheduled AI calls a
  // day, so Gemini direct must normally FINISH the job. One transient 503
  // or one invalid draft no longer hands the slot to slow free fallbacks:
  // spaced Google retries for capacity, targeted repair with the exact
  // validator errors for bad drafts, then Gemini 3.6. External providers
  // are an emergency net only. Workers AI Qwen3.8-27B is out of the
  // critical path — it timed out live at 15s, 16s and 25s and only ate
  // the budget. One global deadline still bounds everything.
  const deadline = opts?.deadline || Date.now() + 90000;
  lastAIRun.deadline = deadline;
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
  const stepCap = (cap, reserve) => Math.max(2000, Math.min(cap, remain() - reserve));
  // v6.1.31: the cap must bound the BODY read too. fetchWithTimeout clears
  // its internal timer when headers arrive, so a provider that sends
  // headers then stalls the body ran to the chain wall (Dec 11 21:00
  // attempt 1: Nemotron 'operation was aborted', steps 5-6 never ran,
  // despite the v6.1.30 reserves). A per-step signal stays wired through
  // res.json()/res.text() via fetchWithTimeout's external listener.
  const stepSignal = (capMs) => AbortSignal.any([chainSignal, AbortSignal.timeout(Math.max(0, Math.floor(capMs)))]);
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

  const totalMs = remain();
  const fallbackReserve = Math.min(20000, Math.max(0, totalMs * 0.35));
  const waits = opts?.geminiWaitsMs || [4000, 12000];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const callGemini = async (p, url, name, label, extra = {}) => {
    const cap = Math.max(2000, Math.min(18000, remain() - fallbackReserve));
    return await tryGeminiDirect(env, p, url, name, raw, { timeoutMs: cap, validateDraft: opts.validateDraft, deadline, signal: stepSignal(cap), label, ...extra });
  };

  if (!skip.has('Gemini')) {
    let p = prompt, transientRetries = 0, repairs = 0, mode = 'initial';
    for (let call = 1; call <= 4; call++) {
      const text = await callGemini(p, GEMINI_URL, 'gemini-3.5-flash-lite', `Google gemini-3.5-flash-lite #${call} ${mode}`);
      if (text) return await geminiResult(text);
      const outcome = lastGeminiOutcome;
      if (outcome?.kind === 'transient' && transientRetries < waits.length) {
        const wait = waits[transientRetries++];
        if (remain() <= fallbackReserve + wait + 5000) break;
        mode = `retry ${transientRetries}`;
        await sleep(wait);
        continue;
      }
      if (outcome?.kind === 'invalid' && repairs < 2 && remain() > fallbackReserve + 5000) {
        repairs++;
        mode = `repair ${repairs}`;
        p = buildRepairPrompt(prompt, outcome);
        continue;
      }
      break;
    }
    // A different Google model can have capacity when Flash-Lite does not;
    // it comes before any external fallback, and also gets one repair.
    if (remain() > fallbackReserve + 3000 && Date.now() >= geminiGeoBlockedUntil) {
      let text = await callGemini(prompt, GEMINI_FALLBACK_URL, 'gemini-3.6-flash', 'Google gemini-3.6-flash initial', { thinkingLevel: 'low' });
      if (!text && lastGeminiOutcome?.kind === 'invalid' && remain() > fallbackReserve + 5000) {
        text = await callGemini(buildRepairPrompt(prompt, lastGeminiOutcome), GEMINI_FALLBACK_URL, 'gemini-3.6-flash', 'Google gemini-3.6-flash repair 1', { thinkingLevel: 'low' });
      }
      if (text) return await geminiResult(text);
    }
  }

  lastAIRun.fallbackRan = true;
  // Emergency net only, inside the reserve: Groq (when keyed), Nemotron,
  // Gemma, free router. Per-step signals bound stalled bodies (v6.1.31).
  const groqCap = stepCap(8000, 12000);
  const groq = !skip.has('Groq') && remain() > 3000 ? await tryGroq(env, prompt, raw, groqCap, { validateDraft: opts.validateDraft, deadline, signal: stepSignal(groqCap) }) : null;
  if (groq) return await accept(groq, 'Groq');
  const orNemotron = await tryOpenRouter(env, prompt, ['nvidia/nemotron-3-ultra-550b-a55b:free'], raw, promptHash, deadline, skip, opts.validateDraft, chainSignal, [9000], 11000);
  if (orNemotron) return orNemotron;
  const orFree = await tryOpenRouter(env, prompt, ['google/gemma-4-31b-it:free', 'openrouter/free'], raw, promptHash, deadline, skip, opts.validateDraft, chainSignal, [7000, 5000], 0);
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

const GROQ_MODEL = 'llama-3.3-70b-versatile';

// Groq (OpenAI-shaped, separate infra, very fast). Active only when the
// GROQ_API_KEY secret exists; silently skipped until then.
async function tryGroq(env, prompt, raw, timeoutMs, opts = {}) {
  const callStartedTs = Date.now();
  const note = (line) => noteAIFailure(line, callStartedTs);
  if (!env.GROQ_API_KEY) { note('emergency Groq llama-3.3-70b-versatile: skipped (no key)'); return null; }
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
      throw new Error(httpError(res.status, errText));
    }
    const { text, error, finish } = extractChatText(await res.json());
    if (error) throw new Error(error);
    if (raw ? isRawDraftUsable(text) : isValidAIResponse(text)) {
      // Raw mode: a non-empty draft passes, but a finish_reason of 'length'
      // means the model was cut off at the token cap — the caller's validator
      // will reject the tail-less draft, so record the cause here.
      if (raw && finish === 'length') note('emergency Groq llama-3.3-70b-versatile: truncated at max_tokens');
      if (raw && opts.validateDraft) {
        const done = await finishDraft('emergency Groq llama-3.3-70b-versatile', text, opts.validateDraft, async () => {
          const remain = opts.deadline ? opts.deadline - Date.now() : 12000;
          if (remain < 3000) return null;
          return await tryGroq(env, buildCompletionPrompt(prompt, text), true, Math.min(12000, remain), { ...(opts.signal ? { signal: opts.signal } : {}) });
        }, 'Groq', note);
        if (done) {
          console.log('[AI] Groq SUCCESS (raw, validated), length:', done.length);
          return done;
        }
        return null;
      }
      console.log('[AI] Groq SUCCESS, length:', text.length);
      return text;
    }
    lastAIValidation = { errors: [finish === 'length' ? 'truncated' : aiValidationReason(text)], draft: text || null, truncated: finish === 'length', source: 'Groq' };
    note(`emergency Groq llama-3.3-70b-versatile: invalid response (${finish === 'length' ? 'truncated' : aiValidationReason(text)})`);
    return null;
  } catch (e) {
    console.error('[AI] groq fail:', e.message);
    note(`emergency Groq llama-3.3-70b-versatile: ${shortErr(e.message)}`);
    return null;
  }
}

async function tryOpenRouter(env, prompt, models, raw, promptHash, deadline, skipSources = new Set(), validateDraft, signal = null, caps = [], reserveAfterMs = 0) {
  console.log('[AI] Trying OpenRouter FREE models...');
  if (!env.OPENROUTER_API_KEY) {
    console.log('[AI] No OpenRouter key, giving up');
    noteAIFailure('emergency OpenRouter: no key', Date.now());
    return null;
  }

  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    const callStartedTs = Date.now();
    const note = (line) => noteAIFailure(line, callStartedTs);
    const label = `emergency OpenRouter ${getShortModelName(model)} (${model})`;
    const remaining = deadline - Date.now();
    if (remaining < 1500) { console.log('[AI] Global AI deadline reached, stopping chain'); break; }
    if (skipSources.has(getShortModelName(model))) {
      console.log(`[AI] ${model} skipped: produced the rejected draft`);
      note(`${label}: skipped (produced the rejected draft)`);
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
        note(`${label}: ${httpError(res.status, errText)}`);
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
        note(`${label}: ${shortErr(error)}`);
        continue;
      }

      if (raw ? isRawDraftUsable(text) : isValidAIResponse(text)) {
        // Raw mode: a non-empty draft passes, but finish_reason 'length' means
        // the model was cut off at the token cap — the caller's validator will
        // reject the tail-less draft, so record the cause here.
        if (raw && finish === 'length') note(`${label}: truncated at max_tokens`);
        if (raw && validateDraft) {
          const done = await finishDraft(label, text, validateDraft, async () => {
            const remain = deadline - Date.now();
            if (remain < 3000) return null;
            const r = await tryOpenRouter(env, buildCompletionPrompt(prompt, text), [model], true, promptHash, deadline, skipSources, undefined, signal);
            return r?.text || null;
          }, getShortModelName(model), note);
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
      lastAIValidation = { errors: [finish === 'length' ? 'truncated' : aiValidationReason(text)], draft: text || null, truncated: finish === 'length', source: getShortModelName(model) };
      note(`${label}: invalid response (${finish === 'length' ? 'truncated' : aiValidationReason(text)})`);
    } catch (e) {
      console.error(`[AI] ${model} fail:`, e.message);
      note(`${label}: ${shortErr(e.message)}`);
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
      return { ok: false, error: httpError(400, txt), source: 'Gemini' };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, source: 'Gemini' };
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text && text.toLowerCase().includes('ok')) return { ok: true, source: 'Gemini 3.5 Flash-Lite' };
    return { ok: false, error: `Unexpected: ${safeReportText(text || 'empty', 100)}`, source: 'Gemini' };
  } catch (e) {
    return { ok: false, error: safeReportText(e.message, 180), source: 'Gemini' };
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

export { getAIAnalysis, getLastAIFailureReasons, getLastAIRunDiagnostics, aiDiagnosticsDetails, getLastAIFailedSources, getLastAITimedOutSources, getLastAIValidation, testGeminiConnection, buildAIPrompt, isValidAIResponse, isRawDraftUsable, stateDigest, buildFlagshipPrompt, buildFlashPrompt, numericCorpus, extractNumbers, validateGrounded, parseFlagship, validateFlagship, __resetGeminiGeoBlock };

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
