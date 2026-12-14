import { test } from 'node:test';
import assert from 'node:assert/strict';

const kv = (seed = {}) => { const m = new Map(Object.entries(seed)); return { get: async k => m.get(k) ?? null, put: async (k,v) => m.set(k,String(v)), delete: async k => m.delete(k), _m:m }; };
const res = (body, status=200) => ({ ok: status<300, status, json: async()=>body, text: async()=>typeof body==='string'?body:JSON.stringify(body) });
const NOW = Date.parse('2026-12-13T04:30:00Z'); // 08:00 Tehran
const ev = (id, iso, extra={}) => ({ id, ts: Date.parse(iso)/1000, currency:'USD', impact:'high', title:id, forecast:'3.1%', previous:'3.0%', actual:'', status:'scheduled', confidence:'official', ...extra });

test('v6.1.35 ShowMyTrades adapter: Tehran day, high actual wired, evidence, fresh KV cache', async () => {
  const { getMacroEvents } = await import('../src/state.js');
  const oldFetch=globalThis.fetch, oldNow=Date.now; Date.now=()=>NOW;
  let calls=0;
  globalThis.fetch=async(url)=>{ calls++; assert.match(String(url), /showmytrades\.com\/api\/public\/calendar\/v1\?impact=all&days=14/);
    return res({ generated_at:'2026-12-13T04:15:00Z', events:[
      ev('past-cpi','2026-12-13T03:00:00Z',{actual:'3.2%'}),
      ev('today-pmi','2026-12-13T03:30:00Z',{impact:'medium',actual:'51'}),
      ev('tankan','2026-12-13T23:50:00Z',{currency:'JPY',forecast:'26',previous:'24'}),
    ]}); };
  try {
    const store=kv(), env={ALERTS_KV:store};
    const m=await getMacroEvents(env);
    assert.deepEqual(m.today.map(e=>e.id),['past-cpi','today-pmi']); // 23:50Z is tomorrow in Tehran
    assert.equal(m.nextHighImpact.country,'JPY'); assert.equal(m.nextHighImpact.ts,Date.parse('2026-12-13T23:50:00Z'));
    assert.equal(m.today[0].actual,'3.2%'); assert.equal(m.today[1].actual,'', 'medium actual stripped'); assert.deepEqual(m.recent.map(e=>e.id),['past-cpi']);
    const evidence=JSON.parse(await store.get('macro:actualEvidence'));
    assert.equal(evidence[0].actual,'3.2%'); assert.equal(evidence[0].observedAt,NOW);
    await getMacroEvents(env); assert.equal(calls,1,'fresh cache avoids a download every tick');
  } finally { globalThis.fetch=oldFetch; Date.now=oldNow; }
});

test('v6.1.35 macro cache: exact HTTP error, labelled last-good, too-old skipped', async () => {
  const { getMacroEvents } = await import('../src/state.js');
  const { buildRichMacroCalendar } = await import('../src/rich.js');
  const oldFetch=globalThis.fetch, oldNow=Date.now; Date.now=()=>NOW;
  globalThis.fetch=async()=>res('rate limited',429);
  const cachedEvent={id:'x',title:'CPI',country:'USD',impact:'high',ts:NOW+3600000,forecast:'3.1%',previous:'3.0%',actual:''};
  try {
    let store=kv({'macro:cache:v1':JSON.stringify({fetchedAt:NOW-2*3600000,events:[cachedEvent]})});
    const m=await getMacroEvents({ALERTS_KV:store});
    assert.equal(m.stale,true);
    assert.match(buildRichMacroCalendar({macro:m},'Sunday'), /ShowMyTrades[\s\S]*last verified calendar/);
    assert.deepEqual(JSON.parse(await store.get('macro:lastError')), {ts:NOW,source:'ShowMyTrades',kind:'http',status:429,message:'rate limited',cacheFetchedAt:NOW-2*3600000});
    store=kv({'macro:cache:v1':JSON.stringify({fetchedAt:NOW-19*3600000,events:[cachedEvent]})});
    assert.equal(await getMacroEvents({ALERTS_KV:store}),null);
    globalThis.fetch=async()=>{ throw new Error('socket closed'); };
    store=kv(); assert.equal(await getMacroEvents({ALERTS_KV:store}),null);
    assert.equal(JSON.parse(await store.get('macro:lastError')).kind,'network');
    globalThis.fetch=async()=>({ok:true,status:200,json:async()=>{throw new Error('bad json')},text:async()=>''});
    assert.equal(await getMacroEvents({ALERTS_KV:store}),null);
    assert.equal(JSON.parse(await store.get('macro:lastError')).kind,'parse');
  } finally { globalThis.fetch=oldFetch; Date.now=oldNow; }
});

test('v6.1.37 baseline: backlog actual never flashes, watch live, 08:00 skip exact error', async () => {
  const { checkMacroEvents, sendChannelMacroCalendar } = await import('../src/senders.js');
  const old=globalThis.fetch, tg=[];
  globalThis.fetch=async(url,o={})=>{ tg.push({url:String(url),body:JSON.parse(o.body||'{}')}); return res({ok:true,result:{message_id:tg.length}}); };
  try {
    const store=kv({'macro:lastError':JSON.stringify({ts:NOW,source:'ShowMyTrades',kind:'http',status:429,message:'rate limited',cacheFetchedAt:null})});
    const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1001',ADMIN_ID:'9',ALERTS_KV:store};
    const s={prices:[{id:'bitcoin',current_price:1,price_change_percentage_24h:1}],macro:{today:[
      {id:'soon',title:'CPI',country:'USD',impact:'high',ts:Date.now()+1800000,forecast:'3.1%',previous:'3.0%',actual:''},
      {id:'done',title:'PPI',country:'USD',impact:'high',ts:Date.now()-1800000,forecast:'2%',previous:'1%',actual:'2.2%'}],ahead:[]}};
    await checkMacroEvents(env,s);
    assert.ok(tg.some(x=>x.url.includes('sendPoll'))); assert.ok(!JSON.stringify(tg).includes('2.2%'), 'backlog PPI not flashed');
    const markers=JSON.parse(await store.get('watch:markers')); assert.ok(markers.flashBaselineAt); assert.deepEqual(markers.flashed,['done']);
    tg.length=0; await sendChannelMacroCalendar(env,{macro:null});
    assert.equal(tg.length,1); assert.equal(tg[0].body.chat_id,'9');
    assert.match(tg[0].body.text,/ShowMyTrades[\s\S]*http HTTP 429: rate limited[\s\S]*watch\/flash skipped/);
    assert.ok(!tg[0].body.text.includes('No medium'));
  } finally { globalThis.fetch=old; }
});

test('v6.1.37 flash: new high actual once, stale/old/medium never, record kept', async () => {
  const { checkMacroEvents } = await import('../src/senders.js');
  const old=globalThis.fetch, tg=[];
  globalThis.fetch=async(url,o={})=>{ if(!String(url).includes('api.telegram.org')) throw new Error('offline');
    tg.push({url:String(url),body:JSON.parse(o.body||'{}')}); return res({ok:true,result:{message_id:tg.length}}); };
  try {
    const now=Date.now();
    const store=kv({'watch:markers':JSON.stringify({watched:[],flashed:[],spikeDay:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Tehran'}),flashBaselineAt:now-3600000})});
    const env={TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHANNEL_ID:'-1001',ADMIN_ID:'9',ALERTS_KV:store};
    const e=(id,ts,extra={})=>({id,title:id,country:'USD',impact:'high',ts,forecast:'2%',previous:'1%',actual:'2.2%',...extra});
    const s={prices:[{id:'bitcoin',current_price:100000,price_change_percentage_24h:1}],regime:{label:'NEUTRAL',score:50,reasons:[]},global:{},fearGreed:{now:50},
      macro:{stale:false,today:[e('new-ppi',now-1800000),e('old-cad',now-4*3600000),e('med',now-1800000,{impact:'medium'})],recent:[],ahead:[]}};
    await checkMacroEvents(env,s); await checkMacroEvents(env,s);
    const channel=tg.filter(x=>x.body.chat_id==='-1001');
    assert.equal(channel.length,1, JSON.stringify(tg)); assert.match(JSON.stringify(channel),/new-ppi/);
    assert.ok([...store._m.keys()].some(k=>k.includes(':event-flash')));
    s.macro={stale:true,today:[e('stale-one',now-600000)],recent:[],ahead:[]}; tg.length=0;
    await checkMacroEvents(env,s); assert.equal(tg.length,0);
  } finally { globalThis.fetch=old; }
});
