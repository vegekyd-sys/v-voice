// Which kind of camera frame a JPEG is, written inside the JPEG itself (a comment segment right after the
// start marker). The App relays the page's frame bytes to the service unchanged but builds the request
// itself, so a URL parameter would be lost on the way; the bytes are not. One path for the web page and
// the App. The service reads the mark and takes it off before the picture goes anywhere.
//   live   — the small frame of the live stream (640 px), what the model watches;
//   detail — one sharper frame of a picture that has stopped moving, for reading what is in it;
//   same   — a tiny frame saying the camera is still on and the picture has not changed since `detail`.
export const FRAME_KINDS = Object.freeze(['live', 'detail', 'same']);
const TAG = 'v-frame:';
const bytesOf = text => Uint8Array.from(text, c => c.charCodeAt(0));

/** `jpeg` (bytes) with its kind written in. A live frame (unmarked means live) or an unknown kind is returned as it is. */
export function markJpeg(jpeg, kind, {capturedAt,mirrored=false} = {}) {
  const stamped = Number.isSafeInteger(capturedAt) && capturedAt > 0;
  if ((kind === 'live' && !stamped && !mirrored) || !FRAME_KINDS.includes(kind) || !(jpeg?.[0] === 0xff && jpeg[1] === 0xd8)) return jpeg;
  const text = bytesOf(TAG + kind + (stamped || mirrored ? ':' + (stamped ? capturedAt : '') : '') + (mirrored ? ':m' : '')), length = text.length + 2;
  const out = new Uint8Array(jpeg.length + 2 + length);
  out.set([0xff, 0xd8, 0xff, 0xfe, length >> 8, length & 0xff]);
  out.set(text, 6);
  out.set(jpeg.subarray(2), 6 + text.length);
  return out;
}

/**
 * The kind written in a JPEG, and the JPEG without the mark. Only the first segment is read: a picture
 * without the mark is a `live` frame (older pages and Apps) and comes back as it was.
 */
export function readJpegMark(jpeg) {
  if (!(jpeg?.[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff && jpeg[3] === 0xfe) || jpeg.length < 6) return {kind: 'live', jpeg};
  const length = (jpeg[4] << 8) | jpeg[5];
  if (length < 2 || length > 64 || 4 + length > jpeg.length) return {kind: 'live', jpeg};
  const text = String.fromCharCode(...jpeg.subarray(6, 4 + length));
  const [kind, timestamp, orientation] = text.startsWith(TAG) ? text.slice(TAG.length).split(':') : [];
  if (!FRAME_KINDS.includes(kind)) return {kind: 'live', jpeg};
  const out = new Uint8Array(jpeg.length - 2 - length);
  out.set([0xff, 0xd8]);
  out.set(jpeg.subarray(4 + length), 2);
  const capturedAt = Number(timestamp);
  return {kind, jpeg: out, ...(orientation==='m'?{mirrored:true}:{}), ...(Number.isSafeInteger(capturedAt) && capturedAt > 0 ? {capturedAt} : {})};
}

/** A camera frame (a JPEG Blob) ready to send: a live frame as it is, another kind with its mark written in. */
export async function markedFrame(blob, kind, options) {
  if (!FRAME_KINDS.includes(kind) || kind === 'live' && !options?.capturedAt && !options?.mirrored) return blob;
  return new Blob([markJpeg(new Uint8Array(await blob.arrayBuffer()), kind, options)], {type: 'image/jpeg'});
}
