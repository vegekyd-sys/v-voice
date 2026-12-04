export function mediaReferences(text, base = 'https://voice.invalid/voice/') {
  const result = [], seen = new Set(), origin = new URL(base).origin;
  for (const match of String(text).matchAll(/(!?)\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/gu)) {
    let url;
    try { url = new URL(match[3], base); } catch { continue; }
    if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.origin === origin))) continue;
    const video = /\.(mp4|webm|mov)$/iu.test(url.pathname);
    const image = match[1] === '!' || /\.(png|jpe?g|webp|gif|avif)$/iu.test(url.pathname);
    if ((!image && !video) || seen.has(url.href)) continue;
    seen.add(url.href);
    result.push({kind: video ? 'video' : 'image', title: match[2] || (video ? '视频' : '图片'), url: url.href});
  }
  // OpenClaw may strip its MEDIA: attachment directive and leave a plain link
  // in the visible reply. Preserve that reply and recognize the same asset.
  for (const match of String(text).matchAll(/https?:\/\/[^\s<>"\u3002\uff0c\uff01\uff1f\uff1b]+/gu)) {
    let url;
    try { url = new URL(match[0].replace(/[)\],.;!?]+$/gu, '')); } catch { continue; }
    if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.origin === origin))) continue;
    const video = /\.(mp4|webm|mov)$/iu.test(url.pathname);
    const image = /\.(png|jpe?g|webp|gif|avif)$/iu.test(url.pathname);
    if ((!image && !video) || seen.has(url.href)) continue;
    seen.add(url.href);
    result.push({kind: video ? 'video' : 'image', title: video ? '视频' : '图片', url: url.href});
  }
  return result;
}

// A picture V made is stored whole on Makaron's storage CDN (a 1254px JPEG of about 600 KB; a PNG
// before 12/01 was 2 MB). The phone fetches it across the border, which took 4.6–7.3 s for 600 KB
// from a Shanghai host (12/01), while the frame it goes in is about 1000 device pixels wide. The
// frame shows the CDN's resized copy (1080px wide, about 160–220 KB); looking at it large, saving it
// and any reference to it keep the original address. Only Makaron's public storage objects have a
// resized copy; any other address is shown as it is. A resized copy that does not load is replaced
// by the original (`previewFallback`).
const MAKARON_OBJECT = /^\/storage\/v1\/object\/public\/(.+\.(?:png|jpe?g|webp))$/iu;
export const PREVIEW_WIDTH = 1080;
export function previewImageUrl(href, width = PREVIEW_WIDTH) {
  let url;
  try { url = new URL(href); } catch { return href; }
  const object = url.protocol === 'https:' && url.hostname === 'cdn.makaron.app' && !url.search && !url.username && !url.password ? MAKARON_OBJECT.exec(url.pathname) : null;
  if (!object) return href;
  // `resize=contain`: the shape kept. With a width alone the CDN keeps the original height (12/05: a 1086×1448 picture
  // came back 240×1448 for the camera's card, squeezed sideways, so the card showed a stretched part of a face).
  return `${url.origin}/storage/v1/render/image/public/${object[1]}?width=${width}&quality=75&resize=contain`;
}
// An <img> showing a resized copy goes back to the original once if the copy fails.
export function previewFallback(image, original) {
  if (!image || !original || image.dataset?.original === 'true') return false;
  image.dataset.original = 'true';
  image.src = original;
  return true;
}

// The phone's way to that CDN is a new connection across the border: 0.2–2.2 s to connect and up to
// 3.7 s more for TLS on a lossy line (12/01, from Shanghai), before a byte of the picture comes. While a
// picture is being made (12–20 s), the page keeps one connection open by asking the CDN for a 37-byte
// page every 8 s (an unused pre-connect is dropped after about 10 s), so the picture comes over a warm
// connection the moment it is ready. Same credentials mode as an <img>, so the same connection is used.
export const MEDIA_ORIGIN = 'https://cdn.makaron.app';
export function createMediaWarmer({ping = () => globalThis.fetch?.(MEDIA_ORIGIN + '/', {mode: 'no-cors', credentials: 'include', cache: 'no-store'}),
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, everyMs = 8000, forMs = 90000} = {}) {
  let until = 0, timer = null, last = -Infinity;
  const tick = () => {
    timer = null;
    if (now() >= until) return;
    if (now() - last >= everyMs - 50) { last = now(); try { Promise.resolve(ping()).catch(() => {}); } catch {} }
    timer = setTimer(tick, everyMs);
  };
  return {
    /** Something is being made: keep the connection warm for a while (again: for longer). */
    warm() { until = now() + forMs; if (timer === null) tick(); },
    /** Nothing is being made any more. */
    stop() { until = 0; if (timer !== null) { clearTimer(timer); timer = null; } },
  };
}
