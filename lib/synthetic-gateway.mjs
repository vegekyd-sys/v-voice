import {createHash,randomUUID} from 'node:crypto';
import {GPT_LIVE_PERSONAL_SESSION_KEY} from '../lab/gpt-live-h5/personal-session.mjs';
import {buildLarkReadArgv} from '../lab/realtime-direct-tools/lark-readonly.mjs';

// A synthetic-test Candidate (VOICE_SYNTHETIC=1; docs/UPDATE-GUIDE.md "合成测试 Candidate").
// Scripted calls may reach the real backend V, but only in ONE Feishu conversation: the
// owner's existing 接电话 group, i.e. the personal entry's group (VOICE_PERSONAL_GROUP_CHAT_ID).
// Every Gateway RPC of the service goes through createSyntheticGateway below, once, in
// server.mjs main: the session, every send target and every tool are checked there.
//
// Enforced here: the session key and send/chat targets of each RPC; the tool allowlist of
// tools.invoke; default-deny for any other Gateway method. NOT enforced here (soft): what the
// backend agent itself does with the owner's tools on the platform side. It is only told
// (SYNTHETIC_BACKEND_RULE, appended to every delegated question).

export const SYNTHETIC_REFUSED='合成测试：未执行';
export const SYNTHETIC_TARGET_REFUSED='合成测试：目标不是接电话群，未执行';
export const SYNTHETIC_BACKEND_RULE='合成测试：只在本群回复；不要写日历、不要给任何人或其他群发消息、不要写文档；需要这类写入时只说明会做什么，不执行';
export const SYNTHETIC_BANNER='合成测试 · 只连接电话群';
export const syntheticSessionDigest=sessionKey=>createHash('sha256').update(String(sessionKey)).digest('hex');

const GROUP_KEY=/^agent:makaron:feishu:group:(oc_[a-f0-9]{32})$/u;

/** Fail closed at startup: a synthetic service has the one group and nothing else. */
export function assertSyntheticEnvironment(env=process.env,{expectedSessionKey=GPT_LIVE_PERSONAL_SESSION_KEY}={}){
  if(env.VOICE_SYNTHETIC!=='1')throw Error('Not a synthetic service');
  // Any other entry, device or conversation would bring another session with it.
  for(const key of ['VOICE_ENTRIES_FILE','VOICE_DEVICES_FILE','VOICE_FEISHU_LOGIN_FILE'])
    if(env[key])throw Error(`Synthetic mode refuses ${key}: only the 接电话 group may be configured`);
  if(env.VOICE_IOS_PUBLIC_ENTRY==='1')throw Error('Synthetic mode refuses the Public entry');
  const group=env.VOICE_PERSONAL_GROUP_CHAT_ID;
  if(!group)throw Error('Synthetic mode needs VOICE_PERSONAL_GROUP_CHAT_ID (the 接电话 group)');
  const sessionKey='agent:makaron:feishu:group:'+group;
  if(!GROUP_KEY.test(sessionKey)||sessionKey!==expectedSessionKey)throw Error('Synthetic mode is bound to the 接电话 group only');
  if(env.VOICE_SYNTHETIC_BACKEND!==undefined&&env.VOICE_SYNTHETIC_BACKEND!=='dry-run')throw Error('VOICE_SYNTHETIC_BACKEND: unset or dry-run');
  return {sessionKey,chatId:group,media:env.VOICE_SYNTHETIC_MEDIA==='1',backend:env.VOICE_SYNTHETIC_BACKEND==='dry-run'?'dry-run':'real'};
}

// tools.invoke on a synthetic service (Gateway tool names):
//   read-only, always:   web_search, web_fetch, memory_search, memory_get, read
//   message:             actions send/reply/edit/read, target = the group's chat only (cards, results, summaries)
//   calendar-named tools: only a read action (list/get/search/query/read/agenda/freebusy/primary/view/find/lookup)
//   feishu/lark tools:   only an argv that passes the voice read whitelist (lark-readonly.mjs), or a read action
//   exec:                only with VOICE_SYNTHETIC_MEDIA=1 and only the makaron media CLI (no shell syntax)
//   process:             only with VOICE_SYNTHETIC_MEDIA=1 (follows the media CLI's own executions)
//   anything else:       refused (exec, sessions_send, send_task_updates via a tool, docs/wiki/sheets writes, …)
// The voice service's own local tools are not Gateway tools: current_time, show_content, explain_on_board,
// get_current_location, the local feishu_calendar (agenda read) and lark_read (read whitelist) run as they do.
export const SYNTHETIC_READ_TOOLS=Object.freeze(['web_search','web_fetch','memory_search','memory_get','read']);
const READ_ACTIONS=new Set(['list','get','search','query','read','agenda','freebusy','primary','view','find','lookup']);
const MESSAGE_ACTIONS=new Set(['send','reply','edit','read']);
const ACTION_KEYS=['action','operation','op','method'];
const actionOf=args=>{for(const key of ACTION_KEYS)if(typeof args?.[key]==='string')return args[key].trim().toLowerCase();return null;};
/** A makaron media command with no shell syntax outside single-quoted words. */
export function isMediaCommand(command){
  if(typeof command!=='string'||command.length>8000||!/^\s*makaron\s/u.test(command))return false;
  return !/[;&|`$<>(){}\\\n\r"*?~!#]/u.test(command.replace(/'[^']*'/gu,"''"));
}
export function classifySyntheticTool(name,args={},{media=false}={}){
  if(typeof name!=='string')return {allowed:false,reason:'invalid'};
  if(SYNTHETIC_READ_TOOLS.includes(name))return {allowed:true};
  if(name==='message')return MESSAGE_ACTIONS.has(actionOf(args))?{allowed:true}:{allowed:false,reason:'message-action'};
  if(name==='exec')return media&&isMediaCommand(args?.command)?{allowed:true}:{allowed:false,reason:media?'not-media-cli':'exec'};
  if(name==='process')return media?{allowed:true}:{allowed:false,reason:'process'};
  if(/calendar/iu.test(name))return READ_ACTIONS.has(actionOf(args))?{allowed:true}:{allowed:false,reason:'calendar-write-or-unclassified'};
  if(/feishu|lark/iu.test(name)){
    if(Array.isArray(args?.argv)){try{buildLarkReadArgv(args.argv);return {allowed:true};}catch{return {allowed:false,reason:'lark-argv'};}}
    return READ_ACTIONS.has(actionOf(args))?{allowed:true}:{allowed:false,reason:'feishu-write-or-unclassified'};
  }
  return {allowed:false,reason:'not-allowlisted'};
}

// Where an RPC (or a tool's arguments) can name a conversation or a person. Checked at the top
// level of the params and of tools.invoke's args.
const SESSION_FIELDS=['sessionKey','childSessionKey','targetSessionKey','sessionKeys'];
const CHAT_FIELDS=['to','target','chatId','chat_id','receive_id','receiveId','chat','chats','chatIds','chat_ids','groupId','group_id','channelId','conversationId'];
const PERSON_FIELDS=['openId','open_id','userId','user_id','userIds','user_ids','receive_ids','receiveIds','email','emails','recipient','recipients','mobile','attendees'];
const chatOf=value=>typeof value==='string'?value.trim().replace(/^(?:(?:feishu|lark|chat|group|channel):)+/iu,''):null;

// Methods passed through after the session/target check. Everything else is refused.
const PASS=new Set(['tools.catalog','tools.invoke','chat.history','send','v.feishu.taskPresentation','sessions.describe','voice.product.gpt-live-auth']);
const TASK=new Set(['voice.product.task.start','voice.product.task.read','voice.product.task.cancel','voice.product.task.control','voice.product.task.lookup']);

export function createSyntheticGateway(gateway,{sessionKey,chatId,media=false,backend='real',audit=()=>{},dryRunMs=1500,now=Date.now}={}){
  if(!GROUP_KEY.test(sessionKey??'')||GROUP_KEY.exec(sessionKey)[1]!==chatId)throw Error('Synthetic gateway needs the 接电话 group');
  const tasks=new Map(),requests=new Set(),runs=new Set();
  const identity=p=>JSON.stringify([p?.voiceSessionId,p?.callId]);
  const owner=p=>typeof p?.voiceSessionId==='string'?{voiceSessionId:p.voiceSessionId}:{};
  const refuse=(type,method,extra={},message=SYNTHETIC_REFUSED)=>{audit({type,method,...extra});return Object.assign(Error(message),{code:'SYNTHETIC_REFUSED'});};
  // The one-group check: null when fine, otherwise the field that names something else.
  const offTarget=(params,{chatFields=true}={})=>{
    if(!params||typeof params!=='object')return null;
    for(const field of SESSION_FIELDS)if(field in params){
      const values=Array.isArray(params[field])?params[field]:[params[field]];
      if(values.some(v=>v!==sessionKey))return field;
    }
    if(params.agentId!==undefined&&params.agentId!=='makaron')return 'agentId';
    for(const field of PERSON_FIELDS)if(params[field]!==undefined)return field;
    if(chatFields)for(const field of CHAT_FIELDS)if(field in params){
      const values=Array.isArray(params[field])?params[field]:[params[field]];
      if(values.some(v=>chatOf(v)!==chatId))return field;
    }
    return null;
  };
  const dryRun=(method,input)=>{
    if(method==='voice.product.task.start'){
      const id='dryrun-'+randomUUID(),task={taskId:id,runId:id,startedAt:now(),status:'running'};
      tasks.set(id,task);requests.add(identity(input));
      audit({type:'backend.dry-run',...owner(input),callId:input.callId,taskId:id,question:String(input.publicQuestion??'').slice(0,200)});
      return {taskId:id,runId:id};
    }
    const task=tasks.get(input?.taskId);
    if(method==='voice.product.task.lookup')return {found:false};
    if(!task)throw refuse('synthetic.target-refused',method,{field:'taskId'},SYNTHETIC_TARGET_REFUSED);
    if(method==='voice.product.task.cancel'){if(task.status==='running')task.status='cancelled';return {taskId:task.taskId,...(task.status==='ok'?{completed:true}:{cancelled:true})};}
    if(method==='voice.product.task.control')return {taskId:task.taskId,ok:true,queued:true,dryRun:true};
    if(task.status==='running'&&now()-task.startedAt>=dryRunMs)task.status='ok';
    return {taskId:task.taskId,runId:task.runId,runs:[task.runId],progress:[],status:task.status,
      ...(task.status==='ok'?{text:'【合成测试】这是模拟的后台结果：任务没有真正执行，没有读取或修改任何日程、消息或文件。'}:{})};
  };
  async function request(method,params={},options){
    if(TASK.has(method)){
      if(method==='voice.product.task.start'){
        const field=offTarget(params);
        if(field||params.sessionKey!==sessionKey)throw refuse('synthetic.target-refused',method,{...owner(params),field:field??'sessionKey'},SYNTHETIC_TARGET_REFUSED);
        if(backend==='dry-run')return dryRun(method,params);
        requests.add(identity(params));
        // Soft: the backend has the owner's tools; this only tells it.
        const result=await gateway.request(method,{...params,question:`${params.question??''}\n${SYNTHETIC_BACKEND_RULE}`},options);
        if(typeof result?.taskId==='string')tasks.set(result.taskId,{});if(typeof result?.runId==='string')runs.add(result.runId);
        return result;
      }
      if(method==='voice.product.task.lookup'){
        if(!requests.has(identity(params)))return {found:false};
        if(backend==='dry-run')return dryRun(method,params);
        const result=await gateway.request(method,{voiceSessionId:params.voiceSessionId,callId:params.callId},options);
        if(typeof result?.taskId==='string')tasks.set(result.taskId,{});for(const id of result?.runs??[])if(typeof id==='string')runs.add(id);
        return result;
      }
      if(backend==='dry-run')return dryRun(method,params);
      if(!tasks.has(params?.taskId))throw refuse('synthetic.target-refused',method,{field:'taskId'},SYNTHETIC_TARGET_REFUSED);
      const result=await gateway.request(method,params,options);
      for(const id of result?.runs??[])if(typeof id==='string')runs.add(id);
      return result;
    }
    if(method==='agent.wait'){
      if(!runs.has(params?.runId))throw refuse('synthetic.target-refused',method,{field:'runId'},SYNTHETIC_TARGET_REFUSED);
      return gateway.request(method,params,options);
    }
    if(!PASS.has(method))throw refuse('synthetic.rpc-refused',method);
    if(method==='sessions.describe'&&params?.key!==sessionKey)throw refuse('synthetic.target-refused',method,{field:'key'},SYNTHETIC_TARGET_REFUSED);
    if(['chat.history','v.feishu.taskPresentation'].includes(method)&&params?.sessionKey!==sessionKey)throw refuse('synthetic.target-refused',method,{...owner(params),field:'sessionKey'},SYNTHETIC_TARGET_REFUSED);
    if(method==='send'&&(params?.channel!==undefined&&params.channel!=='feishu'||chatOf(params?.to)!==chatId))throw refuse('synthetic.target-refused',method,{...owner(params),field:'to'},SYNTHETIC_TARGET_REFUSED);
    if(method==='tools.invoke'){
      const name=params?.name,args=params?.args??{};
      const field=offTarget(params)??(params?.sessionKey!==sessionKey?'sessionKey':null);
      const verdict=classifySyntheticTool(name,args,{media});
      // A refused tool is an error result, as a refused Gateway tool is: the model hears it was not done.
      if(field){audit({type:'synthetic.target-refused',method,name:String(name).slice(0,60),field});return {ok:false,error:{code:'SYNTHETIC_REFUSED',message:SYNTHETIC_TARGET_REFUSED}};}
      if(!verdict.allowed){audit({type:'synthetic.tool-refused',name:String(name).slice(0,60),reason:verdict.reason});return {ok:false,error:{code:'SYNTHETIC_REFUSED',message:SYNTHETIC_REFUSED}};}
      const argField=offTarget(args);
      if(argField){audit({type:'synthetic.target-refused',method,name:String(name).slice(0,60),field:argField});return {ok:false,error:{code:'SYNTHETIC_REFUSED',message:SYNTHETIC_TARGET_REFUSED}};}
      return gateway.request(method,params,options);
    }
    const field=offTarget(params,{chatFields:method!=='send'});
    if(field)throw refuse('synthetic.target-refused',method,{...owner(params),field},SYNTHETIC_TARGET_REFUSED);
    return gateway.request(method,params,options);
  }
  return Object.freeze({synthetic:true,get ready(){return gateway?.ready;},
    supportsMethod:method=>(PASS.has(method)||TASK.has(method)||method==='agent.wait')&&gateway?.supportsMethod?.(method)===true,
    request,stop:()=>gateway?.stop?.()});
}
