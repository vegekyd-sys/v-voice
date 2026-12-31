// The call's current picture: the newest camera frame (or chosen photo) the caller sent to a model that
// looks at images itself (capabilities.mjs `directVision`). Kept only in memory, only the latest one per call,
// and dropped when the call ends; never logged, never written to disk. A tool takes it when it is called:
//   - create_visual / a makaron command names it `camera` (with `v`, V's own look) → the frame is lent
//     to the generator under a short-lived private address, on any confirmed call that has its media runner
//     (the owner's, or a confirmed Feishu caller's own media account);
//   - delegate_to_v / openclaw_agent_control pass use_camera_frame=true → the same address goes into the
//     task's context; the backend runs with the call's own Gateway identity and tools.
// Which calls have it follows the model's trait and the caller's identity, never the model's name:
// a new model that declares `directVision` in MODEL_TRAITS gets all of this. (docs/capabilities/live-frame.md)

/** The name a tool uses for the call's current picture (beside `v`, V's own look). */
export const LIVE_FRAME_ID = 'camera';
// Names a model writes for it as often as the id. Exact names only: no reading the caller's words.
const ALIASES = new Set(['camera', '画面', '镜头', '镜头画面', '当前画面', '实时画面', '眼前', '眼前画面']);
/** How long a photo the caller chose counts as what they are showing now. */
export const LIVE_FRAME_MAX_AGE_MS = 3 * 60_000;
// A live camera sends a frame every second or few; this long without one, the camera is off (the caller stopped
// sharing, or opened the board): its last frame is no longer what they see (candidate call of 12/03: a backend
// task was handed the frame from before the camera closed, 35 s old).
export const LIVE_FRAME_STALE_MS = 20_000;
/** How long a lent frame's address stays valid (and never past the call). */
export const LIVE_FRAME_LEND_MS = 10 * 60_000;
const MAX_FRAME_BYTES = 1024 * 1024;

export const isLiveFrameName = name => typeof name === 'string' && ALIASES.has(name.trim().replace(/^@/u, '').toLowerCase());

/** The newest frame of each call, in memory. */
export function createLiveFrames({now = Date.now, maxAgeMs = LIVE_FRAME_MAX_AGE_MS, staleMs = LIVE_FRAME_STALE_MS, maxCalls = 64} = {}) {
  const frames = new Map();
  return {
    /** Keep `bytes` as the call's current picture (a JPEG, as the camera endpoint takes it). `sharp`: the sharp frame of a still picture. */
    put(id, bytes, {still = false, sharp = false} = {}) {
      if (typeof id !== 'string' || !id || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_FRAME_BYTES) return false;
      const no=(frames.get(id)?.no??0)+1;
      frames.delete(id);
      while (frames.size >= maxCalls) frames.delete(frames.keys().next().value);
      frames.set(id, {bytes, type: 'image/jpeg', no,capturedAt:now(),at: now(), still: Boolean(still), sharp: Boolean(sharp)});
      return true;
    },
    /** The camera still shows what the call's sharp frame shows: it stays the current picture. False when there is none to keep. */
    touch(id) {
      const frame = frames.get(id);
      if (!frame?.sharp || now() - frame.at > staleMs) return false;
      frame.at = now();
      return true;
    },
    /** The call's current picture, or null when there is none or it is too old to be "now" (a live frame the camera stopped sending). */
    latest(id) {
      const frame = frames.get(id);
      if (!frame) return null;
      const ageMs = now() - frame.at;
      if (ageMs > maxAgeMs) { frames.delete(id); return null; }
      if (!frame.still && ageMs > staleMs) return null;
      return {...frame, ageMs};
    },
    /**
     * What the camera last showed, though it is off now (`lapsed`), for at most `maxAgeMs`: "put it in a picture" said
     * just after the camera was closed is of what it showed. (12-13: a picture asked for 15 s after the camera closed was
     * refused, and in another call made from an earlier picture instead of the child the camera had just shown.)
     */
    recent(id) {
      const frame = frames.get(id);
      if (!frame) return null;
      const ageMs = now() - frame.at;
      if (ageMs > maxAgeMs) { frames.delete(id); return null; }
      return {...frame, ageMs, lapsed: !frame.still && ageMs > staleMs};
    },
    has: id => frames.has(id),
    clear(id) { frames.delete(id); },
    get size() { return frames.size; },
  };
}

/**
 * What a call may do with its current picture: null when nothing. `traits` is the call's model traits;
 * identity and tools are the call's own, already decided by the service (no page parameter reaches here).
 */
export function liveFrameUse({traits, unidentified = false, publicVoice = false, lend = false, visualTool = false, delegate = false}) {
  if (traits?.directVision !== true || unidentified || publicVoice || !lend) return null;
  const use = {create: Boolean(visualTool), delegate: Boolean(delegate)};
  return use.create || use.delegate ? use : null;
}

// A creation command names the frame as `--image camera` / `--ref '画面'`.
const FRAME_REFERENCE = /(--(?:image|ref)\s+)(?:'([^']*)'|"([^"]*)"|([^\s'"]+))/gu;
const names = (command, test) => [...String(command ?? '').matchAll(FRAME_REFERENCE)].some(match => test(match[2] ?? match[3] ?? match[4]));
const linked = (command, test, url) => String(command).replace(FRAME_REFERENCE, (whole, lead, single, double, bare) => test(single ?? double ?? bare) ? `${lead}'${url}'` : whole);
/** Whether a makaron command names the call's current picture. */
export const namesLiveFrame = command => names(command, isLiveFrameName);
/** The command with each name of the current picture replaced by its lent address. */
export const withLiveFrameLink = (command, url) => linked(command, isLiveFrameName, url);
// V's own look (`v`), where no board shelf turns it into a link (a call without the board, such as a Feishu caller's).
const isSelfName = name => typeof name === 'string' && name.trim().replace(/^@/u, '').toLowerCase() === 'v';
export const namesSelfImage = command => names(command, isSelfName);
export const withSelfImageLink = (command, url) => linked(command, isSelfName, url);

export const LIVE_FRAME_MISSING = '镜头现在没有画面（相机没开或已关上）；本次没有提交、未扣费。请用户打开相机对准要用的东西，再说一次。';

/** The line a backend task is given with the frame (the address only: the bytes stay here). */
export function liveFrameContext({url, ageMs, until, now = Date.now}) {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  const minutes = Math.max(1, Math.round((until - now()) / 60_000));
  return `\n用户镜头的当前画面（通话中截取的最新一帧，${seconds} 秒前；JPEG 链接 ${minutes} 分钟内有效、通话结束即失效，先下载再用，不要转发或公开）：${url}`;
}

/** Told to the model, beside what it is told about seeing the camera, when its call may hand the picture on. */
export function liveFramePolicy(use) {
  if (!use) return '';
  return [
    '镜头画面可以交给工具，服务会在调用时截取最新一帧，你不用描述画面来代替它。',
    use.create ? '用眼前的东西出图、改图、做视频，或把它和你自己的形象做成一张图（“把我看到的和你做成一张图”）时，create_visual 的 images 写 camera（要你的形象再加 v）。来电者想和你合影、同框时，就这样做一张你们在一起的图，不要说你没有实体、只能“云”参与。拿已经做好的图再改、做成视频时，images 写屏幕上那张图的编号，不再写 camera：它已经在屏幕上，相机这时多半关了。' : '',
    use.delegate ? '要后台识别、查找或处理眼前的东西，而你看图答不了时，delegate_to_v 传 use_camera_frame=true；给正在进行的后台任务补上画面时，openclaw_agent_control 的 steer/followup 传 use_camera_frame=true。只看图就能回答的直接回答。' : '',
    '工具说镜头没有画面时，请用户打开相机对准再说一次，不要编造画面。',
  ].filter(Boolean).join('');
}

/** create_visual with `camera` among the pictures it may name. */
export const withLiveFrameImages = tool => ({...tool, parameters: {...tool.parameters, properties: {...tool.parameters.properties,
  images: {...tool.parameters.properties.images, description: `${tool.parameters.properties.images.description} 用户镜头里正看到的东西写 ${LIVE_FRAME_ID}；已经做好的图（哪怕是用镜头画面做的）再改或做成视频，写那张图的编号，不写 ${LIVE_FRAME_ID}。`}}}});

// The camera's frames are of three kinds (lab/gpt-live-h5/frame-mark.mjs): live (small, the stream), detail (one
// sharp frame of a picture that has stopped moving, for reading what is in it) and same (still the picture of
// that sharp frame). Tools always take the sharp frame; the model only when its traits say it reads it better.
// One camera input policy for every transport. A JPEG adapter can accept a detail frame
// into the call's cache, whereas RTP must acknowledge actual transmission.
export function deliverCameraFrame({id,bridge,state,traits,frames,keepFrame,lastMicAt,micLateMs,audit,now=Date.now()},jpeg,options){
  const rtp=traits.videoInput==='h264';
  // The camera is on, whatever this upload is (a voice that has the call only while it is: camera-handover.mjs).
  bridge?.cameraSeen?.();
  const still=options?.still===true,kind=still?'live':['detail','same'].includes(options?.kind)?options.kind:'live';
  if(kind==='same'){
    // Nothing new to see: the sharp frame stays the call's current picture, and the model is shown again what it last saw.
    if(!state.sharpFrameAt||now-state.sharpFrameAt>LIVE_FRAME_STALE_MS)return false;
    state.sharpFrameAt=now;if(keepFrame)frames.touch(id);
    if(rtp)return bridge?.repeatImage?.()??false;
    bridge?.repeatImage?.();
    return true;
  }
  state.sharpFrameAt=kind==='detail'?now:null;
  // What the camera shows now, whether or not this frame waits for the caller's audio: a tool takes it from here.
  if(keepFrame)frames.put(id,jpeg,{still,sharp:kind==='detail'});
  // A model that does not read the sharp frame better keeps watching its live frames (it is taken all the same).
  if(kind==='detail'&&traits.sharpFrames!==true)return true;
  // (The frame's own upload holds back the audio queued behind it on the phone's uplink: that much of a gap is the
  // frame's, not a full uplink. 12/04: a 7 KB frame took 0.6 s at 96 kbit/s, and every frame was held back.)
  const late=now-(lastMicAt??0),own=Number.isFinite(options?.uploadMs)&&options.uploadMs>0?Math.min(options.uploadMs,2000):0;
  if(!still&&lastMicAt&&late>=micLateMs+own&&late<10_000){
    if(now-(state.frameYieldAuditAt??0)>=5000){state.frameYieldAuditAt=now;audit({type:'call.provider-status',voiceSessionId:id,stage:'frame-yield'});}
    // The newest held-back frame is shown when the caller starts to speak: what they ask about is in it.
    bridge?.holdFrame?.(jpeg);
    return !rtp&&kind==='detail';
  }
  // RTP waits for transmission; a still may wait for Ultra's seeing
  // voice to connect. Pass its receipt through to the awaiting HTTP route.
  if(rtp)return bridge?.sendImage?.(jpeg,{still})??false;
  if(still)return bridge?.sendImage?.(jpeg,options.attachment===true ? {still,attachment:true} : {still})??false;
  return bridge?.sendImage?.(jpeg,{still})===true||kind==='detail';
}
