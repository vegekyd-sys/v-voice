// Feishu desktop shows a conversation's top tab in an embedded view with no
// JS bridge (its user agent lacks the "WebApp/<mode>" token the H5 SDK keys on,
// so h5sdk is never defined) and no microphone: getUserMedia is refused there
// without any prompt, whatever macOS allows. The same page opened as a Feishu
// web window (an AppLink web_url in window mode) has both. Mobile Feishu is
// unaffected and is never routed through here.
const MOBILE = /(Android|Mobile|iPhone|iPad|iPod|iOS|OpenHarmony)/iu;

// 'embedded' (conversation tab), 'window' (a Feishu web container), or null
// outside desktop Feishu.
export function feishuDesktopContainer(userAgent) {
  const ua = String(userAgent ?? '');
  if (!/\b(?:Lark|Feishu)\/\d/iu.test(ua) || MOBILE.test(ua)) return null;
  return /\bWebApp\//u.test(ua) ? 'window' : 'embedded';
}

// The AppLink that makes Feishu desktop open an https page in its own window.
export function feishuWindowLink(pageUrl) {
  const target = new URL(pageUrl);
  if (target.protocol !== 'https:') throw new TypeError('Feishu windows open https pages only');
  const link = new URL('https://applink.feishu.cn/client/web_url/open');
  link.searchParams.set('mode', 'window');
  link.searchParams.set('url', target.href);
  return link.href;
}

// The conversation's own phone page, without the per-load login state.
export function feishuWindowPage(baseUrl, phone) {
  const page = new URL('./feishu', baseUrl);
  page.searchParams.set('phone', phone);
  return page.href;
}

export function microphoneDeniedMessage(container) {
  if (container === 'embedded') return '飞书会话标签里不能使用麦克风，请再点一次拨号，在飞书独立窗口里通话。';
  if (container === 'window') return '飞书没有允许这个页面使用麦克风。若飞书弹出授权，请点「允许」；之前点过「拒绝」的话，请用浏览器打开此页面拨号。';
  return '请允许麦克风访问后重试。';
}
