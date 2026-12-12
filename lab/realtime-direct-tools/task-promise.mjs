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
// Call 99c5ff68 (12/08, same candidate): after a finished task the caller asked "再重新做一下，冬天去". The model said
// "好，我按冬天重新做" and called nothing; the judge, shown that line alone, said no (0.34), and so it did for "做吧" and
// "开始做", which mean nothing without the turn before. Meanwhile the picture check took "已经在做了" for a promised
// picture and told the caller three times "你说一声开始做". So the judge reads the last few turns (`dialogue`) and is told
// what the host knows for certain (nothing was handed on this turn, nothing runs), and the picture check waits for this
// one while it decides (`holds`).
//
// In the routing evaluation (12/08, SeedRealtime) the model once said "查到了，他昨天按计划完成了两项核心任务" with no tool at all;
// such a made-up answer about work is judged as not handed on.
//
// Call b7846d39 (12/08, same candidate): asked how the night shift went these weeks, the model searched its memory
// twice, gave the old numbers, said "我去拉两张实时清单核对一遍", and handed nothing on: a turn that used a tool was never
// judged, so the caller had to say "你去做吧" 23 s later. Tianyi (12/08): V should answer first with what it has, notice
// when that answer is not enough, and hand the rest on itself, knowing what it already said. So a turn whose tools were
// only quick lookups (memory, web, calendar: `LOOKUPS`) is judged too, with a second question: was V's own answer
// enough, or does the caller's request need the backend to find out the real state (`FOLLOW_ON_QUESTION`)? Explaining
// a thing, a guide, the news or the weather that V answered itself is enough; how work, a project or a person is going
// now, answered from an old memory or "记录里没有", is not.
//
// Calls 0ff21072 (SeedRealtime) and d9ea18f2 (GPT Live 1.1), production 12/09: asked "周边吧" about a weekend trip, and
// for the cheapest days to fly to Taipei at Spring Festival, V searched the web and answered at once; the second question
// still found that answer "not enough" (0.94, 0.89) and the host handed it on, so the caller heard "得花上一会儿" after an
// answer they were happy with. Tianyi (12/09): a phone call is fast first; whether to dig deeper is the caller's call.
// V answers with what it has, and when it is unsure it says so and asks whether to hand it on (VOICE_HANDOFF_RULE). So
// after quick lookups the second question no longer weighs whether V's answer was good enough: only whether V said it
// would go on (look it up properly, check, hand it on, send or arrange something) and then did not.
//
// Call 4bb41703 (Candidate ask-first, 12/09 12:02, Tianyi): asked how making V a personal agent is going, V searched its memory
// and answered in full; SeedRealtime gives what it says before a lookup ("好，我去查一下……") and the answer as one line, and
// the judge took that opening for a follow-up promised and not made (0.61) and handed it on as he hung up, never asked. So
// what V says it is going to look up and then answers from in the same line is the lookup it already made, and after
// quick lookups a hand-on needs a clear promise (`followOnThreshold`), not a near coin-flip.
//
// Asking how the backend's task is going (`openclaw_agent_control`, mode `status`) is a lookup too: it starts nothing.
// Call b293cddc (12/08, after a redial): asked what to do about the call that dropped, V checked the status, found no task
// running, said "我重新连一次小顾" and handed nothing on; the host handed it on only two caller turns (31 s) later.
//
// Candidate ask-first calls aca33230 and 7701768f (12/09): asked how long it takes from home, V asked where home is and said
// "告诉我我马上帮你查", and the judge handed that on (0.94); and after V offered to check, the caller's "你核一下" was heard as
// "我我要去朱家角古镇游玩" and V said "核对已经交给后台逐项查实" with nothing handed on, which the judge let pass for the
// misheard words (0). A question only the caller can answer waits for them; V saying work runs when none does is handed on.
//
// One attempt per caller turn. Nothing happens while a task already runs (one task per call), while a tool is
// pending, while the caller is speaking, or when the turn used any tool other than a quick lookup.

/** The tools that only look something up quickly: a turn answered with these alone may still need the backend. */
export const LOOKUPS=new Set(['memory_search','web_search','web_fetch','read','feishu_calendar','lark_read','current_time']);
const lookup=(name,args)=>LOOKUPS.has(name)||name==='openclaw_agent_control'&&args?.mode==='status';

// Call 67f6f929 (candidate, 12-12, SeedRealtime, Tianyi): "好，那就这样啊，拜拜。" was met with "好，那补日程就定成样板。" and no
// end_call; the call ended only when he said goodbye a second time. The same judge, in the same request, is asked whether
// the caller was saying goodbye (`farewell`): if so and V did not end the call, the host ends it (`end`) as it does after a
// long silence. V ending it itself (end_call is a tool call) is never judged.
export function createTaskTurnRecovery({state,judge,start,end=null,audit=()=>{},dialogue=()=>'',known=()=>'',now=Date.now,settleMs=1500,silentMs=4000}) {
  if(typeof judge!=='function')throw Error('a task judge is required');
  let turn=0,request='',userAt=0,busyAt=0,said=null,saidAt=0,invoked=false,attempted=false,verdict,farewell=false,looked=[],playedAt=-Infinity;
  return {
    user(text=''){
      const value=String(text??'').trim();if(!value)return;
      turn++;request=value;userAt=now();busyAt=0;said=null;invoked=false;attempted=false;verdict=undefined;farewell=false;looked=[];
    },
    /** A tool call in this turn: the model acted on it, unless it only looked something up (then V's answer is judged). */
    // (What V said before a lookup, "我查一下", is not its answer: the answer is what it says once the lookup is back.)
    started(name,args){if(lookup(name,args)){if(!looked.includes(name))looked.push(name);busyAt=now();said=null;saidAt=0;verdict=undefined;}else invoked=true;},
    assistant(text=''){
      if(invoked||attempted||!request)return;
      const value=String(text??'').trim();if(!value)return;
      said=said?`${said}${value}`:value;saidAt=now();verdict=undefined;
    },
    tick(){
      if(!request||invoked||attempted)return;
      const t=now(),s=state();
      if(!s.current||s.ending||s.routed||s.background){request='';return;}
      // (Silence counts from when the last lookup came back: a model reads a search result for a few seconds before it speaks.)
      if(s.pending){busyAt=t;return;}
      if(s.userSpeaking)return;
      // V still being heard: its playback must have been quiet a while, not between two packets. GPT Live reads a
      // reply out before its text is passed on, and the page's playback state flickers off for a moment several times
      // a second; a check in one of those moments took V reading the result for silence and handed it on again
      // (candidate 0404993a and 31727a38, 12-09: asked on a redial how the earlier task went).
      if(s.playing)playedAt=t;
      if(t-playedAt<settleMs)return;
      // V answered and stopped, or the caller's words were met with silence.
      if(said?t-saidAt<settleMs:t-Math.max(userAt,busyAt)<silentMs)return;
      if(verdict===undefined){
        const asked={turn};verdict=null;
        Promise.resolve().then(()=>judge({request,said:said??'',dialogue:String(dialogue()??''),looked:[...looked],known:String(known()??'')})).catch(()=>null).then(answer=>{
          if(asked.turn!==turn)return;
          verdict=answer?.handOn===true;farewell=Boolean(end)&&answer?.farewell===true;
          audit({type:'task.promise-judged',handOn:verdict,silent:!said,followOn:looked.length>0,...(looked.length?{looked:[...looked]}:{}),probability:answer?.probability??null,
            ...(answer&&'farewell' in answer?{farewell:answer.farewell===true,farewellProbability:answer.farewellProbability??null}:{}),ms:answer?.ms??null});
        });
        return;
      }
      if(verdict!==true&&!farewell)return;
      attempted=true;
      // (Ending the call does not stop a task: one asked for in the same breath as goodbye is still handed on.)
      if(verdict===true)start({request,said:said??'',silent:!said,...(looked.length?{looked:[...looked]}:{})});
      if(farewell)end({request,said:said??''});
    },
    /** This turn may still be handed on: a check of V's line for a promised picture waits for the verdict. */
    holds(){return Boolean(request)&&!invoked&&!attempted&&verdict!==false;},
  };
}

const HAND_ON_QUESTION=Object.freeze({
  predicate:'来电者刚才这句话是不是要 V 去做一件要花时间、要查或要办的事（查资料、规划、调研、比较、整理、找东西、写或发东西），而 V 到现在还没有开始做？',
  instructions:'V 是通话里的语音助手，要花时间的事由它交给后台去做。request 是来电者刚才的话（语音识别，可能有错字），said 是 V 之后说的话，为空表示 V 一句话都没说。dialogue 是最近几轮对话，最后是这句话和 V 的回答；来电者的话要连着前面看：“做吧”“开始做”“有做吗”“再重新做一下”“按冬天来”接在一件要做的事后面，就是要做那件事。facts 是系统确知的事实：这一轮 V 没有把任何事交出去，后台现在也没有在做的事，所以 V 说“已经在做了”“正在查”“我重新做”都不是真的开始了。来电者要查、要规划、要找、要整理、要重做或改一件具体的事，或说了“交给后台”“后台来查”，而 V 没说话、只答应了、说在做却没有真的开始，都是是。来电者问工作、项目、代码、某个人做得怎么样这类只有查了才知道的事，V 这一轮没调用任何工具，却说查到了、给出了具体情况或数字，那是凭空说的，也是是；known 是这通电话里后台已经交回的结果，V 照 known 里写了的内容回答追问是有根据的，是否；V 说出 known 里没写的情况（比如 known 只说做完了，V 却说已经发出去了；known 没给原因，V 却说了原因或新的数字），仍是凭空说的，是是。来电者只是打招呼、问 V 听不听得见、闲聊、问常识或知识而 V 已经直接答完、说谢谢或再见、要做图片或视频，都是否。V 说了做不了、在问清楚条件，也是否：V 问来电者只有他自己知道的事（家在哪、哪一天、几个人、选哪个），哪怕顺口说了“告诉我我马上帮你查”，也是在等来电者回答，是否。V 说已经交出去了、已经在核、已经在查、交给后台了，而 facts 说这一轮没有交出任何事、也没有在做的事，不管来电者这句话识别成了什么（语音识别会错），都是是。但来电者问工作、项目、生产、代码这类此刻的数量或情况，V 说手上没有、让来电者自己去找或发报表、数据，这些后台能去群消息、表格和记录里查，是是。',
});

const FAREWELL_QUESTION=Object.freeze({
  predicate:'来电者刚才这句话是不是在跟 V 告别、要结束这通电话？',
  instructions:'request 是来电者刚才的话（语音识别，可能有错字），said 是 V 之后说的话，dialogue 是最近几轮对话。来电者明显在收尾、道别、表示这通电话可以挂了，答是；只是结束一个话题接着聊、谈论挂断这个功能、转述别人的告别、或者道别后又提了新问题，答否。V 这一轮没有挂断电话。',
});

const FACTS='这一轮 V 没有调用任何工具，没有把任何事交出去；后台现在没有在做的事。';
// (Eval 12-08 15:21: asked why a check failed right after the backend's result was told, V answered from that result and the
// judge, which had not seen it, took the answer for one made up and handed the question on again.)
const KNOWN_FACT='这通电话里后台已经交回过一份结果（known），V 的上下文里有它全文；V 照它写了的内容回答追问是有根据的，它没写的不算。';

// A turn V answered itself after quick lookups: did V leave undone a follow-up it said it would make?
const FOLLOW_ON_QUESTION=Object.freeze({
  predicate:'V 这一轮凭快速查询回答后，是不是说了要接着去查、去核对、去办，或答应交后台，或来电者这一句已经要 V 多花时间仔细查、深挖、交后台，却没有真的交出去？是，答是。',
  instructions:'V 是通话里的语音助手，手上只有几样快速查询：记忆、联网搜索、日历。后台是同一个 V 在电脑前做事，能翻群消息、表格、文档、代码和任务记录，能发消息、写和改东西，要一两分钟以上。这是实时电话，快是第一位的：V 先凭快速查询答，答得够不够、要不要再交后台深挖，由来电者自己决定，不由你替他决定。request 是来电者刚才的话（语音识别，可能有错字），said 是 V 查完后说的话，looked 是 V 这一轮用过的快速查询，dialogue 是最近几轮，最后是这句话和 V 的回答。V 查之前常说“我去查一下”“我查查”“我先看看”，同一段话里紧接着就讲出了查到的内容，那是这一轮已经查过了，不是答应了没做。答是只有两种：V 在给出回答之后，说了自己还要接着去查实、去核对、去拉一下、多花点时间仔细查、交给后台、再细查，或答应了来电者要深挖，却没有真的交出去；来电者要发、写、改、安排一件事，V 只说了没做；来电者这一句是在要 V 多花点时间仔细查、查彻底、深挖或交后台（包括 V 刚问过要不要，来电者答“要”“好”“查吧”），V 却只又做了快速查询就答了，没有交出去——这时 V 查之前说的“我查一下”也不算交出去。答否：V 已经答了，哪怕答得笼统、没核实、说了记录里没有或拿不准；V 问来电者要不要多花点时间仔细查、查彻底、再深挖（那是在等来电者回答）；V 在问一个只有来电者自己能回答的问题；来电者只是闲聊、问候、道谢。拿不准时答否。',
});

const followOnFacts=looked=>`这一轮 V 只用了快速查询（${looked.join('、')}），然后自己回答了；没有把任何事交给后台，后台现在也没有在做的事。`;

/** `evaluate(state, {handOn: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator). */
export function createTaskPromiseJudge({evaluate,threshold=0.6,followOnThreshold=0.8,farewellThreshold=0.8,timeoutMs=2500,now=()=>performance.now()}={}) {
  if(typeof evaluate!=='function')throw Error('a decision evaluator is required');
  return async function judge({request='',said='',dialogue='',looked=[],known=''}={}) {
    const started=now(),controller=new AbortController(),followOn=looked.length>0;
    let timer;
    try {
      const raw=await Promise.race([
        evaluate({purpose:followOn?'判断 V 快速查完回答后，是不是说了要接着查、核对、去办或交后台，或来电者已经要 V 深挖，却没有交出去。不评判回答够不够。只做判断，不生成回复，不执行任何操作。':'判断来电者要 V 做的一件事是不是还没有交出去。只做判断，不生成回复，不执行任何操作。',
          request:String(request??'').slice(0,400),said:String(said??'').slice(0,followOn?900:300),dialogue:String(dialogue??'').slice(-900),...(followOn?{looked:looked.join('、')}:{}),facts:(followOn?followOnFacts(looked):FACTS)+(known?KNOWN_FACT:''),...(known?{known:String(known).slice(0,1500)}:{})},
          {handOn:{type:'noul',...(followOn?FOLLOW_ON_QUESTION:HAND_ON_QUESTION)},farewell:{type:'noul',...FAREWELL_QUESTION}},controller.signal),
        new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null);},timeoutMs);}),
      ]);
      const noul=answer=>{const value=answer?.type==='noul'?answer.noul:null;return Number.isFinite(value)&&value>=0&&value<=1?value:null;};
      const probability=noul(raw?.answers?.handOn),farewellProbability=noul(raw?.answers?.farewell);
      return {handOn:probability==null?null:probability>=(followOn?followOnThreshold:threshold),probability,
        farewell:farewellProbability!=null&&farewellProbability>=farewellThreshold,farewellProbability,ms:Math.round(now()-started)};
    } catch { return {handOn:null,probability:null,farewell:false,farewellProbability:null,ms:Math.round(now()-started)}; } finally { clearTimeout(timer); }
  };
}

/** What a model that takes typed turns is told: not the caller speaking, and no new authority. */
export const HAND_ON_NUDGE='系统执行检查（不是新的用户请求，也不增加授权）：来电者刚才要你做的事，你还没有交出去。按来电者原话现在调用 delegate_to_v 交后台去做；只是缺必要条件就直接问清楚。不要只口头答应。';
/** The same, after V answered from its own quick lookups and said it would go on, but did not. */
export const FOLLOW_ON_NUDGE='系统执行检查（不是新的用户请求，也不增加授权）：你刚才凭快速查询回答了来电者，又说了要接着去查实、核对或去办，但还没有交出去。现在调用 delegate_to_v：question 写来电者要的，context 写你刚才已经说了什么、哪里不够或没核实。对来电者只说一句你再去仔细查一下，不重复刚才的话。';
/** The task's context when the host hands on the follow-up V said it would make after answering itself. */
export const followOnContext=said=>`电话里的 V 先凭自己手上的快速查询（记忆、联网等）回答了来电者，那一版可能是旧的、笼统的或没核实的，来电者要的是真实情况。请去查实、补全，结果接着那一版说：哪些对得上，哪些要更正，新查到了什么。问题里是来电者最近几句原话，最后一句是刚说的。V 刚才说的是：「${String(said??'').slice(0,800)}」`;
/** The task's context when the host hands it on for the voice model. */
export const HOST_HANDOFF_CONTEXT='电话里的语音模型没有接住来电者的话，由主机按来电者原话交给你：问题里是来电者最近几句原话，最后一句是刚说的，像“开始做”“再重新做一下”这种话指的是前面谈的那件事。要做什么以来电者原话和下面的通话摘录为准。';
