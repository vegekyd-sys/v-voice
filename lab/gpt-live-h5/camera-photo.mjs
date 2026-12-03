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
export async function liveFrameJpeg(source, {aspect = 0} = {}) {
  let image = source, width = source?.videoWidth ?? source?.naturalWidth, height = source?.videoHeight ?? source?.naturalHeight, close;
  if (source instanceof Blob) {
    const bitmap = await createImageBitmap(source);
    image = bitmap; width = bitmap.width; height = bitmap.height; close = () => bitmap.close?.();
  }
  try {
    if (!width || !height) throw Error('没有拍到画面');
    const {sx, sy, sw, sh} = coverCrop(width, height, aspect);
    const scale = Math.min(1, LIVE_FRAME_EDGE / Math.max(sw, sh));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    canvas.getContext('2d').drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.55, 0.4]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= 80 * 1024) return blob;
    }
    throw Error('画面太大');
  } finally { close?.(); }
}

// When to send the next live frame. At most one a second; an upload that took long means the phone's
// uplink is busy, so wait several times as long and leave it to the call's audio. A frame the service
// did not take (it saw the caller's audio arrive late, or the model was still busy) waits 3 s.
export function nextLiveFrameDelay({tookMs = 0, accepted = true} = {}) {
  if (!accepted) return 3000;
  return Math.min(6000, Math.max(1000, Math.round(tookMs * 4)));
}
