// One place for what differs between voice models, so that everything else is written once.
//
// A call does the same things whichever model speaks: it offers the call's tools, runs them through
// session.mjs, puts lessons and pictures on the board, and gives the model what came back. What a model
// changes is only HOW it takes part, and that is a handful of traits. Shared code asks a trait, never a
// model's name: a capability added once then reaches every model with that trait, and a new model is
// one entry here plus its bridge (transport, audio and its own persona stay with the bridge).
// docs/model-capabilities.md lists what is shared, what still forks, and how to add either.
// A product feature is on for every model in use (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1; Grok is retired);
// only a mechanism that makes up for one model's own weakness stays a trait of that model alone.

/**
 * tools:          'function'   — the model is given the tool schemas and calls them itself;
 *                 'delegation' — it hands over one sentence, and gpt-live-router.mjs picks the tool.
 * explains:       'lesson'     — an explanation is the explain_on_board tool: a script read out with the board;
 *                 'speech'     — the model explains in its own words and the board follows what it says.
 * scriptAsResult: (with explains:'lesson') the lesson tool's result is held until the script is written and is the
 *                 script itself, which the model reads out in its own turn. Without it a model that takes no typed
 *                 turns (Doubao) answers the call at once ("好，我讲讲") and the service speaks the script for it
 *                 later as a turn of its own (speech_text_buffer.commit), outside the model's turn state.
 *                 Makes up for a shortfall of the Doubao models (an inserted turn stops generating the moment
 *                 anyone, or V's own echo, is heard): SeedRealtime since 12/06 (accepted on Candidate
 *                 lesson-b-accept-20261206, docs/candidates/doubao-lesson-delivery-20261206.md). SeedDuplex not yet:
 *                 on it the caller waited 5-6.7 s for the first sound of a lesson against 3-3.9 s on production.
 * hostToolSpeech: the service speaks around a tool call for the model: a line a text model writes from the facts
 *                 (host-speech.mjs), said here as PCM in the call's own voice while the dialogue waits on a function
 *                 result (or not at all where the speech API lacks that voice), or the model told to say one short line first.
 * typedTurns:     a text message from the service (a nudge, not the caller) can make the model act
 *                 (Doubao takes none: the caller is asked instead).
 * typedInput:     how a message the caller types reaches the model. 'text' — as a text turn;
 *                 'speech' — a model that answers speech only hears it said, in a voice not V's
 *                 (typed-speech.mjs), as the caller's own turn, with the exact words as text beside it.
 * compactResults: the service compacts a search before handing it over (a delegation bridge words results itself).
 * nativeDuplex:   full-duplex audio with the provider's own end-of-turn, where no speaker routing is in front.
 * providerTurnEvents: the provider reports the caller's turns and cancels its own reply itself (no speaker routing in
 *                 front). Such a model takes part in SeedDuplex's yield and floor judge all the same: the phone holds V's
 *                 speech while the caller speaks, and what is said over a lesson is weighed (session.mjs, floorModel).
 * shortToolCalls: the provider cancels a reply whose function call is not out within about a second, with nothing
 *                 said (SeedRealtime, raw API 12/02: a create_visual prompt of ~100 characters came at 0.96 s, every
 *                 longer one was canceled at 0.93-1.03 s). Creation goes through create_visual with a short prompt;
 *                 a makaron command written into exec does not fit.
 * directVision:   the model takes the camera's frames and photos itself (input images); without it a photo is
 *                 described by a vision model and reaches the model as screen text.
 * sharpFrames:    the model also gets the camera's sharp frame of a still picture (960 px, camera-photo.mjs), not only
 *                 its 640 px live frames: it reads small print better from it (SeedRealtime, made-up cards of 12/03:
 *                 Chinese at 1.1 % of the picture's height 0/3 at 640 px, 3/3 at 960 px). Tools get it either way.
 * providerTurnEvents: the provider reports its own turns (cancel, done) and barges in by itself.
 * redial:         after a lost link the page dials again and hands the model the call so far:
 *                 'link-loss' — only when the link broke, not on a clean close; 'any' — on any close.
 * proactiveSpeech: the model can speak up on its own about what it sees change, with no words from the caller
 *                 (SeedRealtime's enable_proactive_speak). The caller switches it during a call, from the camera
 *                 (the page asks the service, /api/page/proactive); off unless switched on.
 * visualSubjects: 'judged' — who must be in a picture (V itself, the camera's picture) is also decided by a decision
 *                 model from the caller's words (visual-subjects.mjs) and added to create_visual's images when the voice
 *                 model left it out (12/04: group photos on SeedRealtime came out without V, on production and Candidate);
 *                 with a picture already on the screen, which one is the base and whether V's own look goes with it (12/06).
 *                 A product feature (docs/UPDATE-GUIDE.md §10): on for every model in use; a delegation model's router-written
 *                 `makaron edit` is weighed the same way. Grok, retired, stays without it.
 * mediaPromise: 'judged' — whether V's line promised a picture or a video (and was not followed by the tool) is decided
 *                 by a decision model (media-turn-recovery.mjs), not by its words: with 主动说话 on, SeedRealtime's description of
 *                 the camera ("现在画面切到桌面") was taken for a promise and answered with a made-up "还没开始做" (12/05).
 *                 A product feature, on for all four models in use. A model that takes typed turns is nudged with one; one
 *                 that does not (Doubao) has the caller told the truth, that nothing was started, in a line a text model writes from the facts
 *                 (host-speech.mjs; nothing is started for it, and no fixed line), and where
 *                 explaining is the lesson tool (explains: 'lesson'), a promise to explain with no lesson call starts the
 *                 lesson on the caller's question. A picture just made and shown is a fact the judge is given: a line
 *                 about it is no promise. (A request V said it handed on and did not is taskPromise's: task-promise.mjs.)
 * taskPromise:  'judged' — a caller turn that asked for work which the model then did not hand on (it said nothing, or
 *                 only promised) is judged by a decision model (task-promise.mjs); a model with typed turns is told to hand it
 *                 on, and the host hands it on for one without (12/07, SeedRealtime: "后台来查，好吗？" met with 20 s of silence).
 * transport:      'seeduplex' — the model is spoken to through SeedDuplex's adapter (seeduplex-realtime-provider.mjs) with a
 *                 profile of its own (address, model, voices, the camera's video). SeedRealtime is SeedDuplex's dialogue
 *                 with pictures: the same session, events and audio (raw API 12/06, scripts/candidate/seed-protocol-probe.mjs).
 * taskClaims: 'judged' — while a task handed to the backend runs, whether V's reply gives its result or says it is done is
 *                 decided by a decision model (pending-claims.mjs), not by its words: SeedRealtime said "对，是4个" for a calendar
 *                 lookup still at work and the words did not catch it (Candidate, 12/05). The same judge stops a picture or
 *                 video that did not come back made being called made, and a second judge a result just told being repeated
 *                 unasked. A product feature, on for all four models in use.
 * selfInterrupts: the provider stops its own reply on whatever its voice detection hears in the uplink (no echo
 *                 filter of ours in between). The iOS App's echo canceller has not yet heard V when the greeting
 *                 plays, so V's own voice leaks back and cancels it about a second in (12/02, 2 of 3 App calls).
 * turnEnd:        'forced' — the model does not reliably end the caller's turn by itself: a turn it opened (on the caller,
 *                 on V's own voice coming back, on a sound) can stay open with the line quiet, and while it is open the
 *                 model neither answers nor goes on with V's line. The adapter ends it with input_audio_buffer.commit
 *                 after two seconds of quiet (seeduplex-realtime-provider.mjs, TURN_END_QUIET_MS). Makes up for a model's
 *                 own shortcoming: only SeedRealtime (production 12-06..09: 18 % of its caller turns stayed open past
 *                 12 s on SeedDuplex's adapter, against 2.5 % for SeedDuplex itself). SeedDuplex ends them itself.
 * echo:           what V's own voice, heard back by a loud phone speaker, does to the model, and so what the service
 *                 holds back (echo-guard.mjs). Telling echo from the caller is the same for every model (a scrap of the
 *                 line V is playing, playback-echo.mjs); only these differ:
 *                 lines    — a turn the model opened over V (or just after) may hold V's whole line, which it answers as
 *                            the caller's: such a turn's words are compared with V's last lines after V has stopped too
 *                            (needed with turnEnd 'forced', which ends echo-only turns: synthetic calls of 12-09 at -20 dB);
 *                 answer   — 'drop': the model answers an echo with a reply of its own, which is not played (its adapter
 *                            reports reply starts: SeedDuplex's). Left out: the model's reply is left as it is (one that
 *                            stops itself on what it hears, selfInterrupts, has no answer to hold back);
 *                 untagged — the model's answer may carry no reply id on its audio and tool calls (SeedRealtime 12-09:
 *                            its answer to V's goodbye heard back called end_call; V said goodbye five times).
 *                 A model without it still has scraps of V's playing line kept out of the caller's captions and turns.
 * places:         recommend_places (and show_route, the way somewhere on the map) is offered where there is a screen
 *                 (places-call.mjs): restaurants, hotels and the like
 *                 looked up, picked and told on the board as a small map and cards, the writer's script read as written
 *                 (a function-tool model calls the tool; GPT Live's router picks it from what GPT Live hands over).
 *                 On for every model V keeps up to date (Tianyi, 12-06: one change, every model); Grok is not kept up.
 */
export const MODEL_TRAITS=Object.freeze({
  seeduplex:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:true,typedTurns:false,typedInput:'speech',compactResults:true,nativeDuplex:true,visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged',callHandoff:true,taskPromise:'judged',places:true,redial:'link-loss',echo:Object.freeze({answer:'drop'})}),
  // SeedRealtime is SeedDuplex's dialogue with pictures: SeedDuplex's adapter and traits, plus the camera (accepted by
  // Tianyi on Candidate sr-on-duplex-20261206, 12/06). Its own turn handling (providerTurnEvents, selfInterrupts)
  // and seedrealtime-provider.mjs are no longer used. Dialling again after a cut link (redial) came back on 12/08 with the
  // SeedDuplex adapter's own carry (the call's last lines, lastWords()/resume).
  seedrealtime:Object.freeze({tools:'function',explains:'lesson',scriptAsResult:true,hostToolSpeech:true,typedTurns:false,typedInput:'speech',compactResults:true,nativeDuplex:true,transport:'seeduplex',directVision:true,sharpFrames:true,proactiveSpeech:true,visualSubjects:'judged',mediaPromise:'judged',shortToolCalls:true,taskClaims:'judged',callHandoff:true,taskPromise:'judged',places:true,redial:'link-loss',turnEnd:'forced',echo:Object.freeze({lines:true,answer:'drop',untagged:true})}),
  'gemini-4-live':Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:true,nativeDuplex:false,providerTurnEvents:true,directVision:true,selfInterrupts:true,redial:'link-loss',proactiveSpeech:true,visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged',callHandoff:true,taskPromise:'judged',places:true}),
  grok:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false}),
  'gpt-live-11':Object.freeze({tools:'delegation',explains:'speech',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false,redial:'any',visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged',callHandoff:true,taskPromise:'judged',places:true}),
});
const PLAIN=Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false});
/** A model's traits; one this file does not know takes no part in anything model-specific. */
export const modelTraits=model=>MODEL_TRAITS[model]??PLAIN;

/**
 * Trials: a model's traits as they would be, switched on by name (VOICE_TRAIT_TRIALS=name,…) for an A/B against the
 * table above. Production names none, so the table is what it runs.
 * seedrealtime-own-adapter: SeedRealtime as it ran until 12/06, on its own adapter (seedrealtime-provider.mjs) with its
 *   own turn handling. Kept only as the way back (the trial seedrealtime-on-seeduplex became SeedRealtime's traits on
 *   12/06); it goes with that adapter once SeedRealtime on SeedDuplex's adapter has run on production.
 */
export const TRAIT_TRIALS=Object.freeze({
  'seedrealtime-own-adapter':Object.freeze({model:'seedrealtime',traits:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:true,typedTurns:false,typedInput:'speech',compactResults:true,nativeDuplex:false,transport:undefined,providerTurnEvents:true,directVision:true,sharpFrames:true,proactiveSpeech:true,visualSubjects:'judged',mediaPromise:'judged',shortToolCalls:true,selfInterrupts:true,redial:'link-loss'})}),
});
/** The traits table with the named trials applied (an unknown name is refused: a typo would A/B nothing). */
export function traitsWithTrials(names=[]){
  const trials=[...new Set(names.map(name=>String(name).trim()).filter(Boolean))];
  for(const name of trials)if(!TRAIT_TRIALS[name])throw Error('Unknown trait trial: '+name);
  if(!trials.length)return modelTraits;
  const changed=new Map();
  for(const name of trials){const {model,traits}=TRAIT_TRIALS[name];changed.set(model,Object.freeze({...(changed.get(model)??modelTraits(model)),...traits}));}
  return model=>changed.get(model)??modelTraits(model);
}
/**
 * A Candidate's own traits for some models, as JSON ({"seedrealtime":{"scriptAsResult":true}}), to compare ways of
 * taking part without a model's name in code. Only the traits below may be set, to the values listed; anything
 * else is refused, so a typo cannot quietly leave a Candidate on production's behaviour.
 */
const OVERRIDABLE=Object.freeze({explains:['lesson','speech'],scriptAsResult:[true,false]});
export function traitsWith(text,base=modelTraits){
  if(!text)return base;
  const parsed=JSON.parse(text),overrides={};
  for(const [model,traits] of Object.entries(parsed)){
    if(!MODEL_TRAITS[model]||!traits||typeof traits!=='object')throw Error('Unknown model in trait overrides: '+model);
    for(const [key,value] of Object.entries(traits))if(!OVERRIDABLE[key]?.includes(value))throw Error(`Trait ${key} cannot be set to ${JSON.stringify(value)}`);
    overrides[model]=Object.freeze({...base(model),...traits});
  }
  return model=>overrides[model]??base(model);
}
/** The relay models a page or the App may dial, in one list (a new model is added above, nowhere else). */
export const RELAY_MODELS=Object.freeze(Object.keys(MODEL_TRAITS));

/**
 * What each tool lets V do, in one line, for a model that never sees schemas (a delegation model is told
 * what its backend can do, not how to call it). In the order it is told. A tool offered to a call and
 * missing here is simply not mentioned to such a model; `UNBRIEFED` says which tools are left out on purpose.
 */
export const TOOL_BRIEFS=Object.freeze([
  {tools:['web_search'],line:'搜索：上网查新闻、比分、股价、天气、价格、正在办的活动和展览、口碑、公开资料，几秒内回来'},
  {tools:['web_fetch'],line:'网页：打开一个网址读原文'},
  {tools:['current_time'],line:'时间：现在的上海时间、日期、星期'},
  {tools:['memory_search'],line:'记忆：用户身边的人（家人、同事、朋友，按名字、小名或称呼查）、他的公司和项目、计划和安排、偏好、以前聊过和定过的事，一两秒回来'},
  {tools:['feishu_calendar','lark_read'],line:'飞书：飞书日程和飞书资料（只读）'},
  {tools:['exec'],line:'创作：直接生成或修改一张图片、一个短视频'},
  {tools:['show_content'],line:'上屏：把已有的真实内容放到屏幕上',display:true},
  {tools:['explain_on_board'],line:'讲解：准备一段带画面和真实图片的讲解稿或故事，由你念出来'},
  {tools:['iphone_task'],line:'手机：把一件要在用户本人 iPhone 上做的事（打开 App 搜索、放歌、看屏幕回答、写消息）交给手机上的 Poki 去办，结果稍后自动回来；发消息、付款前 Poki 会请用户在手机上确认'},
  {tools:['recommend_places'],line:'地图找店：按类别查一片地方附近真实的饭店、咖啡馆、酒店、公园、展馆，在屏幕上放地图和卡片，并写好推荐稿由你念出来（不知道正在办什么活动）',display:true},
  {tools:['show_route'],line:'路线：查怎么去一个地方（多远、多久、怎么走），在屏幕地图上画出路线和导航按钮',display:true},
  {tools:['delegate_to_v'],line:'办事：多步调研、写文档、发消息、改日程等长任务或写操作，由后台持续完成'},
  {tools:['cancel_task'],line:'取消：取消正在执行的后台任务'},
  {tools:['send_task_updates'],line:'进展发群：把任务进展和结果发到飞书群'},
  {tools:['end_call'],line:'挂断：结束这通电话'},
].map(Object.freeze));
// Offered to calls but not described to a delegation model, each for a reason: follow-ups the router
// makes itself (process, openclaw_agent_control), tools only function-tool callers use (read,
// openclaw_tool), and device tools of calls that are not on GPT Live today.
export const UNBRIEFED=Object.freeze(['openclaw_agent_control','read','process','openclaw_tool','get_current_location','set_speaker_volume','look']);
/** The lines for the tools a call has, in order; a screen-only tool only where there is a screen. */
export function toolBriefs(names,{display=true}={}){
  return TOOL_BRIEFS.filter(brief=>brief.tools.some(name=>names.has(name))&&(display||!brief.display)).map(brief=>brief.line);
}
