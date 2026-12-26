import { test } from 'node:test';
import assert from 'node:assert/strict';

const kv = (seed = {}) => { const m = new Map(Object.entries(seed)); return { get: async k => m.get(k) ?? null, put: async (k,v) => m.set(k,String(v)), delete: async k => m.delete(k), _m:m }; };
const res = (body, status=200) => ({ ok: status<300, status, json: async()=>body, text: async()=>typeof body==='string'?body:JSON.stringify(body) });
const state = () => ({ ts: Date.now(), source:'CoinGecko',
  prices:[{id:'bitcoin',current_price:47610,price_change_percentage_24h:1.2,price_change_percentage_7d_in_currency:-2.1,total_volume:1e10,market_cap:9e11},{id:'ethereum',current_price:2500,price_change_percentage_24h:.5,price_change_percentage_7d_in_currency:null}],
  global:{marketCap:2e12,volume24h:8e10,btcDominance:55.5}, fearGreed:{now:40,yday:38},
  derivatives:{fundingBtc:.0123,fundingEth:-.004,fundingSol:0,oiUsd:5e9,oiDeltaPct:1,dvol:65,dvolKind:'RV7d'},
  onchain:null, defi:{tvl:8e10,stableSupply:2.5e11,stableDelta7dPct:.26}, macro:null,
  news:[{title:'Bitcoin sub-$46K in earlier trade',src:'X',ts:Date.now()-3*3600000}],
  btcSpark:Array.from({length:168},(_,i)=>46500+i*10), regime:{label:'RANGE',score:50,reasons:['BTC 7d -2.1%']},
  _levels:{h24:49000,l24:46500,h7:51000,l7:45000} });
const draft = `===VERDICT===
Bitcoin is range-bound at $47,610 with a calm tape.
===OVERVIEW===
BTC trades at $47,610 while traders wait for a decisive range break. Liquidity is steady.
===DRIVERS===
1. Quiet spot flows — participation stayed light across the majors
2. Calm leverage — funding stayed muted and liquidations were minimal
3. Steady structure — price held its recent range without a break
===SCENARIOS===
===SCENARIO:BASE===
Lean: FLAT
Level: NONE
Side: NONE
Text: While the range holds, sideways drift continues and dips attract patient bids.
===SCENARIO:BULL===
Lean: UP
Level: 49000
Side: ABOVE
Text: A decisive break above the range high would invite momentum buyers back in.
===SCENARIO:BEAR===
Lean: DOWN
Level: 46500
Side: BELOW
Text: A decisive break below the range low would open a deeper correction.
===WATCH===
The next scheduled macro release matters for volatility.
===PERSIAN===
حکم: بیت‌کوین در محدوده نوسان می‌کند
سطوح: حمایت و مقاومت محدوده اخیر کلیدی‌اند
سناریو: پایه ادامه نوسان در محدوده است
مراقبت: داده‌های کلان پیش رو مهم است`;

test('v6.1.34 flagship: fresh-price guard, deterministic invalidation, strict structure', async () => {
  const { validateFlagship, extractNumbers, stateDigest } = await import('../src/ai.js');
  const s=state(); const ok=validateFlagship(draft,s);
  assert.ok(ok.ok, ok.errors.join('; '));
  assert.match(ok.parsed.invalidation, /\$46,500.*\$49,000/);
  const legacy=validateFlagship(draft.replace('===PERSIAN===','===INVALIDATION===\nFear above 50 invalidates it.\n===PERSIAN==='),s);
  assert.ok(legacy.ok && !legacy.parsed.invalidation.includes('50 invalidates'), legacy.errors.join('; '));
  const stale=validateFlagship(draft.replace('BTC trades at $47,610','BTC is sub-$46K'),s);
  assert.ok(stale.errors.some(e=>e.includes('current BTC $47,610')), stale.errors.join('; '));
  assert.ok(validateFlagship(draft.replace('BTC trades at $47,610','BTC was sub-$46K earlier'),s).ok);
  assert.equal(validateFlagship(draft+'\n',s).ok,true);
  assert.ok(validateFlagship(draft.replace('3. Steady','3. Steady\n4. Extra — one too many\n3b. Steady'),s).errors.some(e=>e.includes('exactly 3')));
  assert.ok(validateFlagship(draft.replace('Side: ABOVE','Side: BELOW'),s).errors.some(e=>e.includes('BULL: side')));
  assert.ok(validateFlagship(draft.replace('Level: 49000','Level: 47610'),s).errors.some(e=>e.includes('range bound')));
  assert.ok(validateFlagship(draft.replace('حکم: بیت‌کوین در محدوده نوسان می‌کند\nسطوح:','سطوح: x\nحکم:'),s).errors.length);
  assert.deepEqual(extractNumbers('$۴۷,۶۱۰ و ٢٥.٩'),[47610,25.9]);
  const d=stateDigest(s);
  assert.ok(d.includes('funding BTC +0.012%') && d.includes('(7d +0.26%)') && d.includes('3.0h ago') && d.includes('Realized vol 7d'),d);
});

test('v6.1.34 news: age, future, undated, dedup and watchlist reserve', async () => {
  const { getNews } = await import('../src/state.js');
  const now=Date.now(); const item=(t,ts)=>`<item><title>${t}</title><pubDate>${new Date(ts).toUTCString()}</pubDate></item>`;
  const fresh=Array.from({length:10},(_,i)=>item(`Fed rate story ${i} ${['hack','tariff','oil','cpi','etf','coinbase','binance','ripple','nvidia','quantum'][i]}`,now-i*60000)).join('');
  const xml=`<rss>${fresh}${item('Tether reserve update',now-30*3600000)}${item('Fed stale',now-40*3600000)}${item('Fed future',now+3600000)}${item('Blackrock clock skew',now+4*60000)}<item><title>Fed undated</title><pubDate>junk</pubDate></item></rss>`;
  const old=globalThis.fetch; globalThis.fetch=async()=>({ok:true,text:async()=>xml,json:async()=>({})});
  try { const n=await getNews(); assert.ok(n.slice(0,8).some(x=>x.title.includes('Tether'))); assert.ok(n.some(x=>x.title.includes('skew')),'small feed clock skew kept'); assert.ok(!n.some(x=>/stale|future|undated/.test(x.title))); assert.equal(new Set(n.map(x=>x.title)).size,n.length); }
  finally { globalThis.fetch=old; }
});

test('v6.1.34 AI calls are structured and legacy grounding repairs', async () => {
  const { getAIAnalysis, getLastAIRunDiagnostics, __resetGeminiGeoBlock } = await import('../src/ai.js'); __resetGeminiGeoBlock();
  const old=globalThis.fetch; let n=0;
  const good='<b>Market Overview</b> '+'Calm range with steady liquidity and patient traders. '.repeat(4)+'\n<b>Bullish Factors</b> Demand.\n<b>Conclusion</b> Neutral.\n---PERSIAN---\n• نتیجه روشن است';
  globalThis.fetch=async()=>{ n++; return n===1?res('capacity',503):res({candidates:[{content:{parts:[{text:n===2?good+' $999,999':good}]}}]}); };
  try {
    const r=await getAIAnalysis({ALERTS_KV:kv(),GEMINI_API_KEY:'g'},'p',{geminiWaitsMs:[1],deadline:Date.now()+30000,validateDraft:t=>t.includes('999')?{ok:false,errors:['ungrounded numbers: [999999]']}:{ok:true,errors:[]}});
    assert.ok(r && !r.text.includes('999'));
    assert.deepEqual(r.calls.map(c=>c.mode),['initial','retry 1','repair 1']);
    assert.equal(r.winningCall.model,'gemini-3.5-flash-lite'); assert.ok(r.calls.every(c=>c.finishedTs>=c.startedTs && c.durationMs>=0));
    assert.equal(getLastAIRunDiagnostics().calls.length,3);
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 Telegram: 429 once, ambiguous send not retried, split bound', async () => {
  const { tgMethod, splitTelegramHtml } = await import('../src/telegram.js'); const old=globalThis.fetch; let n=0;
  globalThis.fetch=async()=>{ n++; return n===1?res({ok:false,error_code:429,description:'slow',parameters:{retry_after:0}},429):res({ok:true,result:{message_id:1}}); };
  try { assert.equal((await tgMethod('t','sendMessage',{})).result.message_id,1); assert.equal(n,2);
    n=0; globalThis.fetch=async()=>{n++; throw new Error('Timeout after 15000ms');};
    await assert.rejects(()=>tgMethod('t','sendRichMessage',{}),
      (e)=>e.ambiguous===true && e.message==='Telegram sendRichMessage: Timeout after 15000ms (ambiguous; may have posted, not retried)'); assert.equal(n,1);
    const { dedupSend } = await import('../src/store.js'); const store=kv();
    await assert.rejects(()=>dedupSend({ALERTS_KV:store},'price',()=>tgMethod('t','sendRichMessage',{})));
    assert.ok(await store.get('dedup:send:price'),'ambiguous send is dedup-stamped');
    const rec=[...store._m.entries()].find(([k])=>k.startsWith('product:run:')); assert.equal(JSON.parse(rec[1]).outcome,'unknown');
    assert.ok(splitTelegramHtml('<blockquote>'+('word '.repeat(2000))+'</blockquote>').every(x=>x.length<=4096));
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 dedup lock and post-send bookkeeping', async () => {
  const { dedupSend, DEDUP_SKIPPED, sendOutcome } = await import('../src/store.js');
  const locked=kv({'dedup:lock:x':JSON.stringify({ts:Date.now(),token:'a'})});
  assert.equal(await dedupSend({ALERTS_KV:locked},'x',async()=>{throw new Error('no')}),DEDUP_SKIPPED);
  const m=new Map(); let puts=0;
  const env={ALERTS_KV:{get:async k=>m.get(k)??null,put:async(k,v)=>{if(++puts>1)throw new Error('kv down');m.set(k,v)},delete:async k=>m.delete(k)}};
  assert.equal((await dedupSend(env,'y',async()=>({result:{message_id:9}}))).result.message_id,9);
  assert.equal(sendOutcome([]),'no post'); assert.equal(sendOutcome({result:{}}),'unknown');
});

test('v6.1.34 null data, movers exclusions, futures and weekly', async () => {
  const { getCoinsBinance, getTopGainersLosersBinance } = await import('../src/data.js');
  const { buildFutures } = await import('../src/posts.js'); const { buildRichWeekly } = await import('../src/rich.js');
  const old=globalThis.fetch;
  globalThis.fetch=async url=>String(url).includes('symbols=')?res([{symbol:'BTCUSDT',lastPrice:'10',priceChangePercent:'1',volume:'2'}]):res([
    {symbol:'XAUTUSDT',lastPrice:'1',priceChangePercent:'50',quoteVolume:'9000000'},{symbol:'USDEUSDT',lastPrice:'1',priceChangePercent:'40',quoteVolume:'9000000'},{symbol:'BTCUSDT',lastPrice:'10',priceChangePercent:'2',quoteVolume:'9000000'},...Array.from({length:9},(_,i)=>({symbol:`C${i}USDT`,lastPrice:'1',priceChangePercent:String(1-i),quoteVolume:'9000000'}))]);
  try { const c=(await getCoinsBinance())[0]; assert.equal(c.price_change_percentage_7d_in_currency,null); assert.equal(c.market_cap,null);
    const movers=await getTopGainersLosersBinance(); assert.equal(movers.source,'Binance'); assert.equal(movers.gainers[0].symbol,'BTC'); assert.ok(![...movers.gainers,...movers.losers].some(x=>['XAUT','USDE'].includes(x.symbol)));
  } finally { globalThis.fetch=old; }
  const f=await buildFutures({BTCUSDT:{fundingRate:.01,openInterest:5e9,longShortRatio:null},ETHUSDT:{fundingRate:null,openInterest:null,longShortRatio:null}});
  assert.ok(f.includes('CoinGecko derivatives') && !f.includes('L/S') && !f.includes('ETH'));
  const s=state(); const w=buildRichWeekly(s,{regimePath:'',scorecard:{posts:0}});
  const details=w.slice(w.indexOf('<details>')); assert.ok(details.includes('BTC') && !details.includes('ETH'), details);
});

test('v6.1.34 macro null: calendar skips, spike still runs', async () => {
  const { sendChannelMacroCalendar, checkMacroEvents } = await import('../src/senders.js');
  const old=globalThis.fetch; const tg=[];
  globalThis.fetch=async(url,o={})=>{ tg.push({url:String(url),body:JSON.parse(o.body||'{}')}); return res({ok:true,result:{message_id:tg.length}}); };
  try { const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_ID:'9',ALERTS_KV:kv()};
    const s=state(); assert.equal(await sendChannelMacroCalendar(env,s),undefined);
    s.prices[0].price_change_percentage_24h=6; await checkMacroEvents(env,s);
    assert.ok(tg.some(x=>x.body.chat_id==='9')); assert.ok(tg.some(x=>x.url.includes('sendPoll')));
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 flagship history records validated and send_failed', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const { __resetGeminiGeoBlock } = await import('../src/ai.js'); __resetGeminiGeoBlock();
  const old=globalThis.fetch; const store=kv();
  globalThis.fetch=async(url,o={})=>{ const u=String(url);
    if(u.includes('generativelanguage')) return res({candidates:[{content:{parts:[{text:draft}]}}]});
    if(u.includes('getStickerSet')) return res({ok:true,result:{stickers:[]}});
    if(u.includes('sendRichMessage')) return res({ok:false,error_code:403,description:'Forbidden'},403);
    return res({ok:true,result:{message_id:44}}); };
  try { const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_ID:'9',GEMINI_API_KEY:'g',ALERTS_KV:store};
    await assert.rejects(()=>sendChannelFlagship(env,state()));
    const runs=JSON.parse(await store.get('flagship:runs'));
    assert.deepEqual(runs.map(r=>r.outcome),['validated','send_failed']);
    assert.equal(runs[1].version,'6.1.45'); assert.equal(runs[1].attempts[0].calls[0].model,'gemini-3.5-flash-lite');
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 fetch body timeout', async () => {
  const { fetchWithTimeout } = await import('../src/utils.js'); const old=globalThis.fetch;
  globalThis.fetch=async(url,o)=>({ok:true,json:async()=>new Promise((_,rej)=>o.signal.addEventListener('abort',()=>rej(Object.assign(new Error('aborted'),{name:'AbortError'})),{once:true}))});
  try { const r=await fetchWithTimeout('https://x',{},10); await assert.rejects(()=>r.json(),/Timeout/); }
  finally { globalThis.fetch=old; }
});

test('v6.1.34 review: present-price guard passes derivatives/news, no-levels flagship is NONE', async () => {
  const { validateFlagship, buildFlagshipPrompt, extractNumbers } = await import('../src/ai.js');
  const s=state();
  // Stale direct claims still fail, bare "at" included when it is direct.
  for (const stale of ['BTC is sub-$46K','BTC at $46K','Bitcoin trades at $46K'])
    assert.ok(validateFlagship(draft.replace('BTC trades at $47,610',stale),s).errors.some(e=>e.includes('current BTC $47,610')), stale);
  // Derivatives / news figures are not the price: raw OI+volume (noun
  // exclusion), $900B cap, $500M ETF inflows, $250B stablecoin supply.
  const ds=state(); ds.news=[{title:'Bitcoin ETF inflows above $500M',src:'X',ts:Date.now()}];
  const deriv=draft
    .replace('BTC trades at $47,610 while traders wait for a decisive range break. Liquidity is steady.',
      'BTC open interest above $5,000,000,000, BTC volume above $10,000,000,000 and Bitcoin market cap above $900B. BTC ETF inflows above $500M while stablecoin supply above $250B.')
    .replace('1. Quiet spot flows — participation stayed light across the majors','1. ETF inflows — Bitcoin ETF inflows above $500M');
  const dv=validateFlagship(deriv,ds); assert.ok(dv.ok, dv.errors.join('; '));
  // No sparkline: prompt asks NONE/NONE, a disobedient numeric Level is
  // normalized away, and invalidation carries no invented figure.
  const ns=state(); delete ns._levels;
  for (const lang of ['en','fa']) { const pr=buildFlagshipPrompt(ns,lang);
    assert.ok(pr.includes('UNAVAILABLE') && pr.includes('Level: NONE') && !pr.includes('Side: ABOVE') && !pr.includes('Side: BELOW'), lang); }
  const nv=validateFlagship(draft,ns);
  assert.ok(nv.ok, nv.errors.join('; '));
  assert.ok(nv.parsed.scenarios.every(x=>x.level===null && x.side==='NONE'));
  assert.ok(!nv.parsed.invalidation.includes('$'), nv.parsed.invalidation);
  // Wrapped/bulleted/bold Persian labels normalize to the bare shape.
  const wrapped=draft.replace('حکم:','• **حکم:**').replace('سطوح:','- <b>سطوح:</b>')
    .replace('سناریو:','**سناریو**:').replace('مراقبت: داده‌های','مراقبت:\nداده‌های');
  const wv=validateFlagship(wrapped,s);
  assert.ok(wv.ok, wv.errors.join('; ')); assert.ok(!wv.parsed.persian.includes('**'), wv.parsed.persian);
  assert.deepEqual(extractNumbers('24-hour and 30-day moves, $47,610'),[47610]);
});

test('v6.1.34 review: alert toggle validates coin:direction', async () => {
  const { processWebhook } = await import('../src/bot.js');
  const old=globalThis.fetch; const store=kv();
  globalThis.fetch=async()=>res({ok:true,result:{message_id:2}});
  const env={TELEGRAM_BOT_TOKEN:'t',ADMIN_ID:'1',ALERTS_KV:store};
  const tap=(data)=>processWebhook({callback_query:{id:'q',from:{id:1},data,message:{chat:{id:1},message_id:2}}},env);
  try {
    await tap('toggle:bitcoin:above');
    assert.equal(await store.get('alert:cfg:bitcoin:above'),'1');
    await tap('toggle:bitcoin:sideways'); await tap('toggle:dogecoin:above');
    await tap('toggle:bitcoin:above:extra'); await tap('toggle:constructor:above');
    assert.deepEqual([...store._m.keys()],['alert:cfg:bitcoin:above']);
    await tap('toggle:bitcoin:above'); assert.equal(await store.get('alert:cfg:bitcoin:above'),null);
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 review: Rich 400 fallback, 429 cap, partial chunk recorded', async () => {
  const { tgMethod, sendRich, sendMessage } = await import('../src/telegram.js');
  const { dedupSend } = await import('../src/store.js');
  const old=globalThis.fetch; let n=0;
  try {
    globalThis.fetch=async()=>{ n++; return res({ok:false,error_code:429,description:'slow',parameters:{retry_after:60}},429); };
    await assert.rejects(()=>tgMethod('t','sendMessage',{}),/slow/); assert.equal(n,1,'long 429 surfaced, not retried early');
    globalThis.fetch=async(url)=>String(url).includes('sendRichMessage')
      ? res({ok:false,error_code:400,description:'Bad Request: message is too long'},400)
      : res({ok:true,result:{message_id:7}});
    const rich=await sendRich({TELEGRAM_BOT_TOKEN:'t',ALERTS_KV:kv()},'9','<p>x</p>','classic');
    assert.equal(rich._format,'classic'); assert.equal(rich.result.message_id,7);
    n=0; globalThis.fetch=async()=>{ n++; return n===1?res({ok:true,result:{message_id:11}}):res({ok:false,error_code:403,description:'Forbidden'},403); };
    const store=kv(); const env={TELEGRAM_BOT_TOKEN:'t',ALERTS_KV:store};
    await assert.rejects(()=>dedupSend(env,'partial',()=>sendMessage(env,'9','word '.repeat(2000))),
      (e)=>e.partial===true && e._messages.length===1 && /partial send: 1\/\d+ chunks posted \(message_id 11\)/.test(e.message));
    assert.ok(await store.get('dedup:send:partial'),'live chunks are dedup-stamped');
  } finally { globalThis.fetch=old; }
});

test('v6.1.34 review: winningCall is only the accepted call; Persian Rich escaped once', async () => {
  const { getAIAnalysis, getLastAIRunDiagnostics } = await import('../src/ai.js');
  const { buildRichAIAnalysis } = await import('../src/rich.js');
  const old=globalThis.fetch;
  globalThis.fetch=async()=>res({choices:[{message:{content:'Calm range with steady liquidity and patient traders waiting. '.repeat(4)},finish_reason:'length'}]});
  try {
    const r=await getAIAnalysis({ALERTS_KV:kv(),GROQ_API_KEY:'g'},'p',
      {raw:true,skipSources:['Gemini'],deadline:Date.now()+30000,validateDraft:()=>({ok:false,truncated:true,errors:['missing tail']})});
    assert.equal(r,null);
    const diag=getLastAIRunDiagnostics();
    assert.ok(diag.calls.some(c=>c.mode==='completion' && c.outcome==='success'), JSON.stringify(diag.calls));
    assert.equal(diag.winningCall,null,'a completion whose joined draft failed is no winner');
  } finally { globalThis.fetch=old; }
  const h=buildRichAIAnalysis({text:'<b>Market Overview</b> Calm.\n---PERSIAN---\n• <b>حکم</b> A & B <script>',source:'Gemini'},{date:'2026-12-12',mode:'Normal'},null);
  assert.ok(h.includes('<b>حکم</b> A &amp; B &lt;script&gt;') && !h.includes('&amp;amp;'), h);
});

test('v6.1.41 flagship retry: timeout/truncated stay eligible, 429 remembered, diagnostics persisted', async () => {
  const { sendChannelFlagship } = await import('../src/senders.js');
  const { __resetGeminiGeoBlock } = await import('../src/ai.js'); __resetGeminiGeoBlock();
  const old=globalThis.fetch, store=kv(), calls=[];
  globalThis.fetch=async(url,o={})=>{ const u=String(url);
    if(u.includes('generativelanguage')) return res('high demand',503);
    if(u.includes('openrouter')) { const m=JSON.parse(o.body).model; calls.push(m);
      if(m.includes('nemotron')) { if(calls.filter(x=>x.includes('nemotron')).length===1) throw new Error('Aborted (time cap)'); return res('boom',500); }
      if(m.includes('gemma')) return res('rate limited',429);
      return calls.filter(x=>x==='openrouter/free').length===1
        ? res({choices:[{message:{content:'cut off'},finish_reason:'length'}]})
        : res({choices:[{message:{content:draft},finish_reason:'stop'}]}); }
    if(u.includes('getStickerSet')) return res({ok:true,result:{stickers:[]}});
    return res({ok:true,result:{message_id:55}}); };
  try { const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_CHAT_ID:'9',GEMINI_API_KEY:'g',OPENROUTER_API_KEY:'o',ALERTS_KV:store};
    await sendChannelFlagship(env,state());
    assert.equal(calls.filter(x=>x.includes('nemotron')).length,2,'timed-out Nemotron retried');
    assert.equal(calls.filter(x=>x.includes('gemma')).length,1,'429 Gemma never retried');
    assert.equal(calls.filter(x=>x==='openrouter/free').length,2,'truncated free router retried');
    const d=JSON.parse(await store.get('ai:lastDiagnostics'));
    assert.equal(d.attempts.length,2); assert.ok(JSON.stringify(d).includes('HTTP 429 in attempt 1'));
    assert.ok(!JSON.stringify(d.attempts[1]).includes('produced the rejected draft'));
  } finally { globalThis.fetch=old; }
});

test('v6.1.45 ungrounded-only draft: figure deleted deterministically, re-validates clean', async () => {
  const { validateFlagship, validateGrounded, scrubUngrounded } = await import('../src/ai.js');
  // Dec 25 13:00 flagship: grounded $282M headline, bare [28] repeated by
  // every repair round until the slot died.
  const s = state();
  s.news = [{ title: 'Bitcoin ETFs draw $282M on Christmas Eve, reversing weekly outflows', src: 'X', ts: Date.now() - 3600000 }];
  const bad = draft.replace('1. Quiet spot flows — participation stayed light across the majors','1. ETF inflows — spot demand returned across the majors').replace('Bitcoin is range-bound at $47,610 with a calm tape.',
    'Bitcoin ETFs draw $282M on Christmas Eve, reversing outflows over 28 sessions while the market remains in a RANGE.');
  const v = validateFlagship(bad, s);
  assert.ok(v.ok, v.errors.join('; '));
  assert.ok(v.text.includes('$282M') && !/\b28\b/.test(v.text), v.text.split('\n')[1]);
  // Dec 26 03:30 bundle: grounded $1.84T, bare [51].
  const bs = { prices: [], global: { marketCap: 1.84e12, volume24h: 5e10, btcDominance: 57.2 }, fearGreed: { now: 40, yday: 38 }, derivatives: {}, news: [], macro: null };
  const bundle = 'Market Overview — Total Market Cap at $1.84T and dominance near 51 today.';
  assert.deepEqual(validateGrounded(bundle, bs).bad, [51]);
  const scrubbed = scrubUngrounded(bundle, bs);
  assert.ok(scrubbed.includes('$1.84T') && !/\b51\b/.test(scrubbed) && validateGrounded(scrubbed, bs).ok, scrubbed);
  // Grounded figures are never touched; nothing to scrub returns null.
  assert.equal(scrubUngrounded('BTC at $47,610, fear at 40', s), null);
  // A second structural defect still rejects — scrub never masks it.
  const structural = validateFlagship(bad.replace('===WATCH===', '===WATCHX==='), s);
  assert.ok(!structural.ok && structural.errors.some((e) => e.includes('WATCH')), structural.errors.join('; '));
});
