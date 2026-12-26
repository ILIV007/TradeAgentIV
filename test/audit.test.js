import { test } from 'node:test';
import assert from 'node:assert/strict';

const kv = (seed = {}) => { const m = new Map(Object.entries(seed)); return { get: async k => m.get(k) ?? null, put: async (k,v) => m.set(k,String(v)), delete: async k => m.delete(k), list: async () => ({keys:[]}), _m:m }; };
const res = (body, status=200) => ({ ok: status<300, status, json: async()=>body, text: async()=>typeof body==='string'?body:JSON.stringify(body) });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const state = () => ({ ts: Date.now(), source:'CoinGecko',
  prices:[{id:'bitcoin',current_price:47610,price_change_percentage_24h:1.2,price_change_percentage_7d_in_currency:-2.1,total_volume:1e10,market_cap:9e11},{id:'ethereum',current_price:2500,price_change_percentage_24h:.5,price_change_percentage_7d_in_currency:null}],
  global:{marketCap:2e12,volume24h:8e10,btcDominance:55.5}, fearGreed:{now:40,yday:38},
  derivatives:{fundingBtc:.0123,fundingEth:-.004,fundingSol:0,oiUsd:5e9,oiDeltaPct:1,dvol:65,dvolKind:'RV7d'},
  onchain:null, defi:{tvl:8e10,stableSupply:2.5e11,stableDelta7dPct:.26}, macro:null, news:[],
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

test('v6.1.35 audit flagship: content, lean and untriggered far-side bounds', async () => {
  const { validateFlagship, buildFlagshipPrompt } = await import('../src/ai.js');
  const s=state(); assert.ok(validateFlagship(draft,s).ok);
  const empty=draft.replace(/BTC trades[\s\S]*?Liquidity is steady\./,'').replace('The next scheduled macro release matters for volatility.','');
  assert.ok(validateFlagship(empty,s).errors.some(e=>e.includes('overview')));
  assert.ok(validateFlagship(empty,s).errors.some(e=>e.includes('watch')));
  const backwards=draft.replace('Lean: UP\nLevel: 49000','Lean: DOWN\nLevel: 45000').replace('Lean: DOWN\nLevel: 46500','Lean: UP\nLevel: 51000');
  const bv=validateFlagship(backwards,s);
  assert.ok(bv.errors.some(e=>e.includes('BULL: lean')) && bv.errors.some(e=>e.includes('already true')), bv.errors.join('; '));

  const atHigh=state(); atHigh.prices[0].current_price=51000;
  assert.ok(buildFlagshipPrompt(atHigh).includes('ABOVE levels available: NONE'));
  const highDraft=draft.replaceAll('$47,610','$51,000').replace('Level: 49000\nSide: ABOVE','Level: NONE\nSide: NONE');
  assert.ok(validateFlagship(highDraft,atHigh).ok, validateFlagship(highDraft,atHigh).errors.join('; '));
  assert.ok(validateFlagship(highDraft.replace('Level: NONE\nSide: NONE\nText: A decisive break above','Level: 51000\nSide: ABOVE\nText: A decisive break above'),atHigh).errors.some(e=>e.includes('already true')));

  const atLow=state(); atLow.prices[0].current_price=45000;
  const lowDraft=draft.replaceAll('$47,610','$45,000').replace('Level: 49000','Level: 46500').replace('Level: 46500\nSide: BELOW','Level: NONE\nSide: NONE');
  assert.ok(validateFlagship(lowDraft,atLow).ok, validateFlagship(lowDraft,atLow).errors.join('; '));

  const breakout=state(); breakout.prices[0].current_price=52000;
  const breakDraft=draft.replaceAll('$47,610','$52,000').replace('Level: 49000\nSide: ABOVE','Level: NONE\nSide: NONE').replace('Level: 46500','Level: 51000');
  assert.ok(validateFlagship(breakDraft,breakout).ok, validateFlagship(breakDraft,breakout).errors.join('; '));
});

test('v6.1.35 audit macro digest: Tehran time and K/M/T grounding', async () => {
  const { stateDigest, validateGrounded, extractNumbers } = await import('../src/ai.js');
  const s=state(); const ts=Date.parse('2026-12-14T13:30:00Z');
  s.macro={today:[{title:'Claims',country:'USD',impact:'high',ts,forecast:'215K',previous:'1.2M',actual:''}],
    nextHighImpact:{title:'CPI',country:'CAD',impact:'high',ts,forecast:'2.6%',previous:'3.1%',actual:''},ahead:[]};
  const d=stateDigest(s);
  assert.ok(d.includes('2026-12-14 17:00 Asia/Tehran') && !d.includes('13:30:00.000Z'), d);
  assert.ok(validateGrounded('Claims forecast 215K versus 1.2M previous',s).ok);
  assert.equal(validateGrounded('Invented $9.9T market',s).ok,false);
  assert.deepEqual(extractNumbers('$2 trillion and $500 million'),[2e12,500e6]);
});

test('v6.1.35 audit retry budget: 4xx, optional charts and derivatives negative cache', async () => {
  const { api, getMarketChart, getBinanceFutures, __resetCgDerivCache } = await import('../src/data.js');
  const old=globalThis.fetch; let n=0;
  try {
    globalThis.fetch=async()=>{n++; return res('limited',429);};
    await assert.rejects(()=>api('https://x'),/429/); assert.equal(n,1);
    n=0; globalThis.fetch=async()=>{n++; return res('down',503);};
    assert.equal(await getMarketChart('bitcoin',7,{COINGECKO_API_KEY:'k'}),null); assert.equal(n,1);
    n=0; __resetCgDerivCache(); globalThis.fetch=async()=>{n++; return res('limited',429);};
    await getBinanceFutures('BTCUSDT',{}); await getBinanceFutures('ETHUSDT',{});
    assert.equal(n,1,'dead derivatives list is negative-cached');
  } finally { globalThis.fetch=old; __resetCgDerivCache(); }
});

test('v6.1.35 audit cron: dead prices do not kill macro or trending', async () => {
  const worker=(await import('../src/index.js')).default;
  const old=globalThis.fetch, oldNow=Date.now; const tg=[];
  let tick=Date.parse('2026-12-13T04:30:00Z'); Date.now=()=>tick;
  globalThis.fetch=async(url,o={})=>{ const u=String(url);
    if(u.includes('api.telegram.org')) { tg.push({method:u.split('/').pop(),body:JSON.parse(o.body||'{}')}); return res({ok:true,result:{message_id:tg.length}}); }
    if(u.includes('showmytrades.com')) return res({events:[{id:'cpi',ts:Date.parse('2026-12-13T12:00:00Z')/1000,currency:'USD',impact:'high',title:'CPI',forecast:'3.1%',previous:'3.0%',actual:''}]});
    if(u.includes('/search/trending')) return res({coins:[{item:{symbol:'BTC',name:'Bitcoin',market_cap_rank:1}}]});
    return res('limited',429); };
  try {
    const run=async()=>{ let done; const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_ID:'9',COINGECKO_API_KEY:'k',ALERTS_KV:kv()};
      await worker.scheduled({cron:'*/30 * * * *',scheduledTime:tick},env,{waitUntil:p=>{done=p;}}); await done; };
    await run();
    assert.ok(tg.some(x=>x.body.chat_id==='9' && x.body.text.includes('price snapshot failed')));
    assert.ok(tg.some(x=>x.method==='sendRichMessage' && x.body.chat_id==='-1' && JSON.stringify(x.body).includes('CPI')));
    tg.length=0; tick=Date.parse('2026-12-13T07:00:00Z'); await run();
    assert.ok(tg.some(x=>x.body.chat_id==='-1' && x.body.text?.includes('TRENDING')), JSON.stringify(tg));
  } finally { globalThis.fetch=old; Date.now=oldNow; }
});

test('v6.1.45 audit custom AI: short raw answer, ungrounded figure scrubbed without repair', async () => {
  const { sendChannelAI } = await import('../src/senders.js');
  const { BINANCE_MAP } = await import('../src/config.js');
  const { __resetCgDerivCache } = await import('../src/data.js'); __resetCgDerivCache();
  const { __resetGeminiGeoBlock } = await import('../src/ai.js'); __resetGeminiGeoBlock();
  const tickers=Object.values(BINANCE_MAP).map((symbol,i)=>({symbol,lastPrice:String(100+i),priceChangePercent:'1',volume:'10',quoteVolume:'9000000'}));
  const old=globalThis.fetch; const tg=[]; let gemini=0;
  const good='Bitcoin remains calm at $100, with participation light and no decisive break in the current market structure today.';
  globalThis.fetch=async(url,o={})=>{ const u=String(url);
    if(u.includes('generativelanguage')) { gemini++; return res({candidates:[{content:{parts:[{text:gemini===1?good+' Invented $999,999.':good}]}}]}); }
    if(u.includes('api.telegram.org')) { tg.push({method:u.split('/').pop(),body:JSON.parse(o.body||'{}')}); return res({ok:true,result:u.includes('getStickerSet')?{stickers:[]}:{message_id:tg.length}}); }
    if(u.includes('api.binance.com')) return res(tickers);
    if(u.includes('alternative.me')) return res({data:[{value:'40',value_classification:'Fear'}]});
    if(u.includes('/derivatives')) return res([]);
    return res({},429); };
  try {
    const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_ID:'9',GEMINI_API_KEY:'g',ALERTS_KV:kv()};
    const sent=await sendChannelAI(env,'Write one short market note.');
    assert.ok(sent?.result?.message_id); assert.equal(gemini,1);
    assert.ok(!JSON.stringify(tg).includes('999,999'));
  } finally { globalThis.fetch=old; __resetCgDerivCache(); }
});

test('v6.1.35 audit dedup: renewal, completion stamp, successor lock preserved', async () => {
  const { dedupSend, DEDUP_SKIPPED } = await import('../src/store.js');
  const store=kv(), env={ALERTS_KV:store};
  const first=dedupSend(env,'long',async()=>{await sleep(80); return {result:{message_id:1}};},{lockMs:30,renewMs:5});
  await sleep(45);
  assert.equal(await dedupSend(env,'long',async()=>{throw new Error('overlap');},{lockMs:30,renewMs:5}),DEDUP_SKIPPED);
  await first;

  const oldNow=Date.now; let now=1000000; Date.now=()=>now;
  try { await dedupSend(env,'stamp',async()=>{now+=400000; return {result:{message_id:2}};});
    assert.equal(await store.get('dedup:send:stamp'),String(now)); }
  finally { Date.now=oldNow; }

  await assert.rejects(()=>dedupSend(env,'error',async()=>{
    await store.put('dedup:lock:error',JSON.stringify({ts:Date.now(),token:'successor'})); throw new Error('boom');}));
  assert.equal(JSON.parse(await store.get('dedup:lock:error')).token,'successor');
});

test('v6.1.35 audit webhook: immediate ack and update-id guard', async () => {
  const worker=(await import('../src/index.js')).default;
  const old=globalThis.fetch; let calls=0, release;
  globalThis.fetch=async()=>{calls++; return new Promise(r=>{release=()=>r(res({ok:true,result:{message_id:1}}));});};
  try {
    const env={TELEGRAM_BOT_TOKEN:'t',ADMIN_ID:'9',ALERTS_KV:kv()};
    const update={update_id:77,message:{chat:{id:9,type:'private'},from:{id:9},text:'/start'}};
    const req=()=>new Request('https://worker/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(update)});
    let done; const response=await worker.fetch(req(),env,{waitUntil:p=>{done=p;}});
    assert.equal(response.status,200); await sleep(0); assert.equal(calls,1,'work continues after ack');
    release(); await done;
    await worker.fetch(req(),env,{waitUntil:p=>{done=p;}});
    assert.equal(calls,1,'same update is not processed twice');
  } finally { globalThis.fetch=old; }
});

test('v6.1.35 audit truthfulness: nulls, source, classic macro, scorecard', async () => {
  const { buildPrice, buildVolume, buildMacroCalendarClassic } = await import('../src/posts.js');
  const { buildRichSnapshot, buildRichMovers } = await import('../src/rich.js');
  const { evaluateScorecard } = await import('../src/senders.js');
  const coins=[
    {id:'bitcoin',current_price:100,price_change_percentage_24h:null,price_change_percentage_7d_in_currency:null,total_volume:null},
    {id:'ethereum',current_price:10,price_change_percentage_24h:2,price_change_percentage_7d_in_currency:1,total_volume:2e9,market_cap:1e10},
    {id:'solana',current_price:5,price_change_percentage_24h:-1,price_change_percentage_7d_in_currency:1,total_volume:1e9,market_cap:1e10}];
  const price=await buildPrice(coins); assert.ok(!price.includes('+0.00%') && price.includes('ETH') && price.includes('SOL'));
  const volume=await buildVolume(coins); assert.ok(!volume.includes('$0') && !volume.includes('BTC'));
  assert.ok(!buildRichSnapshot(coins).includes('flat and indecisive'));
  const movers=buildRichMovers({source:'CoinGecko',gainers:[{symbol:'BTC',current_price:100,price_change_percentage_24h:2}],losers:[{symbol:'ETH',current_price:10,price_change_percentage_24h:-2}]});
  assert.ok(movers.includes('CoinGecko') && !movers.includes('Binance'));
  const ts=Date.parse('2026-12-13T12:00:00Z');
  const macro=buildMacroCalendarClassic({macro:{today:[
    {title:'CPI',country:'USD',impact:'high',ts,forecast:'3.1%',previous:'3.0%'},
    {title:'Minor',country:'USD',impact:'low',ts:ts+3600000,forecast:'',previous:''}],
    nextHighImpact:{title:'Jobs',country:'USD',impact:'high',ts:ts+86400000}}},'Sunday');
  assert.ok(macro.includes('15:30') && macro.includes('Low-impact') && macro.includes('Jobs'));
  const sc=evaluateScorecard([{ts:0,scenarios:[{kind:'BULL',level:100},{kind:'BEAR',level:50}]}], [{ts:3600000,btc:101}]);
  assert.deepEqual([sc.bullFired,sc.bullHit,sc.bullUngraded],[1,0,1]);
});

test('v6.1.35 audit macro refresh does not resurrect a cancelled event', async () => {
  const { getMacroEvents } = await import('../src/state.js');
  const old=globalThis.fetch, oldNow=Date.now, now=Date.parse('2026-12-13T12:00:00Z'); Date.now=()=>now;
  globalThis.fetch=async()=>res({events:[{id:'future',ts:(now+3600000)/1000,currency:'USD',impact:'high',title:'Future',forecast:'',previous:'',actual:''}]});
  try {
    const cached=(id,ts)=>({id,title:id,country:'USD',impact:'high',ts,forecast:'',previous:'',actual:''});
    const store=kv({'macro:cache:v1':JSON.stringify({fetchedAt:now-2*3600000,events:[cached('old',now-8*3600000),cached('cancelled',now-2*3600000)]})});
    const m=await getMacroEvents({ALERTS_KV:store});
    assert.deepEqual(m.today.map(e=>e.id),['old','future']);
  } finally { globalThis.fetch=old; Date.now=oldNow; }
});

test('v6.1.35 audit stale OI, alert isolation and resend label/dedup', async () => {
  const { buildMarketState } = await import('../src/state.js');
  const { BINANCE_MAP } = await import('../src/config.js');
  const { __resetCgDerivCache } = await import('../src/data.js'); __resetCgDerivCache();
  const { checkAlerts } = await import('../src/senders.js');
  const { processWebhook } = await import('../src/bot.js');
  const tickers=Object.values(BINANCE_MAP).map((symbol,i)=>({symbol,lastPrice:String(100+i),priceChangePercent:'1',volume:'10',quoteVolume:'9000000'}));
  const old=globalThis.fetch; const tg=[]; let alertCalls=0;
  globalThis.fetch=async(url,o={})=>{ const u=String(url);
    if(u.includes('api.telegram.org')) { const body=JSON.parse(o.body||'{}'); tg.push({method:u.split('/').pop(),body});
      if(body.text?.includes('PRICE ALERT') && ++alertCalls===1) return res({ok:false,error_code:403,description:'Forbidden'},403);
      return res({ok:true,result:u.includes('getStickerSet')?{stickers:[]}:{message_id:tg.length}}); }
    if(u.includes('api.binance.com')) return res(tickers);
    if(u.includes('alternative.me')) return res({data:[{value:'40',value_classification:'Fear'}]});
    if(u.includes('/derivatives')) return res([{market:'Binance (Futures)',symbol:'BTCUSDT',contract_type:'perpetual',funding_rate:.001,open_interest:2e9}]);
    if(u.includes('api.llama.fi')) return res([]);
    return res('down',429); };
  try {
    const s=await buildMarketState({ALERTS_KV:kv()},{ts:Date.now()-3*86400000,derivatives:{oiUsd:1e9}});
    assert.equal(s.derivatives.oiDeltaPct,null);

    const alertStore=kv({'alert:cfg:bitcoin:above':'1','alert:cfg:ethereum:above':'1'});
    await checkAlerts({TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ALERTS_KV:alertStore},[
      {id:'bitcoin',current_price:100,price_change_percentage_24h:6},{id:'ethereum',current_price:10,price_change_percentage_24h:6}]);
    assert.equal(alertCalls,2,'second alert runs after first send fails');

    tg.length=0;
    const payload={ts:Date.now()-2*3600000,aiResult:{text:'Calm market analysis with enough detail for the channel.',source:'Gemini'},
      today:{date:'2026-12-13',mode:'Normal',btcPrice:100,btcChange:1,ethPrice:10,ethChange:1,solPrice:5,solChange:1,totalMarketCap:2e12,totalVolume:8e10,btcDominance:55,fearGreed:40,futures:{}},
      emotion:null,lang:'en'};
    const store=kv({'last:ai_payload':JSON.stringify(payload)});
    const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1',ADMIN_ID:'9',ALERTS_KV:store};
    const tap=()=>processWebhook({callback_query:{id:'q',from:{id:9},data:'admin:resend',message:{chat:{id:9},message_id:2}}},env);
    await tap(); await tap();
    assert.equal(tg.filter(x=>x.method==='sendRichMessage').length,1);
    assert.ok(tg.findIndex(x=>x.method==='sendSticker') < tg.findIndex(x=>x.method==='sendRichMessage'));
    assert.ok(JSON.stringify(tg).includes('Resent analysis'));
  } finally { globalThis.fetch=old; __resetCgDerivCache(); }
});

test('v6.1.35 audit F&G: intraday revision updates today, gaps never fake yesterday', async () => {
  const { getFearGreed } = await import('../src/data.js');
  const day=(n)=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
  const globalData=(value)=>({data:{fear_and_greed_index:{value,sentiment:'extreme_fear'},updated_at:Math.floor(Date.now()/1000)}});
  const store=kv({'fng:today':JSON.stringify({value:15,date:day(1)})});
  const env={ALERTS_KV:store};
  assert.deepEqual((await getFearGreed(env,globalData(15))).data.map(x=>x.value),['15','15']);
  assert.deepEqual((await getFearGreed(env,globalData(12))).data.map(x=>x.value),['12','15']);
  assert.equal(JSON.parse(await store.get('fng:today')).value,12);
  await store.put('fng:today',JSON.stringify({value:12,date:day(1)}));
  assert.deepEqual((await getFearGreed(env,globalData(10))).data.map(x=>x.value),['10','12']);

  const gap=kv({'fng:today':JSON.stringify({value:20,date:day(2)}),'fng:yday':JSON.stringify({value:21,date:day(3)})});
  assert.equal((await getFearGreed({ALERTS_KV:gap},globalData(12))).data.length,1);
  assert.equal((await getFearGreed({ALERTS_KV:gap},globalData(11))).data.length,1);
  assert.equal(JSON.parse(await gap.get('fng:today')).value,11);
});

test('v6.1.35 audit news last-good, near-duplicate exploit and product run record', async () => {
  const { getNews } = await import('../src/state.js');
  const { dedupSend } = await import('../src/store.js');
  const now=Date.now();
  const store=kv({'news:lastGood':JSON.stringify([
    {title:'CoinDesk Fed rate story still fresh',src:'CoinDesk',ts:now-3600000,impact:'normal'},
    {title:'DeFi protocol hacked for $9.9M',src:'CoinDesk',ts:now-7200000,impact:'high'}])});
  const old=globalThis.fetch;
  const xml=`<rss><item><title>Hylo exploit drains $9.86M from protocol</title><pubDate>${new Date(now-60000).toUTCString()}</pubDate></item></rss>`;
  globalThis.fetch=async(url)=>String(url).includes('cointelegraph')?{ok:true,text:async()=>xml,json:async()=>({})}:{ok:false,status:503,text:async()=>'',json:async()=>({})};
  try {
    const news=await getNews({ALERTS_KV:store});
    assert.ok(news.some(x=>x.title.includes('still fresh')));
    assert.equal(news.filter(x=>/hack|exploit/i.test(x.title)).length,1);
    await dedupSend({ALERTS_KV:store},'brief',async()=>({result:{message_id:123}}));
    const key=[...store._m.keys()].find(k=>k.startsWith('product:run:'));
    assert.deepEqual(JSON.parse(await store.get(key)).message_ids,[123]);
    assert.equal(JSON.parse(await store.get(key)).outcome,'sent');
  } finally { globalThis.fetch=old; }
});

test('v6.1.36 news dedup: live second written amount, negatives kept', async () => {
  const { getNews } = await import('../src/state.js');
  const now=Date.now(), old=globalThis.fetch;
  globalThis.fetch=async()=>({ok:false,status:503,text:async()=>'',json:async()=>({})});
  const run=async(titles)=>getNews({ALERTS_KV:kv({'news:lastGood':JSON.stringify(titles.map((title,i)=>({title,src:'x',ts:now-(i+1)*60000,impact:'high'})))})});
  try {
    assert.equal((await run([
      'Hylo offers 10% bounty to recover funds after $9.86M Solana exploit',
      'DeFi protocol collected $2.68 million in fees as a hack wiped out $9.9 million in its deposits'])).length,1);
    assert.equal((await run(['Bridge exploit drains $1.20B','Lender hack loses $900 million after $1.2 billion breach'])).length,1);
    assert.equal((await run(['Hylo exploit drains $9.86M','Bitcoin ETF sees $9.9 million in inflows'])).length,2);
    assert.equal((await run(['Hylo exploit drains $9.86M','Other protocol hack loses $12.5 million'])).length,2);
  } finally { globalThis.fetch=old; }
});
