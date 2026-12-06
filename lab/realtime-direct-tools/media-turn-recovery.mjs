// Repair a dropped model continuation, never execute or authorize a command.
// One nudge per human turn, and only for an unfulfilled explicit commitment.
//
// `judge` (a model trait, `mediaPromise: 'judged'`): whether V's line promised a picture or a video is decided by a
// decision model, not by the words below. With 主动说话 on, SeedRealtime describes what the camera sees ("好，我顺着镜头
// 慢慢说。现在画面切到桌面……"), which the words took for a promise to make a picture, and the caller heard "刚才那个我其实
// 还没开始做。你说一声“开始做”" for something they never asked for (production, 12/05 02:16). It is a product feature of
// every model in use; only a model without the trait (none of them now) keeps the words.
// `lessons()`: whether an explanation is the lesson tool on this call (explains: 'lesson'). Where the model explains in
// its own words, a judged promise to explain is no slip and is not acted on.
// `creates()`: whether this call can make pictures and videos (and so has the media and lesson recoveries).
// `delegates()`: whether this call can hand work to the backend (delegate_to_v). Judged only: V saying it has handed the
// caller's request to the backend ("已经交给后台") in a turn with no hand-off (synthetic regression, 12/06) is a third
// question for the same judge, asked together with whether the caller's own words in that turn asked for that work. The
// recovery is a real hand-off of the caller's words (see session.mjs), never a task the judge or the service made up.
// `ownRepair()`: the model's bridge repairs an unkept promise itself (GptLiveBridge `repairsOwnPromises`). The promise is still
// judged and its verdict audited, but nothing is sent: the recovery is audited as the bridge's (`owner: 'bridge'`).
//
// `state().recentCreation`: a picture or video that finished, or was put on the screen, in the caller's last couple of
// turns ({kind, what, agoMs, turnsAgo}, or null). A line about it is no unkept promise: the judge is told it, and without a
// judge the words are not acted on while there is one. (Production, once: a picture made and shown, and V's next line about
// it was answered with "刚才那个我其实还没开始做", since the recovery knew only what was still being made.)
// `state().backendTask`: what the backend is really doing now (null: nothing), so a line about that task is no fake hand-off.
//
// `started({callerTurnOpen})`: a creation the model starts while the provider has a caller turn open (its transcript
// not yet in) belongs to that turn, so the transcript arriving a moment later does not wipe it. (12/06 Candidate: the
// call came 0.2 s before the caller's words; the creation was answered as not made, V said so, and the check, finding
// no creation in "this" turn, spoke its fixed nudge for a creation that had been asked and answered.) Only providers
// that report a caller turn's start pass it; the others are unchanged.
export function createMediaTurnRecovery({state,resume,judge=null,creates=()=>true,lessons=()=>true,delegates=()=>false,ownRepair=()=>false,audit=()=>{},now=Date.now,settleMs=1200,carryMs=5000}) {
  let turn=0,invoked=false,attempted=false,promise=null,request='',carried=null;
  const committed=text=>{
    const value=String(text??'').trim();
    return value.length<260&&/^(?:好|没问题|可以|我来|我会|我这就|那我|这就|马上|就让|刚启动|刚开始|正在|在做|还在|在弄|已经在|已经开始)/u.test(value)
      &&/(?:做|生成|制作|画|动起来|调整)/u.test(value)&&/(?:图|视频|短片|画面|动起来|动效|动画|海报)/u.test(value)
      &&!/[?？]|要不要|如果|需要的话|建议|讲讲|解释|介绍|说说|怎么做|已经(?!在|开始)|做好了|生成好了|完成了|做不了|不能|无法/u.test(value);
  };
  const judged=typeof judge==='function';
  return {
    user(text=''){turn++;invoked=carried!==null&&now()-carried<=carryMs;carried=null;attempted=false;promise=null;request=String(text??'');},
    started({callerTurnOpen=false}={}){invoked=true;promise=null;carried=callerTurnOpen?now():null;},
    assistant(text){
      if(invoked||attempted)return;
      // (Nothing this call could recover: no question asked.)
      if(!creates()&&!(judged&&delegates())){promise=null;return;}
      const value=String(text??'').trim();
      // (Judged: any line of V's that ends a turn with no tool call is a question for the judge, asked once it settles.)
      promise=judged?(value?{turn,at:now(),text:value.slice(0,300),verdict:undefined}:null):creates()&&committed(text)?{turn,at:now()}:null;
    },
    tick(){
      if(!promise||attempted||invoked||promise.turn!==turn||now()-promise.at<settleMs)return;
      const s=state();
      if(!s.current||s.ending||s.routed){promise=null;return;}
      // (Something really is being made: saying so is no unkept promise.)
      if(s.making){promise=null;return;}
      // (Without a judge the words cannot tell a line about a picture just posted from a new promise: not acted on.)
      if(!judged&&s.recentCreation){promise=null;return;}
      if(judged){
        if(promise.verdict===undefined){
          // (No verdict, from an error, nothing or the judge's time cap, is no promise: `pending` always ends.)
          const asked=promise,askedAt=now();asked.verdict=null;asked.pending=true;
          const facts={recentCreation:s.recentCreation??null,backendTask:s.backendTask??null};
          Promise.resolve().then(()=>judge({request,said:asked.text,...facts})).catch(()=>null).then(verdict=>{
            asked.pending=false;asked.kind=verdict?.promised===true&&creates()?'media':verdict?.explains===true&&creates()&&lessons()?'lesson':verdict?.handedOff===true&&delegates()&&request.trim()?'delegation':null;asked.verdict=asked.kind!==null;
            audit({type:'media.promise-judged',promised:verdict?.promised===true,explains:verdict?.explains===true,handedOff:verdict?.handedOff===true,probability:verdict?.probability??null,handedOffProbability:verdict?.handedOffProbability??null,recentCreation:Boolean(facts.recentCreation),ms:verdict?.ms??Math.round(now()-askedAt)});
            if(!asked.verdict&&promise===asked)promise=null;
          });
          return;
        }
        if(promise.pending)return;
        if(promise.verdict!==true){promise=null;return;}
      }
      // (A task the backend is running is a tool call still pending; it holds back no recovery of a hand-off.)
      if((promise.kind==='delegation'?s.pendingForeground??s.pending:s.pending)||s.playing||s.responseActive||s.userSpeaking)return;
      attempted=true;
      const kind=promise.kind??'media',said=promise.text??'';promise=null;
      if(ownRepair()){audit({type:'media.unfulfilled-promise-recovery',kind,owner:'bridge'});return;}
      // `resume(nudge, {kind, request, said})` resolves to what was done ({owner, ...}); audited with the recovery.
      const done=outcome=>audit({type:'media.unfulfilled-promise-recovery',kind,...(outcome&&typeof outcome==='object'?outcome:{})});
      const run=(nudge)=>{let outcome;try{outcome=resume(nudge,{kind,request,said});}catch{outcome={owner:'none',failed:true};}
        if(typeof outcome?.then==='function')void outcome.then(done,()=>done({owner:'none',failed:true}));else done(outcome);};
      // (A promised explanation: the lesson is started on the caller's own question; see session.mjs.)
      if(kind==='lesson')return run('系统执行检查（不是新的用户请求，也不增加授权）：你刚才答应了讲解，但本轮没有调用讲解工具。请现在调用 explain_on_board 讲来电者刚才问的内容，不要只口头答应。');
      // (A hand-off V said it made and did not: the caller's own words are handed off now.)
      if(kind==='delegation')return run(`系统执行检查（不是新的用户请求，也不增加授权）：你刚才说已经把来电者的事交给后台了，但本轮没有调用 delegate_to_v，后台没有在做这件事。请现在调用 delegate_to_v，question 用来电者刚才的原话：「${request.slice(0,400)}」。不要再只口头说交了；后台忙或没交上时，如实告诉来电者。`);
      run('系统执行检查（不是新的用户请求，也不增加授权）：你刚才答应了图片或视频创作，但本轮没有发起创作工具。请依据真实用户原要求和已有授权继续未完成步骤；若只是咨询或仍缺必要条件就澄清。不要再只口头答应、不要重复接话；已有或状态未知的任务只能继续原任务，不能重复付费生成。');
    },
  };
}

const PROMISE_QUESTION=Object.freeze({
  predicate:'V 这句话是不是答应了现在就去做（生成、制作、修改）一张图片或一段视频，或者说它正在做？',
  instructions:'V 是通话里的语音助手，能按来电者的要求做图片和视频。答应马上做、说“我来做/这就画/正在生成”，都是是。描述镜头或屏幕上看到的东西，讲解、聊天、提问、给建议、说已经做好了、说做不了，都是否；“画面”“图”这些字出现在描述里不代表答应做图。recentCreation 是刚做好、已经放到来电者屏幕上的作品（null 表示最近没有）：V 这句话说的是这件已经做好的作品（介绍它、请来电者看、说它好了），是否；只有答应再做一件新的，才是是。看来电者刚才的原话和 V 这句话本身。',
});

// The same slip for a lesson: V said it would explain ("好，我讲讲") and called no lesson tool, so no script and no new
// board came, and the caller asked again (production 12/05 10:14, SeedRealtime).
const EXPLAIN_QUESTION=Object.freeze({
  predicate:'V 这句话是不是答应了现在就给来电者讲解（讲一讲、讲讲、解释一下）他刚问的东西，而这句话本身还没开始讲内容？',
  instructions:'V 是通话里的语音助手，讲解时会配一块画板，由讲解工具写稿再念。只说“好，我讲讲/我给你讲讲/我来解释一下”，还没讲到内容，是是。这句话里已经在讲具体内容了、在问来电者想听哪部分、在聊别的、在答应做图或视频，都是否。看来电者刚才的原话和 V 这句话本身。',
});

// V said it had handed the caller's request to the backend ("已经交给后台") with no hand-off made and no task running
// (synthetic regression, 12/06). Whether the caller's own words asked for that work is part of the same question: no
// hand-off is made for words that did not ask for one.
const HANDOFF_QUESTION=Object.freeze({
  predicate:'来电者刚才的原话是不是要 V 去办一件事，而 V 这句话说它已经把这件事交给后台、或者说后台正在办这件事？',
  instructions:'V 是通话里的语音助手，查资料、写东西、发消息、改日程这类事要调用工具交给后台，交了才算交出去；这一轮 V 没有交出任何事。backendTask 是后台此刻真正在做的任务（null 表示后台什么都没在做）。来电者刚才明确要 V 去办一件事，V 却说“已经交给后台了/让后台去弄了/后台在办了”，说的就是来电者刚才要的这件事、不是 backendTask，是是。来电者刚才只是闲聊、问候、附和、追问进度，或者 V 说的正是 backendTask 那件事，或者 V 只是答应稍后去办、问要不要办、自己直接回答了，或者说的是做图、做视频、讲解，都是否。看来电者刚才的原话和 V 这句话本身。',
});

/**
 * `evaluate(state, {name: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator), one
 * question per call. Resolves to {promised, explains, handedOff, probability, explainsProbability, handedOffProbability, ms}:
 * a picture or video promised, an explanation promised and not given, the caller's request said to be handed to the backend
 * when it was not; null for a question with no usable answer in time. `recentCreation` and `backendTask` are facts the
 * questions are read against.
 */
export function createMediaPromiseJudge({evaluate,threshold=0.6,timeoutMs=2500,now=()=>performance.now()}={}) {
  if(typeof evaluate!=='function')throw Error('a decision evaluator is required');
  const ask=async(state,name,question)=>{
    const controller=new AbortController();let timer;
    try {
      const raw=await Promise.race([
        evaluate(state,{[name]:{type:'noul',...question}},controller.signal),
        new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null);},timeoutMs);}),
      ]);
      const answer=raw?.answers?.[name],value=answer?.type==='noul'?answer.noul:null;
      return Number.isFinite(value)&&value>=0&&value<=1?value:null;
    } catch { return null; } finally { clearTimeout(timer); }
  };
  return async function judge({request='',said='',recentCreation=null,backendTask=null}={}) {
    const started=now();
    const state={purpose:'判断语音助手 V 的一句话是不是答应了做图片、视频或讲解而还没做，或者说已经交给后台而没有交。只做判断，不生成回复，不执行任何操作。',request:String(request??'').slice(0,300),said:String(said??'').slice(0,300),
      recentCreation:recentCreation?{kind:String(recentCreation.kind??''),what:String(recentCreation.what??'').slice(0,160),secondsAgo:Math.round((recentCreation.agoMs??0)/1000)}:null,
      backendTask:backendTask?String(backendTask).slice(0,300):null};
    const [probability,explainsProbability,handedOffProbability]=await Promise.all([ask(state,'promised',PROMISE_QUESTION),ask(state,'explains',EXPLAIN_QUESTION),ask(state,'handedOff',HANDOFF_QUESTION)]);
    const decided=value=>value==null?null:value>=threshold;
    return {promised:decided(probability),explains:decided(explainsProbability),handedOff:decided(handedOffProbability),probability,explainsProbability,handedOffProbability,ms:Math.round(now()-started)};
  };
}
