// Explicitly authorised, PAID, one call on an existing tool-isolated
// loopback instance. There is deliberately no CLI, key loader or RPC here.
// The local operator owns the browser, fixed-entry login and server log.
// No answers, credentials, audio, speaker or session IDs in the receipt.
import {observePlayout} from './duplex-turns.mjs';
import {prepareCase} from './turn-register.mjs';

const stats = ['contextSampleRate','contextTimeMs','inputFrames','inputOpusPackets','droppedInputFrames',
  'lagShedFrames','underflows','burstUnderflows','overlapStarts','overlapStops',
  'overlapWithinSecond','lastOverlapStopMs','audibleReturns'];
const check = value => { if (!value) throw Error('Missing trial evidence'); };
export function trialEvents(events,id) {
  const rows=[];
  for(const e of events){
    if(!id || e.voiceSessionId!==id || !Number.isFinite(e.at))continue;
    const row={at:e.at,type:e.type};
    switch(e.type){
      case 'client.playback-stats': {
        const s=e.stats??{};
        row.stats=Object.fromEntries(stats.filter(k=>Number.isFinite(s[k])).map(k=>[k,s[k]]));
        for(const k of ['trackMuted','pageHidden'])if(typeof s[k]==='boolean')row.stats[k]=s[k];
        if(s.contextState)row.stats.contextState=s.contextState==='running'?'running':'other';
        break;
      }
      case 'call.uplink-lag':
        if(!['behind','caught-up','summary','rebased'].includes(e.phase))continue;
        row.phase=e.phase;
        for(const key of ['marks','p90LagMs','maxLagMs','episodes','rebased','behindMs'])
          if(Number.isSafeInteger(e[key]) && e[key]>=0)row[key]=e[key];
        break;
      case 'client.playback-cursor':row.paused=e.paused===true;break;
      case 'call.provider-status':
        if (e.stage!=='ultra-acoustic' ||
          !['ready','offer','aligned','wait','unavailable'].includes(e.kind))continue;
        Object.assign(row,{stage:e.stage,kind:e.kind,overBed:e.overBed===true});break;
      case 'call.closed':case 'call.entry':case 'tool.call':break;
      default:continue;
    }
    rows.push(row);
  }
  return rows;
}

export async function trial({browser,origin,entry,commit,model,side,name,plans,audio,book,
  authorized,isolated,login,readAudit}) {
  check(authorized===true && isolated===true && typeof origin==='string' &&
    /^https:\/\/(localhost|127\.0\.0\.1):[1-9]\d{1,4}$/.test(origin) && new URL(origin).origin===origin &&
    typeof entry==='string' && /^[\w-]{1,64}$/.test(entry) &&
    typeof commit==='string' && /^[a-f0-9]{40}$/.test(commit) && typeof side==='string' && /^[A-Z][0-9]?$/.test(side) &&
    typeof model==='string' && /^accounts\/fireworks\/routers\/[\w.-]+$/.test(model) &&
    typeof login==='function' && typeof readAudit==='function' && Object.hasOwn(book,name) && book[name]);
  const prepared=await prepareCase(plans,audio,name,book[name]);
  const {deviceHz,cue,tail,maxWait,feedback}=prepared.plan;
  const r={side,name,commit,mode:'lab',started:Date.now(),clips:[],audit:[],sessions:0,
    packetCount:0,errors:0,closed:false,cue,tail,maxWait,...(feedback && {feedback})};
  const path='/voice/?entry='+encodeURIComponent(entry);
  let ctx,page,started=false,id,step='launch',greeting=false,gotSession;
  try {
    ctx=await browser.newContext({permissions:[],serviceWorkers:'block',ignoreHTTPSErrors:true,
      viewport:{width:390,height:844}});
    await ctx.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    await observePlayout(ctx,{deviceHz});
    page=await ctx.newPage();
    const wait=async (fn,ms=24000)=>{
      const end=Date.now()+ms;
      do{
        check(!r.errors && r.attempt!==429);
        if(await fn())return;
        await page.waitForTimeout(50);
      }while(Date.now()<end);
      check(false);
    };
    page.on('pageerror',()=>r.errors++);
    page.on('response',res=>{
      const u=new URL(res.url());
      if(u.origin!==origin || res.request().method()!=='POST')return;
      if(u.pathname==='/voice/api/close')r.closed=res.ok();
      if(u.pathname!=='/voice/api/session')return;
      r.sessions++;
      r.attempt=res.status();
      gotSession=res.json().then(d=>{
        id=d.voiceSessionId;
        if (d.provider==='ultra' && d.model===model && d.agentYield===true && d.pairedVoiceProbe===true)
          r.policy={provider:'ultra',model,agent:true,paired:true};
      }).catch(()=>r.errors++);
    });
    page.on('websocket',ws=>{
      const inspect=sent=>({payload})=>{
        if(typeof payload!=='string')return;
        let e;
        try{e=JSON.parse(payload);}catch{return;}
        if(sent){
          if(e?.type==='input.opus' && typeof e.audio==='string' && e.audio.length)r.packetCount++;
        }else if(e?.type==='error')r.errors++;
        else if(e?.type==='tool.started'){
          r.errors++;
          r.audit.push({type:'tool.call'});
        }else if(e?.type==='transcript' && e.role==='assistant' && e.final)greeting=true;
      };
      ws.on('framesent',inspect(true));
      ws.on('framereceived',inspect(false));
    });
    step='anonymous';
    const status=origin+'/voice/api/status?entry='+encodeURIComponent(entry);
    r.denied=(await ctx.request.get(status,{maxRedirects:0,timeout:10000})).status();
    check(r.denied===401 || r.denied===403);
    step='login';
    await login({page,ctx,url:origin+path});
    await page.waitForFunction(()=>document.querySelector('#start:not([disabled])')&&!location.hash,null,{timeout:16000});
    check(page.url()===origin+path);
    step='identity';
    const idle=async()=>{
      const res=await ctx.request.get(status,{maxRedirects:0,timeout:10000});
      r.status??=res.status();
      if(!res.ok())return false;
      const s=await res.json();
      return s.defaultModel==='ultra' && s.models?.some(m=>m.id==='ultra' && m.available) &&
        s.accessContext?.mode==='connected' && s.accessContext.entryKind==='fixed' &&
        s.activeCall===false && !s.creatingSession && s.preview===false;
    };
    check(await page.evaluate(build=>!!window.turnMeter && !!window.replay && window.isSecureContext &&
      JSON.parse(document.querySelector('#voiceCandidateRelease').textContent).sourceCommit===build,commit));
    check(r.identity=await idle());
    check(!r.errors && !r.sessions);
    step='hello';
    started=true;
    await page.click('#start',{timeout:8000});
    await wait(()=>greeting && page.evaluate(()=>window.replay.ready()));
    step='route';
    await gotSession;
    check(id && r.policy && r.sessions===1 && r.attempt===200);
    await page.waitForTimeout(450);
    check(!r.errors && r.sessions===1);
    step='play';
    Object.assign(r,await prepared.play(page,r.clips));
    check(r.trace.media.micHz===deviceHz && r.trace.media.speakerHz===deviceHz && r.packetCount>0);
    step='hangup';
    await page.click('#stop',{timeout:4000});
    started=false;
    await wait(async()=>r.closed && await page.locator('#start').isVisible() && await idle(),9000);
    r.idle=true;
    await page.waitForTimeout(450);
  } catch {
    r.fail=step;
  } finally {
    if(started){
      r.trace??=await page.evaluate(()=>window.turnMeter.trace()).catch(()=>null);
      await page.click('#stop',{timeout:2000}).catch(()=>{});
      await page.waitForTimeout(800).catch(()=>{});
    }
    await ctx?.close().catch(()=>{r.fail??='context';});
    if(id){
      try{
        r.audit.push(...trialEvents(await readAudit(id),id));
        check(r.audit.some(e=>e.type==='call.closed'));
      }catch{r.fail??='audit';}
    }
    if(r.audit.some(e=>e.type==='tool.call'))r.fail='tool';
    for(const clip of r.clips)delete clip.clip;
    r.done=Date.now();
  }
  return r;
}
