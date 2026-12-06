// Same recovery for every receiver. No device names, permissions or transport logic.
// A lookup that failed, or whose result has waited untold, is told from its facts (`tell`: which tool, what for, failed or
// not, the kind of failure): a model words the line, or says nothing (session.mjs; no fixed line, Tianyi). An execution that
// brought its own words (`line`, written by the model when it started it) is said with them (`say`).
const NOT_LOOKUPS = new Set(['delegate_to_v','end_call','cancel_task','openclaw_agent_control','send_task_updates','set_speaker_volume','look','show_content','explain_on_board']);
// While a lookup runs, the service may say something about the wait. Whether, and what, is a model's judgment
// (`progress`, session.mjs: the facts go to a writer, which may say nothing). This only decides when it is asked: at a few
// growing points of the wait, or when the work reports a real new stage, and never while someone is speaking.
export const WAIT_ASK_MS = Object.freeze([8000, 20000, 45000, 90000, 180000, 300000]);
export function createLookupRecovery({state,progress,say,tell=()=>false,audit=()=>{},now=Date.now,
  waitAskMs=WAIT_ASK_MS,waitStageGapMs=6000,waitAskMax=10,toolFailureMs=4000,resultSilenceMs=8000,staleSpeechMs=6000}) {
  const tools=new Map();let startedAt=0,asks=0,nextAsk=0,lastAskAt=0,stages=0,stagesAsked=0,answer=null;
  return {
    started(call){answer=null;if(NOT_LOOKUPS.has(call.name))return;if(!tools.size){startedAt=now();asks=0;nextAsk=0;lastAskAt=0;stages=0;stagesAsked=0;}tools.set(call.callId,call.name);},
    /** The work of a running lookup reported a new stage of its own (a real progress event). */
    staged(callId){if(tools.has(callId))stages++;},
    // A still-running exec or poll is not a result. An execution brings its own
    // words (line); one already told to the user (quiet) needs nothing more.
    finished(call,result,owned,{line,quiet=false,errorKind=null}={}){tools.delete(call.callId);if(!owned||tools.size||NOT_LOOKUPS.has(call.name)||result?.cancelled||quiet||result?.status==='running'||result?.details?.status==='running')return;
      const failed=typeof result?.error==='string';
      answer={at:now(),name:call.name,args:call.args,failed,line,...(failed?{errorKind:errorKind??'other'}:{})};},
    answered(){answer=null;},
    waiting(){return Boolean(answer);},
    tick(){
      const s=state(),at=now();
      if(s.ending){answer=null;return;}
      // Multi-speaker routing owns turn recovery and audience attribution.
      // Never inject a result into a different person's turn.
      if(s.routed){answer=null;return;}
      const gap=!s.playing&&!s.responseActive&&!s.pendingTurn&&(s.userSpeaking?at-s.lastUserAt>staleSpeechMs:at-s.lastUserAt>1200);
      if(s.pending||s.background){
        if(!tools.size||!gap||asks>=waitAskMax)return;
        const waited=at-startedAt,due=nextAsk<waitAskMs.length&&waited>=waitAskMs[nextAsk];
        const staged=stages>stagesAsked&&at-lastAskAt>=waitStageGapMs;
        if(!due&&!staged)return;
        while(nextAsk<waitAskMs.length&&waited>=waitAskMs[nextAsk])nextAsk++;
        const reason=staged?'stage':'elapsed';asks++;lastAskAt=at;stagesAsked=stages;
        const asked=Boolean(progress({waitedMs:waited,reason}));
        audit({type:'lookup.progress',reason,asked,waitedMs:waited});
        return;
      }
      if(!answer)return;
      const timeout=answer.failed?toolFailureMs:resultSilenceMs;
      if(at-answer.at>timeout+20000){answer=null;return;}
      if(at-answer.at<timeout||!gap)return;
      const {line,...facts}=answer;
      const spoken=Boolean(line?say(line):tell({name:facts.name,args:facts.args,failed:facts.failed,...(facts.failed?{errorKind:facts.errorKind}:{})}));
      audit({type:answer.failed?'lookup.failure-notice':'lookup.result-prompt',tool:answer.name,spoken});answer=null;
    },
  };
}
