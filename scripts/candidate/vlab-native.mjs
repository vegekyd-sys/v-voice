// The only authority here is the RPC connection to OpenClaw. Neither a
// search hit nor the optional offline argument hints can authorize a tool.
import {randomUUID,createHash} from 'node:crypto';
import {summary} from './vlab-skills.mjs';

const invalid={ok:false,status:'not-started',submission:'not-submitted',retryable:true,
  error:'未提交。请按工具签名提供参数。'};
const uncertain={ok:false,status:'unknown',error:'结果未确认。先用独立查询核实原操作，勿换写法重做。不能据此推断网络或权限问题。'};
const skipped={ok:false,status:'not-started',submission:'not-submitted',
  error:'同批前一步结果未确认，这一步未提交。请先独立回查前一步。'};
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

// Receipts belong to the operation *and its input*. A turn is only a
// barrier for already queued work, never a receipt key or a turn-wide lock.
// Keep no command bodies in the ledger. Each call gets its own ledger.
function writeLedger() {
  const receipts=new Map(),tails=new Map(),finished=new Map(),refused=new Map();
  return (operation,input,turn,start,{separate=false,trace}={})=>{
    const canonical=JSON.stringify([operation,input],(_,value)=>
      value && typeof value==='object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value);
    const key=createHash('sha256').update(canonical).digest('hex');
    // Native tools may not declare side effects. A new ASR segment alone
    // cannot authorize another identical submission. A requested fresh
    // operation needs a later human turn and a terminal success.
    if (separate && turn!=null && finished.has(key) && finished.get(key)!==turn) {
      receipts.delete(key);
      finished.delete(key);
    }
    // Only a server refusal proves non-admission. Recheck on a later turn
    // in case OpenClaw has since granted access; never replay on our own.
    if (turn!=null && refused.has(key) && refused.get(key)!==turn) {
      receipts.delete(key);
      refused.delete(key);
    }
    if (receipts.has(key)) {trace?.('cached');return receipts.get(key);}
    const lane=JSON.stringify([operation,turn??key]);
    const previous=tails.get(lane);
    let started=false;
    const pending=Promise.resolve(previous).then(result=>{
      if (result===skipped || result?.status==='unknown' || result?.status==='partial') {
        trace?.('queued-skip');
        return skipped;
      }
      started=true;
      return start();
    }).catch(()=>uncertain);
    receipts.set(key,pending);
    tails.set(lane,pending);
    void pending.then(result=>{
      if (started && ['approval','denied','not-found'].includes(result?.status)) refused.set(key,turn);
      if (started && result?.ok && result.status!=='running') finished.set(key,turn);
      if (!started || result?.submission==='not-submitted' || result?.status==='offline')
        receipts.delete(key);
      // Later calls can verify a lost receipt via the same tool. The exact
      // submission stays pinned in receipts, even on the next user turn.
      if (tails.get(lane)===pending) tails.delete(lane);
    });
    return pending;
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
  if (reply.output?.details?.status==='approval-pending' || reply.requiresApproval || reply.error?.code==='requires_approval')
    return {ok:false,status:'approval',error:'OpenClaw 要求额外批准，尚未执行。请告知用户，不能自行确认或换入口。'};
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
    const release=await enter().catch(()=>null);
    if (!release) return {busy:true};
    try {
      if (signal?.aborted) return {cancelled:true};
      const pending=client.request('tools.invoke',{agentId:scope.agentId,sessionKey:scope.sessionKey,
        name,args,idempotencyKey:randomUUID()},{timeoutMs});
      onStart?.();
      return await pending;
    } finally {release();}
  };
}

export function gatewayCalls({request,sessionKey,turn}) {
  const submit=writeLedger();
  // A lease is shared by all native tools. Keep the refusal local to
  // this caller turn. Later requests still check live admission.
  let busyTurn;
  const busy={ok:false,status:'not-started',submission:'not-submitted',retryable:false,
    error:'测试环境正忙，本次未提交，也未排队。不会自动重试。'};
  return async (name,values,signal,separate=false,trace)=>{
    if (!values || Object.getPrototypeOf(values)!==Object.prototype || !names.test(name)) return invalid;
    const args=values.sessionKey==='current'?{...values,sessionKey}:values;
    const current=turn?.();
    const call=async()=>{
      if (signal.aborted) return {ok:false,status:'not-started',submission:'not-submitted',error:'已取消，未提交。'};
      if (current!=null && busyTurn===current) return busy;
      const reply=await request(name,args,signal,{onStart:()=>trace?.('rpc')});
      if (reply?.cancelled) return {ok:false,submission:'not-submitted'};
      if (reply?.busy) {busyTurn=current;return busy;}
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
