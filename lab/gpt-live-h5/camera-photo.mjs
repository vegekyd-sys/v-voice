// A single still image. Redrawing it also drops camera metadata before upload.
export async function photoJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return await frameJpeg(image, image.naturalWidth, image.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The part of a picture a viewfinder of `aspect` (width / height) shows when it fills the frame (object-fit:
 * cover): its middle. What is taken is what was seen (12/03: a 3:4 viewfinder sent 9:16 photos).
 */
export function coverCrop(width, height, aspect) {
  if (!(aspect > 0) || !width || !height) return {sx: 0, sy: 0, sw: width, sh: height};
  if (width / height > aspect) { const sw = Math.max(1, Math.round(height * aspect)); return {sx: Math.round((width - sw) / 2), sy: 0, sw, sh: height}; }
  const sh = Math.max(1, Math.round(width / aspect));
  return {sx: 0, sy: Math.round((height - sh) / 2), sw: width, sh};
}

/** `aspect`: the viewfinder's shape; the photo is the part of the frame it showed. */
export async function frameJpeg(source, width, height, {aspect = 0} = {}) {
  if (!width || !height) throw Error('没有拍到照片，请重试。');
  const {sx, sy, sw, sh} = coverCrop(width, height, aspect);
  const scale = Math.min(1, 1600 / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  canvas.getContext('2d').drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.85, 0.65, 0.45]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= 1024 * 1024) return blob;
  }
  throw Error('照片太大，请重拍。');
}

// A frame of live camera sharing: what the model needs to see, not a photo. A full-quality VGA frame
// from the App is 90–170 KB and the web path's 1600 px frame larger; at two a second that is more than
// the call's own audio and, on a phone's cross-border uplink, starves it (12/02 17:41: the App's audio
// stalled 12 s with the camera on and the call reconnected). 640 px at JPEG 0.55 is about 30–50 KB.
export const LIVE_FRAME_EDGE = 640;
const LIVE = {edge: LIVE_FRAME_EDGE, qualities: [0.55, 0.4], maxBytes: 80 * 1024};
// A picture that has stopped moving is sent once more, sharper, for reading what is in it (small print, a
// card's numbers): at 640 px, text under about 1.1-1.5 % of the picture's height is misread by SeedRealtime and
// by the Agent's image model; at 1280 px they read 0.8 % (docs/candidates/frame-detail-20261203.md). Once per
// still picture, sized to what the uplink just showed it carries in about a second; none on a slow one.
export const DETAIL_FRAME_EDGE = 1280;
const DETAIL = {edge: DETAIL_FRAME_EDGE, qualities: [0.75, 0.6], maxBytes: 320 * 1024};
// A middling uplink: 960 px at 0.8 reads nearly as well (the Agent a little worse), for about 60 % of the bytes.
const DETAIL_MID = {edge: 960, qualities: [0.8, 0.65], maxBytes: 180 * 1024};
// "Still on, nothing changed": a thumbnail, a couple of KB.
const SAME = {edge: 96, qualities: [0.5], maxBytes: 16 * 1024};
export const FRAME_SIZES = Object.freeze({live: LIVE, detail: DETAIL, detailMid: DETAIL_MID, same: SAME});
// Keep the first request below a third of a second of a 64 kbit/s uplink.
// Waiting for the server to notice late microphone packets is too late: the
// JPEG is already in another HTTP socket's queue at that point.
const MIN_CAMERA_KBPS = 64;
const FIRST_UPLOAD_MS = 300;
const NARROW_FRAME_BYTES = MIN_CAMERA_KBPS * FIRST_UPLOAD_MS / 8;
const SLOW_ROUTE_FRAME_BYTES = 1800;
const COMPACT_LIVE = Object.freeze({edge:256,qualities:[0.55,0.42],maxBytes:NARROW_FRAME_BYTES,shrink:true});
const CAMERA_LOOK_MS = 300;
const STATIC_LIVE_REFRESH_MS = 8000;

/** The camera's current picture, decoded once for whatever is taken from it. `close` when done. */
export async function cameraPicture(source) {
  if (source instanceof Blob) {
    const bitmap = await createImageBitmap(source);
    return {image: bitmap, width: bitmap.width, height: bitmap.height, blob: source, close: () => bitmap.close?.()};
  }
  return {image: source, width: source?.videoWidth ?? source?.naturalWidth, height: source?.videoHeight ?? source?.naturalHeight, close() {}};
}

/** One frame of `kind` from a picture (cameraPicture), cropped to what the viewfinder of `aspect` shows; `size` (FRAME_SIZES) other than the kind's own. */
export async function encodeFrame(picture, kind = 'live', {aspect = 0, size = FRAME_SIZES[kind] ?? LIVE} = {}) {
  const {image, width, height, blob} = picture ?? {};
  if (!width || !height) throw Error('没有拍到画面');
  const {sx, sy, sw, sh} = coverCrop(width, height, aspect);
  // The App's own frame already is the whole picture, small enough and encoded once on the phone: sent as it is
  // (another encode only loses detail).
  if (kind === 'detail' && blob?.type === 'image/jpeg' && sw === width && sh === height && Math.max(width, height) <= size.edge && blob.size <= size.maxBytes) return blob;
  const canvas = document.createElement('canvas');
  for (let edge = size.edge; edge >= 64; edge = size.shrink ? Math.floor(edge*.75) : 0) {
    const scale = Math.min(1, edge / Math.max(sw, sh));
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    canvas.getContext('2d').drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    for (const quality of size.qualities) {
      const out = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (out && out.size <= size.maxBytes) return out;
    }
  }
  throw Error('画面太大');
}

export async function liveFrameJpeg(source, {aspect = 0} = {}) {
  const picture = await cameraPicture(source);
  try { return await encodeFrame(picture, 'live', {aspect}); } finally { picture.close(); }
}

/** What a picture looks like at a glance: 16 x 16 brightness, for telling whether it has moved. */
export const SIGNATURE_SIDE = 16;
export function pictureSignature(picture, {aspect = 0} = {}) {
  const {image, width, height} = picture;
  const {sx, sy, sw, sh} = coverCrop(width, height, aspect);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIGNATURE_SIDE;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  context.drawImage(image, sx, sy, sw, sh, 0, 0, SIGNATURE_SIDE, SIGNATURE_SIDE);
  const {data} = context.getImageData(0, 0, SIGNATURE_SIDE, SIGNATURE_SIDE);
  const out = new Uint8Array(SIGNATURE_SIDE * SIGNATURE_SIDE);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  return out;
}
/** How different two signatures are: the mean brightness change, 0 (same) to 1. */
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length / 255;
}

/** A small local change can matter even when the rest of the frame is static. */
export function hasCameraChange(current, previous) {
  if(!previous||previous.length!==current?.length)return true;
  const deltas=Array.from(current,(value,i)=>value-previous[i]);
  const brightness=[...deltas].sort((a,b)=>a-b)[Math.floor(deltas.length/2)];
  return deltas.filter(diff=>Math.abs(diff-brightness)>=16).length>=3;
}

// When to send the next live frame. At most one a second; an upload that took long means the phone's
// uplink is busy, so wait several times as long and leave it to the call's audio. A frame the service
// did not take (it saw the caller's audio arrive late, or the model was still busy) waits 3 s.
export function nextLiveFrameDelay({tookMs = 0, accepted = true} = {}) {
  if (!accepted) return 3000;
  return Math.min(6000, Math.max(1000, Math.round(tookMs * 4)));
}

export const FRAME_PACE = Object.freeze({
  lookMs: 1000,      // how often the picture is looked at while nothing is sent
  change: 0.05,      // a signature this different is a new picture (a hand holding a card still stays under it)
  steadyMs: 800,     // unchanged this long: the picture is still, worth one sharp frame
  // How fast the last live frame went up (its bytes over the whole request, so the route's round trip counts
  // against it), in kbit/s: from `fullKbps` a 1280 px sharp frame (~250 KB) goes up in about a second, from
  // `midKbps` a 960 px one; below that, none (the call's audio has the uplink).
  fullKbps: 1500,
  midKbps: 600,
  detailGapMs: 4000, // at most one sharp frame this often, however fast the pictures change
  sameMs: 2000,      // while still, a thumbnail this often keeps the sharp frame current
});

/**
 * Which frame the camera sends next (docs/capabilities/live-frame.md, 静止时的清晰帧). `next(signature)` with
 * the current picture's signature says 'live', 'detail', 'same' or 'skip' (nothing to send); `done(...)` after
 * an upload says how long to wait before looking again.
 */
export function createFramePlanner({now = () => performance.now(), pace = FRAME_PACE} = {}) {
  let last = null, steadySince = 0, scene = null, lastSentAt = -Infinity, lastDetailAt = -Infinity, kbps = 0;
  const quick = () => kbps >= pace.midKbps;
  return {
    /** The size of the next sharp frame (FRAME_SIZES), for what the uplink just carried. */
    get detailSize() { return kbps >= pace.fullKbps ? DETAIL : DETAIL_MID; },
    next(signature) {
      const at = now();
      // The sharp frame already sent still shows this picture.
      if (scene && signatureDistance(signature, scene) <= pace.change) { last = signature; return at - lastSentAt >= pace.sameMs ? 'same' : 'skip'; }
      scene = null;
      if (!last || signatureDistance(signature, last) > pace.change) steadySince = at;
      last = signature;
      return quick() && at - steadySince >= pace.steadyMs && at - lastDetailAt >= pace.detailGapMs ? 'detail' : 'live';
    },
    done({kind, tookMs = 0, accepted = true, bytes = 0}) {
      const at = now();
      if (kind === 'skip') return pace.lookMs;
      lastSentAt = at;
      if (kind === 'live') { kbps = accepted && bytes > 0 ? bytes * 8 / Math.max(1, tookMs) : 0; return nextLiveFrameDelay({tookMs, accepted}); }
      if (kind === 'detail') {
        lastDetailAt = at;
        kbps = 0;
        if (!accepted) return 3000;
        scene = last;
        // As long again as it took: the uplink is the call's audio's first.
        return Math.min(6000, Math.max(pace.lookMs, Math.round(tookMs)));
      }
      // A thumbnail the service did not take: it no longer has the sharp frame; start again with live frames.
      if (!accepted) { scene = null; steadySince = at; }
      return pace.lookMs;
    },
  };
}

/** Pick the live-frame budget before writing a JPEG to the uplink socket. */
export function createPacedFramePlanner({now = () => performance.now()} = {}) {
  const scene = createFramePlanner({now});
  let ceiling = NARROW_FRAME_BYTES, clean = 0, slow = false, recovered = 0, narrow = false;
  let nextAt=-Infinity, sharedAt=-Infinity, shared=null, offered=null;
  return {
    get detailSize() { return scene.detailSize; },
    get liveSize() {
      const edge = Math.min(LIVE.edge, Math.round(COMPACT_LIVE.edge * Math.sqrt(ceiling/NARROW_FRAME_BYTES)));
      return {...COMPACT_LIVE,edge,maxBytes:narrow ? SLOW_ROUTE_FRAME_BYTES : ceiling};
    },
    next(signature,{proactive=false} = {}) {
      const at=now();
      if(proactive&&at<nextAt)return 'skip';
      const kind=scene.next(signature);
      if(proactive&&kind==='live'&&!hasCameraChange(signature,shared)&&at-sharedAt<STATIC_LIVE_REFRESH_MS)return 'skip';
      offered=signature;
      return kind;
    },
    done(report) {
      const delay = scene.done(report);
      const {kind,accepted=true,tookMs=0,bytes=0,proactive=false}=report;
      if(kind==='skip')return proactive?CAMERA_LOOK_MS:delay;
      if(accepted&&kind!=='same'){shared=offered;sharedAt=now();}
      if(kind!=='live'){nextAt=now()+delay;return delay;}
      const kbps=bytes*8/Math.max(1,tookMs);
      if(accepted && bytes>=SLOW_ROUTE_FRAME_BYTES*.9){
        // A narrow but otherwise clear link can still see a full JPEG burst
        // in the same second as continuous voiced Opus. Reserve that space.
        if(kbps<90)narrow=true;
        else if(kbps>=110)narrow=false;
      }
      // At 64 kbit/s, continuous voiced Opus can consume about 6 KB/s with
      // framing. A JPEG that starts to queue needs more space before the
      // next one, even when it fits the single-request byte cap.
      if (!accepted || tookMs >= 350) {
        slow=true;
        recovered=0;
      } else if (slow) {
        if(tookMs>=285)recovered=0;
        else if(++recovered===4)slow=false;
      }
      if (!accepted || tookMs > 500) {
        clean=0;
        ceiling=Math.max(NARROW_FRAME_BYTES,Math.floor(ceiling/2));
      } else if (kbps >= MIN_CAMERA_KBPS*2) {
        // Require two fast transfers before allowing a large request.
        if (++clean >= 2) { clean=0; ceiling=Math.min(LIVE.maxBytes,ceiling*2); }
      } else clean=0;
      // Keep the capture clock near 1 fps on a slow but healthy connection.
      // The small request already reserved room for audio; don't multiply its RTT.
      // At the narrow rate, keep two JPEG bursts out of the same one-second
      // interval even when both individual requests returned quickly.
      const interval=slow ? 1500 : narrow ? 1200 : 950;
      const rest=Math.max(180,interval-tookMs);
      nextAt=now()+rest;
      return rest;
    },
  };
}
