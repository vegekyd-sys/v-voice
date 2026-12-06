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
 *                 that does not is told nothing (no fixed lines, and Doubao cannot be given facts to say), and where
 *                 explaining is the lesson tool (explains: 'lesson'), a promise to explain with no lesson call starts the
 *                 lesson on the caller's question. The same judge asks whether V said it had handed the caller's request to the
 *                 backend when it had not; that is made a real hand-off of the caller's words (the model told to call
 *                 delegate_to_v, or, for one that takes no typed turn, the service calling it). A picture just made and shown
 *                 is a fact the judge is given: a line about it is no promise.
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
 */
export const MODEL_TRAITS=Object.freeze({
  seeduplex:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:true,typedTurns:false,typedInput:'speech',compactResults:true,nativeDuplex:true,visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged'}),
  // SeedRealtime is SeedDuplex's dialogue with pictures: SeedDuplex's adapter and traits, plus the camera (accepted by
  // Tianyi on Candidate sr-on-duplex-20261206, 12/06). Its own turn handling (providerTurnEvents, selfInterrupts, redial)
  // and seedrealtime-provider.mjs are no longer used.
  seedrealtime:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:true,typedTurns:false,typedInput:'speech',compactResults:true,nativeDuplex:true,transport:'seeduplex',directVision:true,sharpFrames:true,proactiveSpeech:true,visualSubjects:'judged',mediaPromise:'judged',shortToolCalls:true,taskClaims:'judged'}),
  'gemini-4-live':Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:true,nativeDuplex:false,providerTurnEvents:true,directVision:true,selfInterrupts:true,redial:'link-loss',proactiveSpeech:true,visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged'}),
  grok:Object.freeze({tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false}),
  'gpt-live-11':Object.freeze({tools:'delegation',explains:'speech',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false,redial:'any',visualSubjects:'judged',mediaPromise:'judged',taskClaims:'judged'}),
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
/** The relay models a page or the App may dial, in one list (a new model is added above, nowhere else). */
export const RELAY_MODELS=Object.freeze(Object.keys(MODEL_TRAITS));

/**
 * What each tool lets V do, in one line, for a model that never sees schemas (a delegation model is told
 * what its backend can do, not how to call it). In the order it is told. A tool offered to a call and
 * missing here is simply not mentioned to such a model; `UNBRIEFED` says which tools are left out on purpose.
 */
export const TOOL_BRIEFS=Object.freeze([
  {tools:['web_search'],line:'搜索：上网查新闻、比分、股价、天气、价格、公开资料，几秒内回来'},
  {tools:['web_fetch'],line:'网页：打开一个网址读原文'},
  {tools:['current_time'],line:'时间：现在的上海时间、日期、星期'},
  {tools:['memory_search'],line:'记忆：用户的个人记忆、家人、偏好、项目历史、以前聊过的事'},
  {tools:['feishu_calendar','lark_read'],line:'飞书：飞书日程和飞书资料（只读）'},
  {tools:['exec'],line:'创作：直接生成或修改一张图片、一个短视频'},
  {tools:['show_content'],line:'上屏：把已有的真实内容放到屏幕上',display:true},
  {tools:['explain_on_board'],line:'讲解：准备一段带画面和真实图片的讲解稿或故事，由你念出来'},
  {tools:['iphone_task'],line:'手机：把一件要在用户本人 iPhone 上做的事（打开 App 搜索、放歌、看屏幕回答、写消息）交给手机上的 Poki 去办，结果稍后自动回来；发消息、付款前 Poki 会请用户在手机上确认'},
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
