// CLI for a private, consented sample. Run in an isolated test process.
// No reservation, entry mapping, gateway, persisted history or callable tools.
import {setTimeout as wait} from 'node:timers/promises';
import {streamTake} from '../lab/realtime-direct-tools/ultra-replay.mjs';
import {UltraVoiceBridge,ultraChatFromEnv,createUltraSpeech} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {roomTracker} from '../lab/realtime-direct-tools/ultra-room.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';

const [file,mode]=process.argv.slice(2);
const room=mode==='room-single';
if(!file || !(room || mode==='raw')) throw Error('Expected <sample.vrec> raw|room-single');

const summary={mode,ms:0,micMs:0,vMs:0,turns:[],finals:[],accepted:[],answers:0,filters:0,errors:0,toolAttempts:0};
for await(const {type,data,ms} of streamTake(file)){
  summary.ms=ms;
  if(type==='mic16')summary.micMs+=data.length/32;
  if(type==='v24')summary.vMs+=data.length/48;
}
if(!summary.micMs)throw Error('No mic samples');
const env=process.env;
const speak=createUltraSpeech({apiKey:env.VOLCENGINE_REALTIME_API_KEY??env.DOUBAO_SPEECH_API_KEY});
const chat=ultraChatFromEnv(env)?.chat;
const tracker=room?await roomTracker(env):undefined;
const participants=new Map(),responses=new Set();
let streams=0,playing=false;
summary.firstAudioMs=[];
if(!speak||!chat||!env.VOLCENGINE_ASR_API_KEY)throw Error('Missing test configuration');
const describe=text=>({chars:text.length,...(process.argv.includes('--show-text')?{text}:{})});
let epoch,finalEnd=-1;
const at=()=>Math.round(performance.now()-epoch);
const bridge=new UltraVoiceBridge({
  tools:[],inputSampleRate:16000,
  wordless:'drop',scriptedPlaying:()=>playing,spokenSoFar:()=>null,
  onFloorAnswer(take){
    bridge.floorVerdict(take?'cut':'dropped');
    if(take){playing=false;bridge.playbackState(false);}
    return true;
  },
  onAudio(data,{responseId}){
    if(responses.has(responseId))return;
    responses.add(responseId);
    summary.firstAudioMs.push(at());
  },
  instructions:'只用一句简短的口语回答。无法查询实时信息，不编造结果。',
  onToolCall(){summary.toolAttempts++;},
  onError(){summary.errors++;},
  onListening(e){
    if(e.kind==='filtered' || e.reason==='voice')summary.filters++;
    if(e.kind==='failed')summary.errors++;
    if(room && e.kind==='participant')participants.set(e.turnId,e.person);
  },
  onTranscript(role,text,final,source,meta){
    if(!final)return;
    if(role==='user' && !meta?.playbackEcho && !meta?.wordless){
      const row={at:at(),...describe(text)};
      if(room)row.turnId=meta?.turnId;
      summary.accepted.push(row);
    }
    if(role==='assistant')summary.answers++;
  },
  onDiagnostic(e){
    if(room && e.stage==='ultra-room'){
      if(e.kind==='bypass')summary.errors++;
      if(e.kind==='final')summary.turns.push({at:at(),local:e.local,matched:e.matched,lag:e.recognitionLagMs});
    }
    if(['ultra-failed','ultra-tts-failed'].includes(e.stage))summary.errors++;
  },
},{
  room:tracker,speak,chat:args=>chat({...args,tools:[]}),
  createAsr:options=>{
    if(++streams!==1)throw Error('Unexpected second ASR stream');
    return new VolcAsrStream({...options,apiKey:env.VOLCENGINE_ASR_API_KEY,onResult(e){
      for(const u of e.body?.result?.utterances??[]){
        if(u.definite&&u.end_time>finalEnd){
          summary.finals.push({at:at(),end:u.end_time,...describe(u.text??'')});
          finalEnd=u.end_time;
        }
      }
      options.onResult(e);
    }});
  },
});
try {
  await bridge.connect();
  epoch=performance.now();
  for await(const {ms,type,data} of streamTake(file)){
    const delay=ms-at();
    if(delay>0)await wait(delay);
    if(type==='mic16')bridge.sendAudio(data);
    if(type==='playing'||type==='quiet'){
      playing=type==='playing';
      bridge.playbackState(playing);
    }
  }
  playing=false;
  bridge.playbackState(false);
  for(let i=0;i<50;i++){bridge.sendAudio(Buffer.alloc(640));await wait(20);}
  await wait(3200);
} finally {bridge.close();}
summary.asrStreams=streams;
if(room){
  for(const row of summary.accepted){
    row.person=participants.get(row.turnId)??null;
    delete row.turnId;
  }
}
if(streams!==1)summary.errors++;
console.log(JSON.stringify(summary));
if(summary.errors||summary.toolAttempts||!summary.finals.length)process.exitCode=1;
