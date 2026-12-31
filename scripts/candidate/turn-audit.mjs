// Offline only. The private runner writes the book BEFORE making calls.
// Do not print case names, responses, utterances, access links or signed URLs.
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {uplinkEvidence,compareUplinks} from './turn-transport.mjs';
import {calibration} from './turn-observation.mjs';
import {pairedPace,triggerAudit,pairedExposure,exposureAudit} from './turn-parity.mjs';
import {evaluateCall,pairedLedger} from './turn-ledger.mjs';

const sha = data=>createHash('sha256').update(data).digest('hex');
const valid = (value,re)=>typeof value==='string' && re.test(value);
const assert=(ok,msg)=>{if(!ok)throw Error(msg);};

function clockSummary(list) {
  const valid=list.filter(x=>x.eligible);
  const total=key=>valid.reduce((n,x)=>n+(x[key]??0),0);
  return {measured:valid.length,nominal:valid.filter(x=>x.nominal).length,
    discontinuous:valid.filter(x=>x.discontinuity).length,
    dropped:total('dropped'),shed:total('shed'),underflows:total('underflows'),
    burstUnderflows:total('burstUnderflows')};
}

// labels are local file identifiers, never provider/session ids. Each arm
// must keep its own pinned build and both must use the same model route.
export function compareBook(book, labels, load, names=Object.keys(book)) {
  assert(labels.length===2 && new Set(labels).size===2 &&
    labels.every(s=>valid(s,/^[A-Z][0-9]?$/)),'Invalid arms');
  assert(names.length && new Set(names).size===names.length &&
    names.every(k=>valid(k,/^[a-z0-9_-]{1,64}$/) && Object.hasOwn(book,k)),'Invalid plan list');
  const commits=[null,null], setups=[0,0], first=[], main=[], groups=new Map();
  const receipts=[[],[]], cues=[],exposures=[],net=[];
  let route;
  function check(r,tag,name,index) {
    assert(r?.side===tag && r.name===name && r.mode==='lab' && Array.isArray(r.clips) &&
      Array.isArray(r.audit) && !r.audit.some(e=>e.type==='tool.call') &&
      !r.turns?.some(e=>e.type==='tool.started'),'Unexpected call or tool activity');
    assert(valid(r.commit,/^[0-9a-f]{40}$/),'Missing build');
    commits[index]??=r.commit;
    assert(commits[index]===r.commit,'Mixed builds');
    if(!r.clips.length)return;
    const p=r.policy;
    assert(r.attempt===200 && r.status===200 && [401,403].includes(r.denied) && r.identity===true &&
      r.sessions===1 && p?.paired===true && p.agent===true && p.provider==='ultra' &&
      valid(p.model,/^accounts\/fireworks\/routers\/[a-zA-Z0-9.-]+$/),'Unverified route or identity');
    route??=p.model;
    assert(route===p.model,'Mixed model routes');
    assert(r.fail || r.closed && r.idle && r.packetCount>0 && r.cue===book[name].cue &&
      r.tail===book[name].tail,'No Opus, observation period or hangup receipt');
  }
  for(const name of names) {
    const plan=book[name];
    const originals=[], triggers=[], exposure=[], conditions=[];
    const pair=labels.map((tag,index)=>{
      const {run,preflight}=load(tag,name);
      if (preflight) {
        check(preflight,tag,name,index);
        assert(preflight.fail==='hello' && preflight.attempt===200 && !preflight.clips.length,
          'A scored run cannot be replaced');
        setups[index]++;
      }
      if (run) check(run,tag,name,index);
      const result=evaluateCall(plan,run);
      conditions.push(uplinkEvidence((preflight??run)?.audit));
      triggers.push(triggerAudit(plan,run));
      exposure.push(exposureAudit(plan,run));
      receipts[index].push({events:run?.audit??[],turns:result.turns});
      originals.push(preflight?evaluateCall(plan,preflight):result);
      return result;
    });
    net.push(conditions);
    first.push(originals);
    cues.push(triggers);
    exposures.push(exposure);
    main.push(pair);
    if(!groups.has(plan.key))groups.set(plan.key,[]);
    groups.get(plan.key).push(pair);
  }
  // Repetitions measure stability. Keep the first registered run of each
  // plan visible and report the all-repeats result separately.
  const repeated=[...groups.values()].filter(g=>g.length>1);
  return {commits,planSet:sha(JSON.stringify(main.map(([x])=>x.key))),
    liveFeedbackPlans:names.filter(k=>book[k].feedback).length,
    calibration:receipts.map(calibration),
    firstAttemptUplinks:compareUplinks(first,net),
    pace:pairedPace(main,cues),
    exposure:pairedExposure(main,exposures),
    preflightFailures:setups,clock:[0,1].map(i=>clockSummary(main.map(p=>p[i].clock))),
    all:pairedLedger(main),firstAttempt:pairedLedger(first),
    unique:pairedLedger([...groups.values()].map(g=>g[0])),
    repeatability:{sets:repeated.length,runs:repeated.flat().length,
      allPassed:[0,1].map(i=>repeated.filter(g=>g.every(p=>p[i].ok)).length)}};
}

function read(path) { return JSON.parse(readFileSync(path,'utf8')); }
function optional(path) {
  try{return read(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function fromDisk(manifest,dir,labels,subset) {
  const raw=readFileSync(manifest);
  const book=JSON.parse(raw);
  const names=subset?readFileSync(subset,'utf8').trim().split(/\s+/):undefined;
  const preflight=join(dir,'preflight');
  let files;
  try{files=readdirSync(preflight);}catch(e){if(e.code!=='ENOENT')throw e;files=[];}
  const result=compareBook(book,labels,(side,key)=>{
    const name=side+'-'+key+'.json';
    const matches=files.filter(f=>f.endsWith('-'+name));
    assert(matches.length<=1,'Ambiguous preflight');
    return {run:optional(join(dir,name)),preflight:matches.length?read(join(preflight,matches[0])):null};
  },names);
  return {manifest:sha(raw),...result};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [book,dir,a,b,subset,...extra]=process.argv.slice(2);
  if (!b || extra.length) throw Error('Usage: turn-audit.mjs BOOK RESULTS A B [REGISTERED_SUBSET]');
  console.log(JSON.stringify(fromDisk(book,dir,[a,b],subset),null,2));
}
