// A task the caller asked for that the voice model never handed on (trait `taskPromise: 'judged'`).
//
// Call b154490d (Candidate voice-link2, 12/07, SeedRealtime): the caller asked "每一代什么时候更新的找出来给我，后台来查，
// 好吗？". The model opened a reply and said nothing, called no tool, and the line stayed silent for 20 s until the caller
// asked "有开始做吗？". Earlier in the same call it said "我正在查" with nothing running. Whether a turn asked for work that was
// not handed on is decided by a decision model (the same Decisions route as media-turn-recovery.mjs), never by a word
// list. Then the host acts for the voice model: a model that takes typed turns is told to hand it on now; one that
// does not (SeedRealtime, SeedDuplex: nothing typed makes them act) has the task handed on by the host, with the
// caller's own words as the task.
//
// One attempt per caller turn. Nothing happens while a task already runs (one task per call), while a tool is
// pending, while the caller is speaking, or when the turn's answer used any tool at all.

export function createTaskTurnRecovery({state,judge,start,audit=()=>{},now=Date.now,settleMs=1500,silentMs=4000}) {
  if(typeof judge!=='function')throw Error('a task judge is required');
  let turn=0,request='',userAt=0,said=null,saidAt=0,invoked=false,attempted=false,verdict;
  return {
    user(text=''){
      const value=String(text??'').trim();if(!value)return;
      turn++;request=value;userAt=now();said=null;invoked=false;attempted=false;verdict=undefined;
    },
    /** Any tool call in this turn: the model acted on it. */
    started(){invoked=true;},
    assistant(text=''){
      if(invoked||attempted||!request)return;
      const value=String(text??'').trim();if(!value)return;
      said=said?`${said}${value}`:value;saidAt=now();verdict=undefined;
    },
    tick(){
      if(!request||invoked||attempted)return;
      const t=now(),s=state();
      if(!s.current||s.ending||s.routed||s.background){request='';return;}
      if(s.pending||s.userSpeaking)return;
      // V answered and stopped, or the caller's words were met with silence.
      if(said?t-saidAt<settleMs||s.playing:t-userAt<silentMs||s.playing)return;
      if(verdict===undefined){
        const asked={turn};verdict=null;
        Promise.resolve().then(()=>judge({request,said:said??''})).catch(()=>null).then(answer=>{
          if(asked.turn!==turn)return;
          verdict=answer?.handOn===true;
          audit({type:'task.promise-judged',handOn:verdict,silent:!said,probability:answer?.probability??null,ms:answer?.ms??null});
        });
        return;
      }
      if(verdict!==true)return;
      attempted=true;
      start({request,said:said??'',silent:!said});
    },
  };
}

const HAND_ON_QUESTION=Object.freeze({
  predicate:'来电者刚才这句话是不是要 V 去做一件要花时间、要查或要办的事（查资料、规划、调研、比较、整理、找东西、写或发东西），而 V 到现在还没有开始做？',
  instructions:'V 是通话里的语音助手，要花时间的事由它交给后台去做。request 是来电者刚才的话（语音识别，可能有错字），said 是 V 之后说的话，为空表示 V 一句话都没说。来电者要查、要规划、要找、要整理、要做一件具体的事，或说了“交给后台”“后台来查”，而 V 没说话、只答应了、说“我去查/正在查/马上做”却没有真的开始，都是是。来电者只是打招呼、问 V 听不听得见、闲聊、提问而 V 已经直接答完、说谢谢或再见、要做图片或视频，都是否。V 说了做不了、在问清楚条件，也是否。',
});

/** `evaluate(state, {handOn: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator). */
export function createTaskPromiseJudge({evaluate,threshold=0.6,timeoutMs=2500,now=()=>performance.now()}={}) {
  if(typeof evaluate!=='function')throw Error('a decision evaluator is required');
  return async function judge({request='',said=''}={}) {
    const started=now(),controller=new AbortController();
    let timer;
    try {
      const raw=await Promise.race([
        evaluate({purpose:'判断来电者要 V 做的一件事是不是还没有交出去。只做判断，不生成回复，不执行任何操作。',request:String(request??'').slice(0,400),said:String(said??'').slice(0,300)},{handOn:{type:'noul',...HAND_ON_QUESTION}},controller.signal),
        new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null);},timeoutMs);}),
      ]);
      const answer=raw?.answers?.handOn,value=answer?.type==='noul'?answer.noul:null;
      const probability=Number.isFinite(value)&&value>=0&&value<=1?value:null;
      return {handOn:probability==null?null:probability>=threshold,probability,ms:Math.round(now()-started)};
    } catch { return {handOn:null,probability:null,ms:Math.round(now()-started)}; } finally { clearTimeout(timer); }
  };
}

/** What a model that takes typed turns is told: not the caller speaking, and no new authority. */
export const HAND_ON_NUDGE='系统执行检查（不是新的用户请求，也不增加授权）：来电者刚才要你做的事，你还没有交出去。按来电者原话现在调用 delegate_to_v 交后台去做；只是缺必要条件就直接问清楚。不要只口头答应。';
/** The task's context when the host hands it on for the voice model. */
export const HOST_HANDOFF_CONTEXT='电话里的语音模型没有接住来电者这句话，由主机按来电者原话交给你。要做什么以来电者原话和下面的通话摘录为准。';
