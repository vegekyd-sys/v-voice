// The only authority here is the RPC connection to OpenClaw. Neither a
// search hit nor the optional offline argument hints can authorize a tool.
import {randomUUID,createHash} from 'node:crypto';
import {summary} from './skills.mjs';

const invalid={ok:false,status:'not-started',submission:'not-submitted',retryable:true,
  error:'未提交。请按工具签名提供参数。'};
const uncertain={ok:false,status:'unknown',error:'结果未确认。先用独立查询核实原操作，勿换写法重做。不能据此推断网络或权限问题。'};
const names=/^[a-zA-Z][\w.-]{0,78}$/u;

// RPC fields never come from a model. Hints contain parameter names and
// types only, no defaults, live settings or user-controlled descriptions.
export function argumentHints(report) {
  const hints=new Map();
  if (report?.version!==2 || !Array.isArray(report.entries)) return hints;
  for (const entry of report.entries) {
    const {name,args}=entry??{};
    if (typeof name!=='string' || !names.test(name) || hints.has(name) ||
        typeof args!=='string' || !/^[\w., |=?{}\[\]-]{0,900}$/u.test(args)) return new Map();
    hints.set(name,{args});
  }
  return hints;
}

const control=/^(?:__proto__|prototype|constructor|senderIsOwner|confirm|confirmation|approvals?|approvalId|authorization|authToken|accessToken|privateKey|callerId|operatorScopes?|conversationReadOrigin|idempotencyKey|actor|senderId|gateway(?:Token|Url)|elevated|apiKey|credential|password|secret)$/iu;

// Coalesce one exact submission, never the tool or caller turn. OpenClaw
// owns admission and execution. Keep only a digest of the input in memory.
function writeLedger() {
  const receipts=new Map();
  return (operation,input,turn,start,{separate=false,trace}={})=>{
    const canonical=JSON.stringify([operation,input],(_,value)=>
      value && typeof value==='object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value);
    const key=createHash('sha256').update(canonical).digest('hex');
    const prior=receipts.get(key);
    // A different ASR segment alone must not repeat an external write.
    const fresh=separate && prior?.completed && turn!=null && turn!==prior.turn;
    if (prior && !fresh) {
      trace?.('cached');
      return prior.pending.then(r=>({...r,cached:true,
        note:'之前的回执，本次没有重新执行，不能用来证明最新状态。'}));
    }
    const entry={turn};
    entry.pending=Promise.resolve().then(start).catch(()=>uncertain).then(result=>{
      // A refusal is OpenClaw's decision for this invocation, not a grant
      // or denial to carry forward. No automatic retry or self-approval.
      if (result.submission==='not-submitted' || ['offline','denied','not-found'].includes(result.status))
        receipts.delete(key);
      entry.completed=result.ok && result.status!=='running';
      return result;
    });
    receipts.set(key,entry);
    return entry.pending;
  };
}

// Return only model-facing text or a bounded projection of structured data.
// Do not relay transport fields, credentials, entire data URIs or raw errors.
const hidden=/^(?:auth|authProfile|access|login|tokens?|cookie|headers?|apiKey|sessionKey|sessionId|transcriptPath|connectionString|endpoint|runtime|internal|metadata|private|env|credentials?|account|tenantKey|byAgent|refreshToken|appSecret|clientSecret)$/iu;
function publicData(value,depth=0) {
  if (depth>8) return;
  if (Array.isArray(value)) return value.slice(0,32).map(v=>publicData(v,depth+1));
  if (value && typeof value==='object') {
    const data={};
    for (const [k,v] of Object.entries(value).slice(0,96)) {
      const key=k.replace(/[-_]/gu,'');
      if (!control.test(k) && !control.test(key) && !hidden.test(key)) data[k]=publicData(v,depth+1);
    }
    return data;
  }
  if (typeof value!=='string') return value;
  if (!summary(value) || /^\/(?:var\/lib|srv|Users|home|root|run\/credentials)\/\S+$/u.test(value) || /(?:^|\s)data:\w+\/\S+;base64,/iu.test(value)) return;
  return value.replaceAll(/([?&](?:access_token|auth|token|signature|key|x-amz-signature)=)[^&#\s]+/giu,'$1[redacted]').replaceAll(/\bagent:[\w-]+:\S+|\/(?:var\/lib|srv|Users|home|root|run\/credentials)\/[^\s"']+/gu,'[private]');
}
function textOnly(value) {
  let parsed;
  try { parsed=JSON.parse(value); } catch { return publicData(value); }
  const text=JSON.stringify(publicData(parsed));
  return text==='{}' ? undefined : text;
}
function projected(output) {
  const d=output.details;
  if (typeof d?.statusText==='string') {
    const lines=d.statusText.split('\n').filter(s=>/^(?:🧠 Model|🧮 Tokens|📚 Context):/u.test(s));
    return lines.length ? lines.map(s=>summary(s.split('·')[0])) : undefined;
  }
  const items=Array.isArray(output.content)?output.content:[];
  const lines=items.filter(c=>c?.type==='text' && typeof c.text==='string').map(c=>textOnly(c.text)).filter(Boolean);
  if (lines.length) {
    const body=lines.join('\n');
    if (!summary(body)) return;
    return {text:body.slice(0,4800),truncated:body.length>4800};
  }
  const clean=publicData(d);
  const body=JSON.stringify(clean);
  if (!body || body==='{}' || !summary(body)) return;
  return body.length>4800 ? {text:body.slice(0,4800),truncated:true} : clean;
}

function receipt(reply,name,args,trace) {
  if (!reply || reply.toolName!==undefined && reply.toolName!==name) return uncertain;
  const pending=reply.output?.details?.status==='approval-pending';
  if (pending || reply.requiresApproval || reply.error?.code==='requires_approval')
    return {ok:false,status:'approval',...(!pending && {submission:'not-submitted'}),error:'OpenClaw 要求额外批准，尚未执行。请告知用户，不能自行确认或换入口。'};
  if (reply.ok===false) {
    const code=reply.error?.code;
    if (code==='not_found' || code==='forbidden' || code==='tool_call_blocked')
      return {ok:false,status:code==='not_found'?'not-found':'denied',error:'OpenClaw 未向当前会话开放该操作，不能改用其他身份。'};
    if (code==='validation_error') return invalid;
    if (code==='internal_error') {
      trace?.('gateway-error');
      return {...uncertain,error:'OpenClaw 返回内部错误。'+uncertain.error};
    }
    return uncertain;
  }
  const output=reply.output,d=output?.details;
  if (reply.ok!==true || !output) return uncertain;
  const layers=[output,d,d?.structuredContent,output.structuredContent].filter(Boolean);
  if (layers.some(v=>v.disabled===true || v.unavailable===true || /^(?:unavailable|disabled)$/iu.test(v.status)))
    return {ok:false,status:'unavailable',error:'OpenClaw 返回工具或依赖服务暂不可用。没有取得结果，不要重复提交或推断账号权限。'};
  const result=projected(output);
  if (layers.some(v=>v.error || v.isError || v.ok===false || v.success===false ||
    /^(?:error|failed|denied|forbidden|rejected)$/iu.test(v.status)) || Number.isInteger(d?.exitCode) && d.exitCode!==0)
    return {ok:false,status:'failed',error:'OpenClaw 报告执行失败。核实原结果，勿重复提交。',...(result && {result})};
  const sessionId=d?.sessionId ?? (name==='process' && args.action==='poll' ? args.sessionId : undefined);
  if (d?.status==='running' && sessionId) return {ok:true,status:'running',sessionId,
    ...(result && {result}),next:'用 process 的 poll 查询原进程，不能再次提交原命令。'};
  if (result!==undefined) return {ok:true,result};
  trace?.('empty-output');
  return {...uncertain,error:'工具没有可供核对的输出。'+uncertain.error};
}

// Only fields of the tool itself cross the args boundary. Neither a schema
// hint nor any model-supplied field can overwrite the authenticated RPC.
export function nativeRequest({client,scope,enter}) {
  return async (name,args,signal,{timeoutMs=120000,onStart}={})=>{
    const release=await enter?.().catch(()=>null);
    if (enter && !release) return {busy:true};
    try {
      if (signal?.aborted) return {cancelled:true};
      const pending=client.request('tools.invoke',{agentId:scope.agentId,sessionKey:scope.sessionKey,
        name,args,idempotencyKey:randomUUID()},{timeoutMs});
      onStart?.();
      return await pending;
    } finally {release?.();}
  };
}

export function gatewayCalls({request,sessionKey,turn}) {
  const submit=writeLedger();
  const busy={ok:false,status:'not-started',submission:'not-submitted',
    error:'测试环境此刻正忙，本次未提交，也未排队。后续请求会重新检查。'};
  return async (name,values,signal,separate=false,trace)=>{
    if (!values || Object.getPrototypeOf(values)!==Object.prototype || typeof name!=='string' || !name.trim()) return invalid;
    const args=values.sessionKey==='current'?{...values,sessionKey}:values;
    const current=turn?.();
    const call=async()=>{
      if (signal.aborted) return {ok:false,status:'not-started',submission:'not-submitted',error:'已取消，未提交。'};
      const reply=await request(name,args,signal,{onStart:()=>trace?.('rpc')});
      if (reply?.cancelled) return {ok:false,submission:'not-submitted'};
      if (reply?.busy) return busy;
      return receipt(reply,name,args,trace);
    };
    // A poll or a re-read must observe changes, including an edit made by V.
    if (name==='read' || name==='process' && ['poll','log','list'].includes(args.action)) return call();
    return submit(name,args,current,call,{separate,trace});
  };
}

export async function readGuide(request,path,signal) {
  const reply=await request('read',{path},signal);
  const output=reply?.output;
  const text=output?.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n');
  if (!reply?.ok || reply.requiresApproval || output?.isError || output?.details?.error || !text)
    return {ok:false,error:'OpenClaw 没有返回这份指南。'};
  return {ok:true,text};
}
