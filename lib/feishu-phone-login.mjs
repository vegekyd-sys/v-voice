import {groupPhoneGrant} from './iphone/group.mjs';
import {createFeishuCardConfirmation} from './feishu-card-confirmation.mjs';
import {createHash, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual} from 'node:crypto';
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {parseFeishuConversationPhone,feishuConversationPhone} from './feishu-conversation-directory.mjs';

export async function readFeishuPhoneLoginFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('Feishu phone login file must be private');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

class PhoneLoginError extends Error {
  constructor(reason, details = {}) {
    super('Feishu phone login was not confirmed');
    this.reason = reason;
    this.details = details;
  }
}
// Keep authorization codes, tokens and user identifiers out of diagnostics.
export function feishuPhoneLoginFailure(error) {
  if(error?.code==='FEISHU_CONVERSATION_MEMBERSHIP_REQUIRED')return {reason:'conversation_membership_required',stage:'conversation'};
  return error instanceof PhoneLoginError
    ? {reason:error.reason, ...error.details}
    : {reason:'unexpected_login_failure'};
}

const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
const equal = (a, b) => {
  const x = Buffer.from(a ?? ''), y = Buffer.from(b ?? '');
  return x.length === y.length && timingSafeEqual(x, y);
};
const cookieValue = (req, name) => String(req.headers.cookie ?? '').split(/;\s*/u)
  .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
export const PHONE_LOGIN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// The registered owner's own devices. Everyone else keeps the 30 days above.
export const OWNER_LOGIN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

// OAuth establishes the caller, never their tool permissions. Legacy actors
// keep explicit phone IDs. Dynamic conversations require Gateway admission;
// user-supplied chat IDs/session keys cannot provision or authorize an entry.
export function createFeishuPhoneLogin({appId, appSecret, actors = [], publicOrigin, basePath,
  entries, resolveConversation, accountId, defaultConversation, domain = 'feishu', cardConfirmation = false, fetchImpl = fetch, now = Date.now}) {
  if (!/^cli_[a-zA-Z0-9]+$/u.test(appId ?? '') || typeof appSecret !== 'string' || !appSecret
    || new URL(publicOrigin).protocol !== 'https:' || new URL(publicOrigin).origin !== publicOrigin
    || !/^\/[a-zA-Z0-9_-]+$/u.test(basePath) || !Array.isArray(actors) || !actors.length && !resolveConversation) {
    throw new Error('Invalid Feishu phone login configuration');
  }
  // Only an installed region may choose endpoints. Never use a URL from a
  // browser or an arbitrary host for either token exchange or card delivery.
  if (!['feishu','lark'].includes(domain)) throw Error('Invalid Feishu login domain');
  const apiOrigin = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const accounts = domain === 'lark' ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn';
  const allowed = new Map(), protectedPhones = new Set();
  for (const actor of actors) {
    if (!id(actor.openId) || !id(actor.tenantKey) || actor.callerId !== 'tianyi'
      || !Array.isArray(actor.phoneIds) || !actor.phoneIds.length
      || !actor.phoneIds.includes(actor.defaultPhoneId)) throw new Error('Invalid Feishu phone actor');
    const key = actor.tenantKey + ':' + actor.openId;
    if (allowed.has(key)) throw new Error('Duplicate Feishu phone actor');
    for (const phoneId of actor.phoneIds) {
      const binding = entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(phoneId)}`));
      if (!binding || binding.id !== phoneId || binding.callerId !== actor.callerId) throw new Error('Unknown actor phone');
      protectedPhones.add(phoneId);
    }
    const defaultBinding = entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(actor.defaultPhoneId)}`));
    if (defaultBinding.kind !== 'dm') throw new Error('Default Feishu phone must be a DM');
    allowed.set(key, Object.freeze({...actor, phoneIds: Object.freeze([...actor.phoneIds])}));
  }
  // Named fixed entries retain their configured caller and session. Only
  // dynamic Feishu URLs normalize an application ID to its configured account.
  const canonicalPhone = phone => {
    const target=parseFeishuConversationPhone(phone);
    return resolveConversation&&target?.accountId===appId?feishuConversationPhone(accountId,target.chatId):phone;
  };
  // Existing grants use the pre-unification alias bridge. Browser entry
  // migration below applies narrower rules and starts fresh authentication.
  const deviceCanonicalPhone = phone => {
    const normalized=canonicalPhone(phone);if(normalized!==phone||parseFeishuConversationPhone(phone))return normalized;
    const binding=entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(phone??'')}`));
    if(!resolveConversation||!binding||binding.id==='tianyi'||![accountId,appId].includes(binding.accountId))return phone;
    const chat=binding.kind==='group'?/^agent:makaron:feishu:group:(oc_[A-Za-z0-9]+)$/u.exec(binding.sessionKey)?.[1]:binding.nativeChatId;
    return chat?feishuConversationPhone(accountId,chat):phone;
  };
  // Migrate only managed historical browser entry names backed by this
  // server's private mapping. Authentication still starts as the current
  // visitor; fixed grants and API access retain their existing semantics.
  const browserCanonicalPhone = phone => {
    const normalized=canonicalPhone(phone);
    if(normalized!==phone||parseFeishuConversationPhone(phone))return normalized;
    if(!protectedPhones.has(phone))return phone;
    const mapped=deviceCanonicalPhone(phone),target=parseFeishuConversationPhone(mapped);
    if(!target)return phone;
    const binding=entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(phone)}`));
    return binding.kind==='group'&&['feishu-group-'+target.chatId.slice(3),'feishu-group-'+target.chatId].includes(phone)
      ||binding.kind==='dm'&&/^feishu-dm-[A-Za-z0-9_-]+$/u.test(phone)?mapped:phone;
  };
  // Compatibility is derived from private configuration, never a browser claim.
  // A legacy phone and its new URL name one conversation; only its registered
  // actor may read reports produced under the old personal identity.
  const legacyBinding=phone=>entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(phone??'')}`));
  const admit=async(actor,phone,options)=>{
    const binding=await resolveConversation(actor,canonicalPhone(phone),options);
    const registered=allowed.get(actor.tenantKey+':'+actor.openId);
    const legacyBindings=(registered?.phoneIds??[]).filter(p=>deviceCanonicalPhone(p)===binding.id).map(legacyBinding).filter(Boolean);
    const name=await conversationName(binding);
    return Object.freeze({...binding,...(legacyBindings.length?{legacyBindings}:{}),
      displayName:name||legacyBindings.find(b=>b.displayName)?.displayName||binding.displayName});
  };
  const displayName = value => typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/gu,' ').trim().slice(0,128):'';
  const states = new Map(), handoffs = new Map();
  // Encrypted, authenticated browser identity survives service restarts. It
  // carries no provider tokens or phone permissions: current configuration is
  // checked on every read, so removing an actor/phone takes effect immediately.
  // Retire all pre-removal cookies: OAuth and the removed chat-code flow used
  // the same untagged format, so old cookies cannot safely distinguish issuers.
  const cookieKey = createHash('sha256').update(JSON.stringify(['voice-browser-login-oauth-v2',appId,appSecret,publicOrigin,basePath])).digest();
  const loginTtl = actor => allowed.has(actor.tenantKey+':'+actor.openId)?OWNER_LOGIN_TTL_MS:PHONE_LOGIN_TTL_MS;
  const seal = (actor,{confirmed=false,phone}={}) => {
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',cookieKey,iv);
    const payload=Buffer.from(JSON.stringify({actor:actor.tenantKey+':'+actor.openId,...(actor.displayName?{displayName:actor.displayName}:{}),
      ...(actor.dynamic?{identity:{tenantKey:actor.tenantKey,openId:actor.openId,...(actor.userId?{userId:actor.userId}:{}),...(actor.displayName?{displayName:actor.displayName}:{}),dynamic:true}}:{}),...(confirmed?{method:'card'}:{}),...(parseFeishuConversationPhone(phone)?{phone}:{}),...(loginTtl(actor)>PHONE_LOGIN_TTL_MS?{owner:true}:{}),expiresAt:now()+loginTtl(actor)}));
    return Buffer.concat([iv,cipher.update(payload),cipher.final(),cipher.getAuthTag()]).toString('base64url');
  };
  const readGrant = value => {
    try {
      if(typeof value!=='string'||value.length>2048||! /^[A-Za-z0-9_-]+$/u.test(value))return null;
      const bytes=Buffer.from(value,'base64url');if(bytes.length<29)return null;
      const decipher=createDecipheriv('aes-256-gcm',cookieKey,bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(-16));
      const payload=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12,-16)),decipher.final()]).toString());
      if(!Number.isFinite(payload.expiresAt)||payload.expiresAt<=now())return null;
      const registered=allowed.get(payload.actor);
      // A long-lived grant is worth nothing once its owner is off the private list.
      if(payload.owner&&!registered)return null;
      const actor=resolveConversation&&payload.identity?.dynamic&&id(payload.identity.openId)&&id(payload.identity.tenantKey)
        ?{...registered,...payload.identity}:registered?{...registered,...(displayName(payload.displayName)?{displayName:displayName(payload.displayName)}:{})}:null;
      return actor?{actor,method:payload.method,phone:parseFeishuConversationPhone(payload.phone)?payload.phone:null}:null;
    }catch{return null;}
  };
  const unseal = (value,{confirmationOnly=false}={}) => {
    const grant=readGrant(value);
    return grant&&(!confirmationOnly||grant.method==='card')?grant.actor:null;
  };
  const callbackUrl = `${publicOrigin}${basePath}/feishu/callback`;
  const loginCookie = 'v_feishu_phone', stateCookie = 'v_feishu_phone_state';
  const sweep = () => {
    for(const [key,value] of handoffs)if(value.expiresAt<=now())handoffs.delete(key);
    for (const [key, value] of states) if (value.expiresAt <= now()) states.delete(key);
  };
  const setCookie = (res, name, value, age) => res.setHeader('set-cookie',
    `${name}=${value}; Path=${basePath}/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`);
  const requestJson = async (stage, url, options, timeoutMs=10000) => {
    const response = await fetchImpl(url, {...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs)});
    const body = await response.json();
    if (!response.ok || body.code !== 0) throw new PhoneLoginError('provider_rejected', {stage, httpStatus:response.status, providerCode:Number.isInteger(body.code) ? body.code : null});
    return body;
  };
  let appToken=null,appTokenWork=null;
  const getAppToken=()=>{
    if(appToken?.expiresAt>now()+60000)return Promise.resolve(appToken.value);
    if(appTokenWork)return appTokenWork;
    appTokenWork=requestJson('app_token',apiOrigin+'/open-apis/auth/v3/app_access_token/internal',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({app_id:appId,app_secret:appSecret})})
      .then(app=>{if(!app.app_access_token)throw new PhoneLoginError('invalid_token_response');appToken={value:app.app_access_token,tenant:app.tenant_access_token,expiresAt:now()+Math.max(0,Number(app.expire)||0)*1000};return appToken.value;})
      .finally(()=>{appTokenWork=null;});
    return appTokenWork;
  };
  const names=new Map();
  const conversationName=async binding=>{
    if(binding.kind!=='group')return null;
    const chat=parseFeishuConversationPhone(binding.id)?.chatId;if(!chat)return null;
    if(names.get(chat)?.expiresAt>now())return names.get(chat).value;
    // Only look up metadata after Gateway membership admission. Cache the
    // title independently of identity; it never authorizes calls or devices.
    let value=null,timer;
    try {
      value=await Promise.race([(async()=>{
        await getAppToken();
        return typeof appToken?.tenant==='string'?displayName((await requestJson('conversation_name',apiOrigin+'/open-apis/im/v1/chats/'+chat,{headers:{authorization:'Bearer '+appToken.tenant}},1000)).data?.name)||null:null;
      })(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1200);})]);
    } catch {} finally {clearTimeout(timer);}
    for(const [key,row] of names)if(row.expiresAt<=now())names.delete(key);
    if(names.size<512)names.set(chat,{value,expiresAt:now()+(value?300000:30000)});
    return value;
  };
  // A browser bookmark with no phone starts at the authenticated user's own
  // DM. Resolve it only after OAuth. A directory row alone cannot grant access.
  const defaultPhone = async openId => {
    const phone = await defaultConversation(openId);
    if (!phone || parseFeishuConversationPhone(phone)?.accountId !== accountId) throw new PhoneLoginError('no_private_chat');
    return phone;
  };
  const persistIdentity = async (data,pending,res,{confirmed=false}={}) => {
    let actor=allowed.get(data?.tenant_key+':'+data?.open_id),binding;
    const home = !pending.phoneId && !!defaultConversation;
    if (home) pending.phoneId = await defaultPhone(data?.open_id);
    if(resolveConversation&&parseFeishuConversationPhone(pending.phoneId)&&id(data?.open_id)&&id(data?.tenant_key)) {
      actor={tenantKey:data.tenant_key,openId:data.open_id,...(id(data.user_id)?{userId:data.user_id}:{}),...(displayName(data.name)?{displayName:displayName(data.name)}:{}),dynamic:true};
      const at=performance.now();
      try {binding=await admit(actor,pending.phoneId);}catch(error){error.recoveryPhone=pending.phoneId;throw error;}
      if (home && binding.kind !== 'dm') throw new PhoneLoginError('no_private_chat');
      pending.timings?.push({name:'conversation',ms:performance.now()-at});
    } else if(!actor||pending.phoneId&&!actor.phoneIds.includes(pending.phoneId))throw new PhoneLoginError('caller_not_registered');
    actor={...actor,...(displayName(data?.name)?{displayName:displayName(data.name)}:{})};
    setCookie(res,loginCookie,seal(actor,{confirmed,phone:pending.phoneId}),loginTtl(actor)/1000);
    const handoff=parseFeishuConversationPhone(pending.phoneId)?randomBytes(24).toString('base64url'):null;
    if(handoff)handoffs.set(handoff,{phone:pending.phoneId,actor:actor.tenantKey+':'+actor.openId,binding,expiresAt:now()+30000});
    return {binding,location:`${basePath}/feishu?phone=${encodeURIComponent(pending.phoneId||actor.defaultPhoneId)}${handoff?'&identified='+handoff:''}${pending.callId?'&call='+pending.callId:''}`};
  };
  const confirmation=cardConfirmation===true&&resolveConversation?createFeishuCardConfirmation({appId,appSecret,accountId,basePath,admit,complete:(data,pending,res)=>persistIdentity(data,pending,res,{confirmed:true}),now,
    api:async(method,path,body)=>{await getAppToken();if(!appToken?.tenant)throw new PhoneLoginError('invalid_token_response');
      return (await requestJson('card_confirmation',apiOrigin+path,{method,headers:{authorization:'Bearer '+appToken.tenant,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})})).data;}}):null;
  const consumeClient = (req,state) => {
    sweep();const pending=states.get(state);
    if(!pending?.client||!equal(cookieValue(req,stateCookie),pending.browser))throw new PhoneLoginError('invalid_state');
    states.delete(state);return pending;
  };
  return {
    canonicalPhone,browserCanonicalPhone,deviceCanonicalPhone,legacyBinding,confirmation,
    hasConfirmedIdentity(req) {return !!unseal(cookieValue(req,loginCookie),{confirmationOnly:true});},
    rememberedPhone(req) {return readGrant(cookieValue(req,loginCookie))?.phone??null;},
    consumeHandoff(req,phone,key) {
      sweep();const h=handoffs.get(key),a=unseal(cookieValue(req,loginCookie));
      if(!h||h.phone!==phone||!a||h.actor!==a.tenantKey+':'+a.openId)return false;
      handoffs.delete(key);return h.binding;
    },
    // verify: the page is already shown as the remembered caller; this login
    // only checks, in the background, that Feishu is still signed in as them.
    beginClient(req,res,phone,{verify=false}={}) {
      sweep();phone=canonicalPhone(phone);
      if(!resolveConversation||!parseFeishuConversationPhone(phone)||states.size>=512)throw new PhoneLoginError('invalid_state');
      const state=randomBytes(32).toString('base64url'),browser=randomBytes(32).toString('base64url');
      const saved=cookieValue(req,loginCookie),shown=verify?unseal(saved):null;
      states.set(state,{client:true,phoneId:phone,browser,expiresAt:now()+180000,
        confirmedCookie:unseal(saved,{confirmationOnly:true})?saved:null,
        verifyActor:shown?shown.tenantKey+':'+shown.openId:null});
      setCookie(res,stateCookie,browser,180);
      return `${basePath}/feishu/callback?client=1&state=${state}`;
    },
    clientPending(req,state) {sweep();const p=states.get(state);return p?.client&&equal(cookieValue(req,stateCookie),p.browser)?{phone:p.phoneId,verify:!!p.verifyActor}:null;},
    // The caller already on the page was remembered and is valid now; a remembered login
    // is only offered for the conversation it was made in.
    remembered(req,phone) {
      const grant=readGrant(cookieValue(req,loginCookie));
      return grant&&grant.phone&&grant.phone===canonicalPhone(phone)?grant.actor:null;
    },
    cancelClient(req,state) {return consumeClient(req,state);},
    async resumeConfirmedClient(req,state) {
      const pending=consumeClient(req,state),saved=cookieValue(req,loginCookie);
      // An explicit card grants this browser a persistent identity. Failed
      // organisation SDK login must not revoke it. Ordinary OAuth cookies are
      // never a fallback: switching to an external account cannot reuse them.
      // The same grant must still be present; reconnect/guest selection clears
      // it. Re-admit through Gateway without renewing the original expiry.
      if(!pending.confirmedCookie||!equal(saved,pending.confirmedCookie))return null;
      const actor=unseal(saved,{confirmationOnly:true});
      return actor?admit(actor,pending.phoneId):null;
    },
    async completeClient(req,res,{state,code},{inline=false}={}) {
      const pending=consumeClient(req,state);
      pending.timings=[];
      const timed=async(name,fn)=>{const at=performance.now();try{return await fn();}finally{pending.timings.push({name,ms:performance.now()-at});}};
      if(!id(code))throw new PhoneLoginError('login_declined');
      const app=await timed('app_token',getAppToken);
      const token=await timed('code_exchange',()=>requestJson('client_token',apiOrigin+'/open-apis/authen/v1/access_token',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${app}`},body:JSON.stringify({grant_type:'authorization_code',code})}));
      if(!token.data?.access_token)throw new PhoneLoginError('invalid_token_response');
      // The provider's code exchange already returns basic identity. Older or
      // incomplete responses still use user_info; browser fields never enter it.
      const data=id(token.data.open_id)&&id(token.data.tenant_key)&&displayName(token.data.name)?token.data:
        (await timed('user_info',()=>requestJson('user_info',apiOrigin+'/open-apis/authen/v1/user_info',{headers:{authorization:`Bearer ${token.data.access_token}`}}))).data;
      const result=await persistIdentity(data,pending,res);
      res.setHeader('server-timing',pending.timings.map(t=>`${t.name};dur=${t.ms.toFixed(1)}`).join(', '));
      if(pending.verifyActor)result.changed=pending.verifyActor!==data.tenant_key+':'+data.open_id;
      return inline?result:result.location;
    },
    clearIdentity(res) {setCookie(res,loginCookie,'',0);},
    protects: binding => protectedPhones.has(binding.id)||binding.permissionProfile==='feishu-current',
    groupPhone(req,binding,iosBindings) {
      if (binding?.kind !== 'group' || !this.protects(binding)) return null;
      const browser = this.read(req);
      let device = browser ? null : iosBindings?.principalFor?.(req,binding.id);
      // Before per-device aliases, the same grant could open both the
      // original fixed group URL and its canonical conversation. Require
      // a valid cookie for that exact fixed binding before resolving it.
      if (!browser && !device && binding.permissionProfile === 'personal-tianyi' &&
          iosBindings?.read?.(req,binding)) {
        const canonical = deviceCanonicalPhone(binding.id);
        if (canonical !== binding.id) device = iosBindings.principalFor(req,canonical);
      }
      const actor = browser ?? (device?.type === 'feishu' ? device : null);
      if (!actor || !this.actorPermits(actor,binding)) return null;
      const owner = allowed.get(actor.tenantKey+':'+actor.openId);
      if (!owner) return null;
      return groupPhoneGrant({binding,actor,owner,dm:legacyBinding(owner.defaultPhoneId),appId,accountId,resolveConversation});
    },
    actorPermits(principal,binding) {
      if(binding.permissionProfile==='feishu-current')return principal?.tenantKey===binding.actorPrincipal.tenantKey&&principal?.openId===binding.actorPrincipal.openId;
      const actor=allowed.get(principal.tenantKey+':'+principal.openId);
      return actor?.callerId===binding.callerId&&actor.phoneIds.includes(binding.id);
    },
    read(req) {
      sweep();
      return unseal(cookieValue(req, loginCookie));
    },
    resolveDevice(principal,phone,options) {
      if(principal?.type!=='feishu'||!resolveConversation||!parseFeishuConversationPhone(phone))return null;
      return admit(principal,phone,options);
    },
    permits(req, binding) { const actor=this.read(req);return binding.permissionProfile==='feishu-current'?!!actor&&this.actorPermits(actor,binding):actor?.phoneIds?.includes(binding.id) === true; },
    // The registered owner, signed in now and allowed this entry now.
    ownerPermits(req, binding) {const actor=this.read(req);return !!actor&&allowed.has(actor.tenantKey+':'+actor.openId)&&this.permits(req,binding);},
    async resolve(req,url,options) {
      const phone=canonicalPhone(url.searchParams.get('phone'));
      if(!parseFeishuConversationPhone(phone))return entries.resolve(url);
      const actor=this.read(req);
      if(!actor||!resolveConversation)return null;
      return admit(actor,phone,options);
    },
    select(req, requestedPhone) {
      requestedPhone=canonicalPhone(requestedPhone);
      const actor = this.read(req);
      if (!actor) return null;
      if (!requestedPhone && defaultConversation) return defaultPhone(actor.openId).then(async phone => {
        const binding = await admit(actor, phone);
        if (binding.kind !== 'dm') throw new PhoneLoginError('no_private_chat');
        return binding;
      });
      if(resolveConversation&&parseFeishuConversationPhone(requestedPhone))return admit(actor,requestedPhone);
      const phoneId = requestedPhone || actor.defaultPhoneId;
      if (!actor.phoneIds?.includes(phoneId)) throw new Error('Phone is not available to this caller');
      return entries.resolve(new URL(`${publicOrigin}${basePath}/?phone=${encodeURIComponent(phoneId)}`));
    },
    begin(req, res, requestedPhone, callId, {promptConsent=false} = {}) {
      sweep();requestedPhone=canonicalPhone(requestedPhone);
      if (requestedPhone && !protectedPhones.has(requestedPhone)&&!(resolveConversation&&parseFeishuConversationPhone(requestedPhone))) throw new Error('Unknown phone');
      if(!requestedPhone&&!actors.length&&!defaultConversation)throw new Error('A Feishu conversation is required');
      if (states.size >= 512) throw new Error('Too many pending phone logins');
      const state = randomBytes(32).toString('base64url'), browser = randomBytes(32).toString('base64url');
      const verifier = randomBytes(48).toString('base64url');
      states.set(state, {browser, verifier, phoneId: requestedPhone, callId:/^[a-f0-9-]{36}$/u.test(callId??'')?callId:null, expiresAt: now() + 300000});
      setCookie(res, stateCookie, browser, 300);
      const authorize = new URL('/open-apis/authen/v1/authorize', accounts);
      for (const [key, value] of Object.entries({client_id: appId, response_type: 'code',
        redirect_uri: callbackUrl, state, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url')})) authorize.searchParams.set(key, value);
      if(promptConsent)authorize.searchParams.set('prompt','consent');
      // No tool, directory, calendar or offline-access scopes are requested.
      return authorize.href;
    },
    async complete(req, res, url) {
      sweep();
      const state = url.searchParams.get('state'), pending = states.get(state);
      if (!pending || pending.client || !equal(cookieValue(req, stateCookie), pending.browser)) throw new PhoneLoginError('invalid_state', {pending:!!pending, browserMatched:!!pending && equal(cookieValue(req, stateCookie), pending.browser)});
      states.delete(state); // single-use, including denial and failed exchanges
      try {
      if (url.searchParams.has('error') || !id(url.searchParams.get('code'))) throw new PhoneLoginError('login_declined');
      // The authorize endpoint currently documents PKCE compatibility with v2.
      // Keep S256 mandatory; never retry a failed code exchange without PKCE.
      const token = await requestJson('token', apiOrigin+'/open-apis/authen/v2/oauth/token', {method: 'POST',
        headers: {'content-type': 'application/json; charset=utf-8'},
        body: JSON.stringify({grant_type: 'authorization_code', client_id: appId,
          client_secret: appSecret, code: url.searchParams.get('code'), redirect_uri: callbackUrl,
          code_verifier: pending.verifier})});
      if (!token.access_token || token.token_type !== 'Bearer') throw new PhoneLoginError('invalid_token_response');
      const info = await requestJson('user_info', apiOrigin+'/open-apis/authen/v1/user_info', {
        headers: {authorization: `Bearer ${token.access_token}`}});
      // Only the basic account label is retained; never provider tokens/contact fields.
      return (await persistIdentity(info.data,pending,res)).location;
      } catch(error) {error.recoveryPhone=pending.phoneId;throw error;}
    },
  };
}

// Render fixed copy and a validated public route; never reflect provider errors,
// OAuth codes, caller IDs, or session keys into the browser.
export function feishuPhoneLoginErrorPage({reason,phone,basePath,publicHref=null,restrictedGuest=false}) {
  const mismatch=reason==='conversation_membership_required';
  const title=mismatch?'请切换到这个会话的飞书身份':'暂时无法打开电话';
  const message=reason==='no_private_chat'?'请先在飞书打开和机器人的单聊，再从会话里的电话入口进入。':mismatch?'当前网页授权的飞书身份不属于这个会话。如果私聊使用外部联系人身份，请在授权页切换到同一个身份，再重新打开电话。':'请从飞书会话重新打开电话入口，或重新授权后重试。';
  const retry=parseFeishuConversationPhone(phone)?`${basePath}/feishu?phone=${encodeURIComponent(phone)}&amp;retry=1`:null;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#f5f6f8;color:#20242b;font:16px/1.7 system-ui,sans-serif;display:grid;min-height:100dvh;place-items:center}main{max-width:440px;margin:24px;padding:32px;background:white;border-radius:20px}h1{font-size:23px;line-height:1.4}p{color:#626a76}a{display:inline-block;margin-top:16px;padding:10px 20px;background:#20242b;color:white;border-radius:12px;text-decoration:none}</style><main><h1>${title}</h1><p>${message}</p>${retry?`<a href="${retry}">重新选择飞书身份</a>`:''}${publicHref?`<p>${restrictedGuest?'也可以使用独立访客通话。不会连接原会话或账号工具。':'也可以先使用 Public，搜索资料、查询 V 记忆或委派任务。原会话不会被连接。'}</p><a href="${publicHref}">使用 Public</a>`:''}</main></html>`;
}
