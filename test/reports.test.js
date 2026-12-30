import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRunContext, formatAdminReport } from '../src/reports.js';
import { getAIAnalysis, getLastAIRunDiagnostics, aiDiagnosticsDetails, extractNumbers, validateGrounded, fallbackShare } from '../src/ai.js';
import { sendChannelTrending } from '../src/senders.js';

const slot = Date.parse('2026-12-12T08:00:00.000Z');

test('scheduled bundle and cron reports carry exact Tehran/UTC time, duration and version', () => {
  const run = makeRunContext('bundle AI analysis', { trigger: 'scheduled', cron: '0 */8 * * *', scheduledTs: slot, startedTs: slot + 2000 });
  const text = formatAdminReport({ title: '[CRON] bundle AI analysis failed', run, outcome: 'no channel post', finishedTs: slot + 92000, details: ['error: <b>bad</b> & broken'] });
  assert.match(text, /version: v6\.1\.46/);
  assert.match(text, /trigger: scheduled cron \(0 \*\/8 \* \* \*\)/);
  assert.match(text, /scheduled slot: 2026-12-12 11:30:00 Asia\/Tehran \(2026-12-12T08:00:00\.000Z\)/);
  assert.match(text, /started: 2026-12-12 11:30:02 Asia\/Tehran/);
  assert.match(text, /finished: 2026-12-12 11:31:32 Asia\/Tehran/);
  assert.match(text, /duration: 90\.0s/);
  assert.ok(text.includes('&lt;b&gt;bad&lt;/b&gt; &amp; broken'));
});

test('manual report never invents a slot; secrets and long details are bounded', () => {
  const run = makeRunContext('flagship analysis', { startedTs: slot });
  const details = [`error: https://example.com/x?key=hidden-value Authorization: Bearer hidden-value`, ...Array.from({ length: 80 }, (_, i) => `detail ${i} ${'x'.repeat(100)}`)];
  const text = formatAdminReport({ title: 'Manual failure', run, outcome: 'no channel post', finishedTs: slot + 1500, details });
  assert.match(text, /trigger: manual/);
  assert.match(text, /scheduled slot: none \(manual run\)/);
  assert.ok(!text.includes('hidden-value'));
  assert.ok(text.length <= 3900, text.length);
  assert.match(text, /middle details omitted/);
  assert.match(text, /detail 79/);
});

test('no-data skip uses the scheduled context', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => { sent.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true, result: {} }) }; };
  try {
    await sendChannelTrending({ TELEGRAM_BOT_TOKEN: 'test', ADMIN_ID: '999', TELEGRAM_CHANNEL_ID: '-100123' }, makeRunContext('trending', { trigger: 'scheduled', cron: '*/30 * * * *', scheduledTs: slot, startedTs: slot }));
    assert.match(sent[0].text, /Trending skipped — no data/);
    assert.match(sent[0].text, /outcome: skipped; no channel post/);
    assert.match(sent[0].text, /2026-12-12 11:30:00 Asia\/Tehran/);
  } finally { globalThis.fetch = realFetch; }
});

test('AI diagnostics name initial, repairs, clean HTTP errors and emergency fallback', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('generativelanguage')) return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'draft '.repeat(60) }] }, finishReason: 'STOP' }] }) };
    return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw: JSON.stringify({ error: { message: 'rate limited upstream' } }) } } }) };
  };
  try {
    const result = await getAIAnalysis({ GEMINI_API_KEY: 'test', OPENROUTER_API_KEY: 'test' }, 'prompt', { raw: true, deadline: Date.now() + 20000, validateDraft: () => ({ ok: false, errors: ['missing VERDICT'] }) });
    assert.equal(result, null);
    const lines = aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI').join('\n');
    assert.match(lines, /budget: 20\.0s; remaining:/);
    assert.match(lines, /emergency fallback: ran/);
    assert.match(lines, /gemini-3\.5-flash-lite #1 initial/);
    assert.match(lines, /repair 1/);
    assert.match(lines, /repair 2/);
    assert.match(lines, /gemini-3\.6-flash repair 1/);
    assert.match(lines, /emergency OpenRouter Nemotron.*HTTP 429 — rate limited upstream/);
    assert.match(lines, /\[call \d\d:\d\d:\d\d Tehran; \+.*from AI start; duration/);
    assert.match(lines, /validation errors: missing VERDICT/);
    assert.ok(!lines.includes('{"error"'));
  } finally { globalThis.fetch = realFetch; }
});

test('AI diagnostics preserve retry labels and timeout status', () => {
  const lines = aiDiagnosticsDetails({ startedTs: slot, deadline: slot + 60000, finishedTs: slot + 20000, fallbackRan: false, reasons: ['Google gemini-3.5-flash-lite #1 retry 1: Timeout after 20000ms'], validation: null }, 'AI').join('\n');
  assert.match(lines, /retry 1: Timeout after 20000ms/);
  assert.match(lines, /remaining: 40\.0s; emergency fallback: did not run/);
});


test('Persian units ground exact live volume and reports fold details', () => {
  assert.deepEqual(extractNumbers('حجم ۷۰.۷۲ میلیارد دلار و ۱.۶۶ تریلیون'), [70.72e9, 1.66e12]);
  assert.equal(validateGrounded('حجم 70.72 میلیارد دلار', { prices: [], global: { volume24h: 70720470044.27441 }, news: [] }).ok, true);
  const text = formatAdminReport({ title: 'AI analysis failed', run: makeRunContext('bundle AI analysis', { trigger: 'scheduled', cron: '0 */8 * * *', scheduledTs: slot, startedTs: slot }), outcome: 'no channel post', finishedTs: slot + 46000, details: ['AI started: exact', 'validation errors: ungrounded numbers: [1]', 'validation errors: ungrounded numbers: [1]'] });
  assert.ok(text.indexOf('validation errors') < text.indexOf('<blockquote expandable>'));
  assert.equal(text.match(/validation errors/g).length, 1);
  assert.match(text, /<blockquote expandable>[\s\S]*scheduled slot:[\s\S]*<\/blockquote>$/);
});

test('v6.1.40 chain: timeout gets no same-model retry, Google 429 stops Google', async () => {
  const realFetch = globalThis.fetch;
  const draft = 'word '.repeat(80);
  const run = async (google) => { const calls = [];
    globalThis.fetch = async (url, o = {}) => { const u = String(url);
      if (u.includes('generativelanguage')) { calls.push(u.includes('3.6') ? '3.6' : 'lite'); return google(u); }
      calls.push(JSON.parse(o.body).model); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: draft }, finish_reason: 'stop' }] }), text: async () => '' }; };
    const r = await getAIAnalysis({ GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' }, 'p', { raw: true, deadline: Date.now() + 90000, geminiWaitsMs: [1, 1] });
    return { r, calls }; };
  try {
    let x = await run(() => { throw new Error('Aborted (time cap)'); });
    assert.deepEqual(x.calls.slice(0, 2), ['lite', '3.6'], 'no retry after a spent cap');
    x = await run(() => ({ ok: false, status: 429, text: async () => 'quota' }));
    assert.ok(!x.calls.includes('3.6') && x.calls.filter(c => c === 'lite').length === 1, '429 stops Google');
    x = await run(() => ({ ok: false, status: 503, text: async () => 'high demand' }));
    assert.deepEqual(x.calls.slice(0, 3), ['lite', 'lite', '3.6'], 'one quick 5xx retry only');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.42 flash budget: real fallback shares, no Gemini 503 retry', async () => {
  assert.equal(fallbackShare(36000, 18000, 0.4), 14400);
  assert.equal(fallbackShare(21600, 12000, 0.45), 9720);
  const realFetch = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, o = {}) => { const u = String(url);
    if (u.includes('generativelanguage')) { calls.push(u.includes('3.6') ? '3.6' : 'lite'); return { ok: false, status: 503, text: async () => 'high demand' }; }
    calls.push(JSON.parse(o.body).model);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'word '.repeat(80) }, finish_reason: 'stop' }] }), text: async () => '' }; };
  try {
    await getAIAnalysis({ GEMINI_API_KEY: 'x', OPENROUTER_API_KEY: 'x' }, 'p', { raw: true, deadline: Date.now() + 60000, geminiWaitsMs: [], geminiCapMs: 12000, fallbackReserveMs: 36000, skipReasons: { Gemma: 'HTTP 429 earlier this tick' } });
    assert.deepEqual(calls.slice(0, 2), ['lite', '3.6']);
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.45 bundle: transient Gemini 503 loops back after fast fallback failures, free router capped', async () => {
  assert.equal(fallbackShare(63800, 30000, 0.75), 30000, 'free router never inherits all remaining budget');
  const realFetch = globalThis.fetch, calls = [];
  let lite = 0;
  globalThis.fetch = async (url, o = {}) => { const u = String(url);
    if (u.includes('generativelanguage')) {
      if (u.includes('3.6')) { calls.push('3.6'); throw new Error('Aborted (time cap)'); }
      calls.push('lite'); lite++;
      if (lite <= 2) return { ok: false, status: 503, text: async () => 'high demand' };
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'word '.repeat(80) }] }, finishReason: 'STOP' }] }) };
    }
    const model = JSON.parse(o.body).model; calls.push(model);
    if (model.includes('nemotron')) return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'Provider returned error', metadata: { provider_name: 'NVIDIA', code: 400 } } }) };
    return { ok: false, status: 429, text: async () => 'rate limited' };
  };
  try {
    const r = await getAIAnalysis({ GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' }, 'p', { raw: true, deadline: Date.now() + 90000, geminiWaitsMs: [1] });
    assert.equal(r.source, 'Gemini', 'second Gemini pass saves the slot');
    assert.deepEqual(calls, ['lite', 'lite', '3.6', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free', 'lite']);
    const lines = aiDiagnosticsDetails(getLastAIRunDiagnostics(), 'AI').join('\n');
    assert.match(lines, /Nemotron.*HTTP 400 — Provider returned error \(NVIDIA 400\)/);
    assert.ok(getLastAIRunDiagnostics().calls.some(c => c.mode === 'retry 2' && c.outcome === 'success'), 'second pass recorded in diagnostics calls');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.45 bundle: too-short stub gets fresh retry not repair, rescue pass saves slot', async () => {
  const realFetch = globalThis.fetch, calls = [];
  let lite = 0;
  const ok = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), text: async () => '' });
  globalThis.fetch = async (url, o = {}) => { const u = String(url);
    if (u.includes('generativelanguage')) {
      if (u.includes('3.6')) { calls.push('3.6'); throw new Error('Aborted (time cap)'); }
      calls.push('lite'); lite++;
      if (lite === 1) return ok('<b>Market Overview</b> —'); // Dec 22: 24-char stub
      if (lite === 2) return { ok: false, status: 503, text: async () => 'high demand' };
      if (lite === 3) throw new Error('Aborted (time cap)');
      return ok('word '.repeat(80)); // second pass
    }
    const model = JSON.parse(o.body).model; calls.push(model);
    if (model.includes('nemotron')) throw new Error('Aborted (time cap)');
    return { ok: false, status: 429, text: async () => 'rate limited' };
  };
  try {
    const r = await getAIAnalysis({ GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' }, 'p', { raw: true, deadline: Date.now() + 90000, geminiWaitsMs: [1] });
    assert.equal(r.source, 'Gemini', 'second Gemini pass saves the slot');
    assert.deepEqual(calls, ['lite', 'lite', 'lite', '3.6', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free', 'lite']);
    assert.ok(!getLastAIRunDiagnostics().calls.some(c => String(c.mode).startsWith('repair')), 'stub never goes to validator repair');
    assert.ok(getLastAIRunDiagnostics().calls.some(c => c.mode === 'retry 2' && c.outcome === 'success'), 'rescue pass recorded');
  } finally { globalThis.fetch = realFetch; }
});

test('v6.1.46 bundle: final-pass 2-section draft gets repair slice', async () => {
  const realFetch = globalThis.fetch, calls = [];
  let lite = 0;
  const ok = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), text: async () => '' });
  const valid = '<b>Market Overview</b> Calm tape with patient traders and steady liquidity across majors today. '.repeat(3)
    + '\n<b>Bullish Factors</b> Demand holds.\n<b>Conclusion</b> Stay patient.\n---PERSIAN---\n• نتیجه روشن است';
  globalThis.fetch = async (url, o = {}) => { const u = String(url);
    if (u.includes('generativelanguage')) {
      if (u.includes('3.6')) { calls.push('3.6'); throw new Error('Aborted (time cap)'); }
      calls.push('lite'); lite++;
      const body = JSON.parse(o.body).contents[0].parts[0].text;
      if (body.includes('REPAIR, DO NOT START')) return ok(valid);
      if (lite === 1) return { ok: false, status: 503, text: async () => 'high demand' };
      if (lite <= 3) throw new Error('Aborted (time cap)'); // retry + second pass
      return ok('<b>Market Overview</b> ' + 'Calm defensive tape persists while traders wait. '.repeat(8) + '\n<b>Bullish Factors</b> Demand holds.');
    }
    const model = JSON.parse(o.body).model; calls.push(model);
    if (model.includes('gemma')) return { ok: false, status: 429, text: async () => 'rate limited' };
    throw new Error('Aborted (time cap)');
  };
  try {
    const r = await getAIAnalysis({ GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' }, 'p', { deadline: Date.now() + 90000, geminiWaitsMs: [1] });
    assert.equal(r.source, 'Gemini');
    assert.ok(r.text.includes('<b>Conclusion</b>'), 'repair returns complete sections');
    assert.ok(getLastAIRunDiagnostics().calls.some(c => c.mode === 'repair 1' && c.outcome === 'success'));
  } finally { globalThis.fetch = realFetch; }
});
