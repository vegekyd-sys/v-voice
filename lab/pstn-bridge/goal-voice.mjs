// A private device entry opts into one rehearsal. Use Ultra's shared Goal
// mechanism, but never construct a personal conversation or give it a Gateway.
import {randomUUID} from 'node:crypto';
import {UltraVoiceBridge,ULTRA_MODEL} from '../realtime-direct-tools/ultra-voice-provider.mjs';
import {goalHandles} from '../realtime-direct-tools/call-goal.mjs';
import {reservationGoal} from './reservation-goal.mjs';

export function reservationVoice({brief, ultra, audit, now}) {
  const goal = reservationGoal(brief);
  const id = randomUUID();
  let bridge, closed = false, userSpeaking = false, lastUserAt = now();
  const finish = () => {
    if (closed) return;
    closed = true;
    bridge?.close();
    audit({type:'goal.closed',voiceSessionId:id,kind:goal.kind,...goal.result()});
    audit({type:'call.closed',voiceSessionId:id,why:'rehearsal-ended'});
  };
  return {
    async reserve({sessionKey}) {
      if (!ultra?.chat || !ultra.speak || !(ultra.createAsr || ultra.asrKey)) throw Error('Reservation needs Ultra');
      // Only the audit sink gets the verified owner. Ultra never receives it.
      audit({type:'call.created',voiceSessionId:id,sessionKey,provider:'ultra',model:ultra.model ?? ULTRA_MODEL});
      audit({type:'call.entry',voiceSessionId:id,entryKind:'device',terminal:'device'});
      return {voiceSessionId:id};
    },
    attach(callId, _ticket, client) {
      if (callId !== id || closed || bridge) return false;
      const send = event => {if (!closed) client.send(JSON.stringify(event));};
      const fail = () => {send({type:'error',message:'订位演练连接失败'}); client.close();};
      bridge = new UltraVoiceBridge({
        instructions:'这是一次模拟订位通话。只处理本次演练，不执行外部操作。', tools:[], inputSampleRate:16000,
        onReady:() => send({type:'ready'}),
        onInputSpeech:active => {userSpeaking = active; lastUserAt = now();},
        onTranscript(role, text, final, _source, meta) {
          if (closed || meta?.playbackEcho || meta?.wordless || meta?.own) return;
          if (final && text?.trim()) audit({type:'transcript',voiceSessionId:id,role,text,final:true,
            turnId:meta?.turnId,responseId:meta?.responseId});
          if (role === 'user' && final) {
            goal.heard(text);
            send({type:'transcript',role,final});
          }
        },
        onAudio:pcm => send({type:'audio',audio:pcm.toString('base64')}),
        onClearAudio:() => send({type:'audio.clear'}),
        onResponseDone({responseId,status}) {
          audit({type:'response.done',voiceSessionId:id,responseId,status});
          send({type:'audio.done'});
        },
        onToolCall({name, args, callId}) {
          if (closed) return;
          const result = goalHandles(goal,name) ? goal.call(name,args) : {ok:false,reason:'not-available'};
          bridge.submitToolResult(callId,result);
        },
        onError:fail,
      }, ultra);
      bridge.setGoal(goal);
      client.once('close',finish);
      client.on('message',(data,binary) => {
        if (closed) return;
        if (binary) return bridge.sendAudio(data);
        const event = JSON.parse(data.toString());
        if (event.type === 'playback.state') bridge.playbackState(event.speaking === true);
        if (event.type === 'barge-in') bridge.handleBargeIn({confirmed:event.confirmed === true});
      });
      void bridge.connect().catch(fail);
      return true;
    },
    activity() {
      return {userSpeaking,lastUserAt,responseActive:bridge?.replyOpen(),playing:bridge?.speaking(),pendingTools:bridge?.toolsOut()};
    },
    async close() {finish();},
  };
}
