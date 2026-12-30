// Offline. Opens local PCM and plans, never a network connection.
// Seal after all gain and mixing, before either arm hears the first clip.
import {readFileSync,writeFileSync,lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sealPlan} from './turn-ledger.mjs';
import {playPlan} from './duplex-turns.mjs';

const assert=(v,s)=>{ if(!v)throw Error(s); };
const valid=id=>typeof id==='string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
const hash=data=>createHash('sha256').update(data).digest('hex');
function read(dir,id,extension,limit) {
  assert(valid(id),'Invalid fixture id');
  const file=join(dir,id+extension);
  const stat=lstatSync(file);
  assert(stat.isFile() && stat.size>0 && stat.size<=limit,'Invalid fixture file');
  return readFileSync(file);
}
function pcm(dir,clip,{gainDb,snr}) {
  // The original harness called its post-mix gain "snr". It is a
  // simple attenuation, not a measurement of signal-to-noise ratio.
  assert(gainDb===undefined || snr===undefined,'Ambiguous gain');
  const db=gainDb ?? snr ?? 0;
  assert(Number.isFinite(db) && db>=-80 && db<=0,'Invalid gain');
  const data=read(dir,clip,'.pcm',90*32000);
  assert(!(data.length%2),'Truncated PCM');
  const gain=10**(db/20);
  if (db) for (let i=0;i<data.length;i+=2) data.writeInt16LE(Math.round(data.readInt16LE(i)*gain),i);
  return data;
}
function validate(plan,steps) {
  assert(steps[0].when==='drained' && !steps[0].expected,'Start with a drained opening prompt');
  let elapsed=0;
  for (const [i,s] of steps.entries()) {
    const {when,expected,after=0,voicedMs=0,mark=false,onset=0}=s;
    const duration=plan.clips[i][1];
    const finish=s.finish??duration;
    assert([after,voicedMs,onset,finish].every(v=>Number.isFinite(v) && v>=0) &&
      finish>onset && finish<=duration && typeof mark==='boolean','Invalid timing');
    if (i) assert(['speaking','answer','elapsed'].includes(when) && ['keep','take','reply','listen'].includes(expected) ||
      when==='clock' && (['wait','follow'].includes(expected) ||
        i>=2 && (expected==='silence' || expected==='keep' && steps[i-1].expected==='keep')),
      'Missing or invalid trigger');
    if (when==='answer') assert(['reply','follow'].includes(steps[i-1]?.expected) && voicedMs>=500,
      'Require a new answer and a measurable reply window');
    if (when==='elapsed') assert(i===1 && after>=600 && after<=90000 && !voicedMs,
      'Elapsed offset must follow the opening and specify only a wall clock');
    if (when==='clock') assert(after>=elapsed,'Overlapping clips must be mixed');
    if (mark || !i) elapsed=0;
    else if (when==='clock') elapsed=after;
    else elapsed+=after;
    elapsed+=duration;
  }
}

export async function prepareCase(dir,audio,id,registered) {
  const spec=JSON.parse(read(dir,id,'.json',1024*1024));
  assert(Array.isArray(spec?.steps) && spec.steps.length<=50,'Invalid steps');
  const cache=new Map();
  const plan=await sealPlan(spec,(clip,step)=>{
    const data=pcm(audio,clip,step);
    cache.set(step,data);
    return data;
  });
  validate(plan,spec.steps);
  if (registered) assert(JSON.stringify(plan)===JSON.stringify(registered),'Plan changed after registration');
  // Keep the verified bytes even if the source file is later replaced.
  // The caller sets up the authorized browser, checks greeting/route,
  // records failures (including partially played clips) and hangs up.
  return {plan,play(page,played=[]) {
    assert(registered,'Register before playback');
    return playPlan(page,spec,(_,step)=>cache.get(step),played);
  }};
}

export async function register(dir,audio,ids,destination) {
  assert(ids.length && ids.every(valid) && new Set(ids).size===ids.length,'Invalid or duplicate case id');
  const cases=Object.create(null);
  for (const id of ids) cases[id]=(await prepareCase(dir,audio,id)).plan;
  const data=JSON.stringify(cases);
  writeFileSync(destination,data,{mode:0o600,flag:'wx'});
  return {count:ids.length,unique:new Set(ids.map(id=>cases[id].key)).size,
    manifest:hash(data),order:hash(JSON.stringify(ids.map(id=>cases[id].key)))};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir,audio,order,out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'Usage: turn-register.mjs PLANS PCM REGISTERED_SUBSET OUTPUT');
  const ids=readFileSync(order,'utf8').trim().split(/\s+/);
  console.log(JSON.stringify(await register(dir,audio,ids,out)));
}
