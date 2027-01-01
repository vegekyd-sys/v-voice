// Exercise an installed phone's transcript and live board with synthetic audio.
// A visible change must reach the client, not just the server's scene. Do not
// persist words, requests, pictures or provider replies in the probe result.
export async function phoneBoard({load, voice, now, playing, log, photosOnly = false}) {
  for(const feature of ['board','deepseek-images','summary'])await voice.check(feature);
  const {createTranscriptPresentation} = await load('gpt-live-h5/transcript-presentation');
  const {createBoardClient} = await load('gpt-live-h5/board-client');
  const {namedThings, scenePictures} = await load('gpt-live-h5/board-scene');
  const {createPhotoFinder,createPhotoGallery} = await load('gpt-live-h5/board-photo');
  const {createBoardEye} = await load('gpt-live-h5/board-eye');
  const {boardDirectorFromEnv, boundedBoardRequest} = await load('gpt-live-h5/board-director');
  const {CANVAS_CUE_INSTRUCTIONS, CANVAS_SCRIPT_INSTRUCTIONS, cueTurns, refineCueOp} = await load('gpt-live-h5/board-cue');
  const {ASSET_NOTES, ASSET_MAKE_NOTES, ASSET_SCRIPT_NOTES, pictureName} = await load('gpt-live-h5/board-assets');
  const {createLessonWriter} = await load('gpt-live-h5/board-lesson');
  const env = {VOICE_BOARD: '1', VOICE_BOARD_LESSON: '1'};
  const complete = voice.boardWriter(env);
  const photos = createPhotoFinder({searchImages: voice.searchImages,canSearchImages:()=>voice.supports('deepseek-images')});
  const board = boardDirectorFromEnv(env, {
    complete,
    ...(photosOnly && {eye:writer=>createBoardEye({complete:writer,find:query=>photos.find(query)})}),
    defer: false,
    illustrate: args => lesson.illustrate(args),
    prefetch: query => photos.find(query),
    stream: {
      instructions: CANVAS_CUE_INSTRUCTIONS + ASSET_NOTES + ASSET_MAKE_NOTES,
      refine: refineCueOp, turns: cueTurns, cue: true, canvas: true,
    },
  });
  let hints = 0;
  const lesson = createLessonWriter({
    director: board, complete,
    ...(photosOnly && {photoGallery:createPhotoGallery({complete,find:(query,options)=>photos.find(query,options),director:board})}),
    scriptInstructions: CANVAS_SCRIPT_INSTRUCTIONS + ASSET_SCRIPT_NOTES,
    record: e => { if (e.type === 'board.lesson' && e.writer === 'voice') hints++; },
    early: 2,
  });
  if (!board?.available || !lesson.narrates) throw Error('No live board');
  lesson.audience = 'all';
  lesson.source = 'service';
  lesson.results = true;
  const transcript = createTranscriptPresentation(), ids = {};
  let session, owner, firstAt, duringAudio = false, updates = 0, requests = 0, failures = 0;
  let tools = 0, pictures = 0, closed = false, managedPictures = 0, firstPhotoAt, photoDuringAudio = false;
  const turns=[];
  const types = new Set(), pending = new Map();
  function content(count) {
    if (closed) return;
    updates++;
    if (playing()) duringAudio = true;
    if (firstAt == null) {
      firstAt = now();
      log('board.content', {blocks: count, playing: playing()});
    }
  }
  const client = createBoardClient({
    onScene(scene, canvas) {
      const pages = canvas?.zones ?? [scene], blocks = pages.flatMap(page => page.blocks);
      if (!blocks.length) return;
      for (const b of blocks) types.add(b.t);
      const drawn = blocks.filter(b => b.t !== 'photo');
      if (drawn.length) content(drawn.length);
      for (const page of pages) for (const query of scenePictures(page)) {
        if (pending.has(query)) continue;
        pending.set(query, photos.find(query, {
          completePrefetch:true, subject:pictureName(pages, query), search:async () => [],
        }).then(photo => {
          if (closed || !photo?.bytes?.length || !photo.type?.startsWith('image/')) return;
          pictures++;
          if(photo.from?.some(url=>new URL(url).origin==='https://search-image.deepseeksvc.com')){
            managedPictures++;
            firstPhotoAt??=now();
            if(playing())photoDuringAudio=true;
          }
          content(1);
        }).catch(() => {}));
      }
    },
    observe(e) { if (e.type === 'failed') failures++; },
    async request(payload, {signal, onEvent}) {
      requests++;
      const input = boundedBoardRequest(payload);
      if (!input) throw Error('Invalid board request');
      const unscripted = session.unscripted(owner);
      const result = await board.run({owner, ...input, signal, unscripted, quiet: true, onOp: onEvent});
      if (input.trigger === 'user' && unscripted && !signal.aborted)
        session.boardOpening(owner, result.reason === 'drawn' ? namedThings(board.scene(owner)) : []);
      log('board.request', {trigger: input.trigger, reason: result.reason, ms: result.durationMs});
    },
  });
  return {
    services: {lesson, audit(e) {
      if (e.type === 'tool.call' && e.name === 'explain_on_board') tools++;
      board.observe(e);
    }},
    get visible() { return photosOnly ? managedPictures > 0 : updates > 0; },
    async summarizePhotoCall(){
      if(!turns.some(t=>t.role==='user')||!turns.some(t=>t.role==='assistant'))throw Error('Missing synthetic turns');
      const {callSummarizerFromEnv}=await load('../lib/conversation-calls');
      const write=callSummarizerFromEnv({VOICE_CALL_SUMMARY_MODEL:'deepseek-flash'},{complete:voice.summarize});
      const start=now(),result=await write({turns,pendingTasks:0});
      if(!result.title||!/(菲尔|铁塔|巴黎|Eiffel)/iu.test(JSON.stringify(result)))throw Error('Off-topic summary');
      return {summary:true,syntheticTurns:turns.length,summaryMs:Math.round(now()-start)};
    },
    attach(service, id) { session = service; owner = id; },
    event(e) {
      if (e.type === 'tool.result') client.evidence();
      if (e.type !== 'transcript') return;
      const {role, text, final, responseId} = e;
      if (photosOnly && final && typeof text==='string' && text.trim() && ['user','assistant'].includes(role))
        turns.push({role,text});
      const id = role === 'assistant' && responseId ? 'relay:' + responseId : (ids[role] ??= crypto.randomUUID());
      const snapshot = transcript.consume(final
        ? {type: 'turn.done', turn: {id, role, transcript: text}}
        : {type: 'output_transcript.delta', turn_id: id, delta: text});
      if (final) delete ids[role];
      client.update({snapshot});
    },
    finish(endOfSpeech) {
      closed = true;
      client.dispose();
      if (owner) board.forget(owner);
      return {requests, updates, failures, hints, tools, pictures, requestedPictures: pending.size,
        types: [...types], duringAudio,
        ...(photosOnly && {managedPictures,photoDuringAudio,firstPhotoMs:firstPhotoAt==null?null:Math.round(firstPhotoAt-endOfSpeech)}),
        firstContentMs: firstAt == null ? null : Math.round(firstAt - endOfSpeech)};
    },
  };
}
// A separate, deterministic check. Never count this search as a photo
// spontaneously selected in the synthetic phone conversation.
export async function managedExtras({load,voice,now}) {
  const {createPhotoFinder} = await load('gpt-live-h5/board-photo');
  const {callSummarizerFromEnv} = await load('../lib/conversation-calls');
  let searches=0;
  const photos=createPhotoFinder({
    languages:[], // require a real dedicated lookup and verified bytes, no encyclopedia
    canSearchImages:()=>voice.supports('deepseek-images'),
    async searchImages(query,signal){searches++;return voice.searchImages(query,signal);},
    fetchImpl(url,options){
      if(new URL(url).origin!=='https://search-image.deepseeksvc.com')throw Error('Unexpected picture service');
      return fetch(url,options);
    },
  });
  const query='Eiffel Tower Paris',start=now();
  const photo=await photos.find(query);
  if(!photo?.bytes?.length||!photo.type.startsWith('image/')||!searches)throw Error('Missing dedicated photo');
  const imageMs=Math.round(now()-start);
  const first=searches,repeat=await photos.find(query);
  if(!repeat?.bytes?.length||first!==searches)throw Error('No cached picture');
  const summarize=callSummarizerFromEnv({VOICE_CALL_SUMMARY_MODEL:'deepseek-flash'},{complete:voice.summarize});
  const begin=now();
  const result=await summarize({pendingTasks:0,turns:[
    {role:'user',text:'为什么晴天的天空是蓝色的？'},
    {role:'assistant',text:'阳光经过大气时，波长短的蓝光更容易被空气分子散射，所以我们看见蓝天。'},
  ]});
  if(!result.title||!/(蓝|散射|天空)/u.test(JSON.stringify(result)))throw Error('No relevant summary');
  return {imageMs,searches,bytes:photo.bytes.length,type:photo.type,cacheHit:true,summaryMs:Math.round(now()-begin),summary:true};
}
