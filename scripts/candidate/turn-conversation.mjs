import {scriptedUltra} from './scripted-ultra.mjs';
// Real session, audio delivery, tool and display paths. No network or providers.
// Only relative timings are retained. Dialogue and tool outputs are invented.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mock} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate as flush} from 'node:timers/promises';

const [base, target = resolve(import.meta.dirname, '../..')] = process.argv.slice(2);
if (!base) throw Error('Usage: node scripts/candidate/turn-conversation.mjs BASE_ROOT [CANDIDATE_ROOT]');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const tool = (id, name, args) => ({id, name, arguments: JSON.stringify(args)});
const memory = id => tool(id, 'memory_search', {query: '约会地点' + id});
const search = id => tool(id, 'web_search', {query: '周五天气' + id});
const calls = (...items) => ({type:'tools', calls:items});
const words = text => ({type:'text', text});
const load = (root, name) => import(pathToFileURL(resolve(root,'lab',name+'.mjs')));
const notes = [
  [1060, calls(memory('a'),memory('b'))],
  [1140, calls(tool('c','exec',{command:'fixture-missing'}))],
  [940, calls(tool('d','exec',{command:'fixture-missing-two'}))],
  [1040, calls(memory('e'),memory('f'))],
  [1050, calls(tool('g','read',{path:'fixture-a'}))],
  [1180, calls(tool('h','read',{path:'fixture-b'}))],
  [1660, words('上次定的是北门。')],
];
const picture = [
  [1070, words('好，画一只小猫。'), calls(tool('art','create_visual',{kind:'image',prompt:'蓝色屋顶上的小猫'}))],
  [1000, words('小猫在蓝色屋顶上。')],
];
const change = [
  [1600, calls(search('old'))],
  [550, calls(search('new'))],
  [500, words('成都周五晴。')],
];

async function replay(root, scene, app) {
  const {createUltraChat} = await load(root,'realtime-direct-tools/ultra-voice-provider');
  const {createDirectVoiceService} = await load(root,'realtime-direct-tools/session');
  const {createAssetShelf} = await load(root,'gpt-live-h5/board-assets');
  const {createBoardDirector} = await load(root,'gpt-live-h5/board-director');
  mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const script = {notes, picture, change}[scene];
  const client = new EventEmitter(), out = [], events = [], invoked = [];
  let asr, round = 0, catalog = 0, made = 0, owner;
  const board = createBoardDirector({complete:async function*(){yield '{"op":"none"}\n';}, stream:{instructions:'',refine:x=>x,cue:true}});
  const assets = createAssetShelf({director:board, lookWaitMs:3000, see: async () => {
    await pause(3000);
    return {name:'小猫',see:'蓝色屋顶上的小猫'};
  }});
  board.shelf = assets;
  const gateway = {async request(method, data) {
    if (method === 'tools.catalog') {
      if (++catalog > 1 && scene === 'picture') await pause(410);
      return {groups:[{tools:['read','exec','process','memory_search','web_search'].map(id=>({id}))}]};
    }
    assert.equal(method,'tools.invoke');
    invoked.push({at:Date.now(), name:data.name});
    await pause(scene === 'notes' ? [1860,1950,50,40,1590,1620,40,40][invoked.length-1] : 500);
    if (data.name === 'exec') return {ok:false,error:{message:'fixture not found'}};
    return {ok:true,output:{content:[{type:'text',text:'测试结果'}]}};
  }};
  class Server { handleUpgrade(_, socket, __, done) { done(socket); } close() {} }
  class Socket { constructor() { assert.fail('unexpected connection'); } }
  const service = createDirectVoiceService({
    gateway, wsModule:{WebSocketServer:Server,WebSocket:Socket},
    audit:event=>events.push({...event, at:Date.now()}),
    floorJudge:async()=>assert.fail('Ultra owns this decision'),
    assets, contentAckTimeoutMs:2500,
    mediaCli:{forCall:async()=>({execute: async () => {
      made++;
      await pause(14100);
      return {isError:false, media:{kind:'image',url:'https://cdn.example/fixture-cat.jpg'},
        content:[{type:'text',text:'ok'}],details:{status:'completed'}};
    }})},
    ultra:{asrKey:'fixture',speculateMs:0,now:Date.now,
      createAsr(options) { asr=options; return {connect:async()=>{},close(){},append(){}}; },
      chat:scriptedUltra(createUltraChat, async function* ({messages}) {
        if (scene === 'change' && round===0) { round++; yield words('这是个测试故事。'); return; }
        const [ms,...items] = script[scene==='change' ? round++-1 : round++] ?? [10, words('-')];
        if (items[0]?.calls?.[0]?.id === 'new' && !invoked.length) {
          assert.ok(messages.some(m=>m.role==='user' && m.content.includes('成都')));
        }
        await pause(ms);
        yield* items;
      }),
      async speak(text,{onPcm,signal}) {
        const opening = scene === 'change' && round === 1;
        if (!opening) await pause(170);
        if (!signal.aborted) onPcm(Buffer.alloc(48 * (opening ? 2500 : 200), 1));
      },
    },
  });
  try {
    const r=await service.reserve({model:'ultra',sessionKey:'agent:v:explicit:fixture',surface:'phone',nativeRuntimeVersion:app?1:undefined});
    owner=r.voiceSessionId;
    client.readyState=1;
    client.close=()=>{client.readyState=3;client.emit('close');};
    client.send=data=>{
      const e=JSON.parse(data);
      for (const item of e.type==='native.runtime' ? e.effects : [e]) {
        out.push({...item, at:Date.now()});
        const shownId = item.type==='backend.result' ? item.callId : item.op==='document.present' ? item.document.id : null;
        if (shownId) setTimeout(()=>service.contentShown(owner,shownId),110);
      }
    };
    service.upgrade({},client,Buffer.alloc(0),owner,r.relayTicket);
    const send=e=>client.emit('message', Buffer.from(JSON.stringify(e)),false);
    const step=async ms=>{ for (let i=0;i<ms;i+=10) { mock.timers.tick(Math.min(10,ms-i)); await flush(); } };
    const say=(text,definite,end)=>asr.onResult({body:{result:{utterances:[{text,definite,start_time:end-400,end_time:end}]}}});
    await flush();
    assert.ok(out.some(e=>e.type==='ready'));
    if (scene==='change') {
      send({type:'text',text:'讲一段。'});
      await flush();
      send({type:'playback.state',speaking:true});
    }
    const pcm=Buffer.alloc(960);
    for(let i=0;i<480;i++) pcm.writeInt16LE(Math.round(9000*Math.sin(2*Math.PI*200*i/24000)),2*i);
    const feed=()=>{for(let i=0;i<20;i++)client.emit('message',pcm,true);};
    feed();
    const start=Date.now();
    say({notes:'上次我们说好在哪儿碰面？', picture:'画一只小猫。',change:'查查周五天气。'}[scene],true,400);
    await flush();
    if (scene==='change') {
      await step(579);
      feed();
      say('我想',false,700);
      await step(3712);
      say('我想看成都的。',true,800);
      await flush(); // Open the request before the next simulated 10 ms audio tick.
    }
    await step(scene==='picture'?21000:14000);
    const audio = out.filter(e=>['audio','audio.append'].includes(e.op??e.type) && e.at>start);
    const phases = events.filter(e=>e.type==='tool.media-cli' && ['start','published','result'].includes(e.phase));
    const shown = phases.find(e=>e.phase==='published' && e.shown);
    const timings = events.filter(e=>e.type==='transcript' && e.role==='assistant' && e.final && e.at>start);
    const answer = timings.filter(e=>e.source!=='tool-progress').at(-1);
    if (scene==='notes') assert.equal(invoked.length,8);
    if (scene==='picture') {assert.equal(made,1); assert.ok(shown,'display receipt required');}
    if (scene!=='change') assert.ok(answer && audio.length);
    for (const t of timings) assert.ok(audio.some(a=>a.at>=t.at), 'caption without audio');
    return {modelRounds:round, calls:invoked.length+made, firstCall:invoked[0]?.at-start || undefined,
      speechMs:timings.map(e=>e.at-start), answerMs:answer ? answer.at-start : undefined,
      ...(shown?{shownMs:shown.at-start}:{}), early:scene==='change'?invoked.filter(e=>e.at<start+4291).length:undefined};
  } finally {await service.dispose();mock.timers.reset();}
}

for (const app of [false,true]) for (const scene of ['notes','picture','change']) {
  const before = await replay(base,scene,app);
  const after = await replay(target,scene,app);
  console.log(JSON.stringify({transport:app?'native':'web',scene,before,after}));
  // Current Ultra leaves reminders and spoken acknowledgements to the model.
  // Compare observable behavior as well as the number of model/tool calls.
  assert.deepEqual(after, before);
  if (scene==='change') {
    assert.equal(after.early,0);
    assert.equal(after.calls,1);
    assert.equal(after.speechMs.length,1);
  }
  if (scene==='notes') {
    assert.equal(after.calls,8);
    assert.equal(after.modelRounds,7);
    assert.deepEqual(after.speechMs,[after.answerMs]);
  }
  if (scene==='picture') {
    assert.equal(after.speechMs.length,2);
    assert.ok(after.speechMs[0]<3000 && after.shownMs<after.answerMs);
  }
}
