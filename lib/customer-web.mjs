// Web + Feishu in a standalone installation. This profile has no fixed bearer
// phone and never selects a conversation, tool principal or owner from a URL.
import {constants,readFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute,normalize} from 'node:path';
import {createHmac} from 'node:crypto';
import {feishuConversationPhone} from './feishu-conversation-directory.mjs';

// The Feishu plugin writes this directory only for a verified P2P event.
// A row is a locator. A fresh OAuth login and Gateway admission are still
// needed for this caller, application, conversation and exact DM route.
export async function privateChat(file, appId, openId, now = Date.now()) {
  if (!file || !/^ou_[A-Za-z0-9]+$/u.test(openId ?? '')) return null;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid() || stat.size > 2*1024*1024) return null;
    const data = JSON.parse(await handle.readFile('utf8'));
    if (data.version !== 1 || !Array.isArray(data.bindings) || data.bindings.length > 8192) return null;
    const rows = data.bindings.filter(row => row.appId === appId && row.openId === openId &&
      Number.isSafeInteger(row.updatedAt) && row.updatedAt <= now && row.updatedAt > now - 30*86400000);
    return rows.length === 1 && /^oc_[A-Za-z0-9]+$/u.test(rows[0].chatId) ? rows[0].chatId : null;
  } catch { return null; }
  finally { await handle?.close(); }
}

export function customerWeb(env) {
  if (env.VOICE_DEPLOYMENT !== 'web-feishu') return null;
  const origin = env.GPT_LIVE_H5_PUBLIC_ORIGIN, local = origin === 'http://localhost:' + env.GPT_LIVE_H5_PORT;
  const secret = env.VOICE_SITE_SECRET;
  if (!origin || (!local && (new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin)) ||
      !/^[a-f0-9]{64}$/u.test(secret ?? '') || env.GPT_LIVE_H5_BASE_PATH !== '/voice') {
    throw Error('Invalid installed Voice origin or site configuration');
  }
  if (['RTC_H5_ACCESS_TOKEN','GPT_LIVE_H5_ACCESS_TOKEN','VOICE_ENTRIES_FILE','VOICE_FEISHU_LOGIN_FILE',
       'VOICE_DEVICES_FILE','VOICE_PERSONAL_GROUP_CHAT_ID','VOICE_PERSONAL_REPLY_ACCOUNT_ID','VOICE_IOS_BINDINGS_FILE',
       'VOICE_BACKEND_DEVICE_ENDPOINT','GPT_LIVE_H5_PREVIEW'].some(name => env[name])) {
    throw Error('The web distribution cannot use fixed, device or preview configuration');
  }
  const appId = env.FEISHU_APP_ID, appSecret = env.FEISHU_APP_SECRET, accountId = 'default';
  if (Boolean(appId) !== Boolean(appSecret)) throw Error('Incomplete Voice application credentials');
  const domain = env.FEISHU_DOMAIN || 'feishu';
  if (!['feishu','lark'].includes(domain)) throw Error('Unknown Voice identity provider');
  const derive = label => createHmac('sha256',secret).update(JSON.stringify([label, origin, appId])).digest('hex');
  const login = !local && appId ? {
    appId, appSecret, accountId, domain, conversations:true, admissionReuseMs:0, cardConfirmation:true,
    async defaultConversation(openId) {
      const chat = await privateChat(env.VOICE_PRIVATE_CONVERSATIONS_FILE, appId, openId);
      return chat ? feishuConversationPhone(accountId, chat) : null;
    },
  } : null;
  // A normal installation needs only a public link. It does not hold a
  // billing login secret and cannot vouch for an account on another site.
  const portalKey=env.VOICE_PORTAL_SITE_KEY;
  const previousReports=env.VOICE_PREVIOUS_REPORT_DIRS?.split(':')??[];
  if(previousReports.some(dir=>!isAbsolute(dir)||normalize(dir)!==dir||dir==='/'))
    throw Error('Use absolute directories for the same installation’s previous reports');
  const portalPath=env.VOICE_PORTAL_PATH??'/console/';
  if(portalKey&&(!login||!env.V_OWNER_FEISHU_OPEN_ID||!/^[a-f\d]{64}$/.test(portalKey)||
    !['/console/','/voice/console/'].includes(portalPath)))throw Error('Invalid billing site configuration');
  let portalHref=portalKey?portalPath:null;
  if(env.VOICE_PORTAL_URL){
    const address=env.VOICE_PORTAL_URL;
    const url=URL.parse(address);
    if(portalKey||env.VOICE_PORTAL_PATH||!url||url.protocol!=='https:'||
        !['/','/console/','/voice/console/'].includes(url.pathname)||
        (address!==url.origin&&address!==url.origin+url.pathname)||
        !/^[a-z0-9.-]+$/.test(url.hostname))throw Error('Invalid public billing URL');
    portalHref=url.href;
  }
  // The root is used for static files and lesson-only tickets. It never gets a
  // fixed login or a session and cannot be converted to an account with /access.
  const home = Object.freeze({id:'web-lessons', kind:'personal', permissionProfile:'lesson-only',
    displayName:'V Voice', replySync:false, accessToken:derive('home')});
  return Object.freeze({
    origin, local, login, guestKey:derive('guest'), lessonKey:derive('lesson'),
    // Optional, single-installation billing login. No account ID, actor or
    // conversation crosses the boundary. The portal fixes the tenant.
    portalHref,previousReports,
    portal:portalKey?{
      path:portalPath,
      proof:nonce=>createHmac('sha256',portalKey).update(JSON.stringify(['vvoice-owner-v1',origin,nonce])).digest('hex'),
    }:null,
    publicCalls:env.VOICE_GUEST_CALLS == null ? local : env.VOICE_GUEST_CALLS === '1',
    // During a switch systemd may retry a failed start. No retry can admit
    // calls until the installer validates this exact process and web bundle.
    admitsCalls() {
      if (!env.VOICE_ADMISSION_FILE) return true;
      try { return readFileSync(env.VOICE_ADMISSION_FILE, 'utf8') === 'ready '+env.VOICE_RELEASE_NAME+'\n'; }
      catch { return false; }
    },
    entries:{resolve:url => url.searchParams.has('phone') ? null : home, publicEntries:() => [], replyBindings:() => []},
    isOwner(binding) {
      return !!login && !!env.V_OWNER_FEISHU_OPEN_ID && binding?.permissionProfile === 'feishu-current' &&
        binding.kind === 'dm' && binding.accountId === accountId && binding.actorPrincipal?.appId === appId &&
        binding.actorPrincipal.openId === env.V_OWNER_FEISHU_OPEN_ID;
    },
  });
}

export function nativeOnlyPath(pathname, params) {
  return params.has('tv') || /^\/board-shared\/[a-f0-9]{48}\.mp4$/u.test(pathname) ||
    /^\/(?:tv[-/]|assets\/tv-|ios-|api\/(?:ios-|page-version|usage-widget|speaker-|device-|native-board-))/u.test(pathname);
}
