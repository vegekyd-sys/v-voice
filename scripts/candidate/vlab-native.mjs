// The only authority here is the RPC connection to OpenClaw. Neither a
// search hit nor the optional offline argument hints can authorize a tool.
import {randomUUID} from 'node:crypto';
import {summary} from './vlab-skills.mjs';
import {writeLedger} from './vlab-commands.mjs';

const invalid={ok:false,status:'not-started',submission:'not-submitted',retryable:true,
  error:'未提交。只传工具的业务参数，不填写身份、授权或服务地址。'};
const uncertain={ok:false,status:'unknown',error:'没有取得可核实的结果，不能当作成功，也不要重复提交。'};
const names=/^[a-zA-Z][\w.-]{0,78}$/u;

// RPC fields never come from a model. Hints contain parameter names and
// types only, no defaults, live settings or user-controlled descriptions.
export function argumentHints(report) {
  const hints=new Map();
  if (report?.version!==1 || !Array.isArray(report.entries)) return hints;
  for (const entry of report.entries) {
    const {name,resolved,args}=entry??{};
    if (typeof name!=='string' || !names.test(name) || hints.has(name) || typeof resolved!=='boolean' ||
        resolved && (typeof args!=='string' || !/^[\w., |=?-]{0,900}$/u.test(args))) return new Map();
    const visible=resolved && args.split(', ').filter(arg=>!control.test(arg.split(/[?=]/u,1)[0])).join(', ');
    hints.set(name,resolved ? {resolved,args:visible} : {resolved});
  }
  return hints;
}

const control=/^(?:__proto__|prototype|constructor|senderIsOwner|confirm|confirmation|approvals?|approvalId|authorization|authToken|accessToken|privateKey|callerId|operatorScopes?|conversationReadOrigin|idempotencyKey|actor|senderId|gateway(?:Token|Url)|elevated|apiKey|credential|password|secret)$/iu;

// Preserve real schemas (nested objects, arrays, numbers) and normalize
// object order for retries. A reference to this call has a server-bound key.
function sorted(input,depth=0) {
  if (depth>16) throw Error('Deep arguments');
  if (Array.isArray(input)) return input.map(v=>sorted(v,depth+1));
  if (typeof input==='string') {
    if(input.includes('\0') || (input && !summary(input) && input.trim())) throw Error('Private argument');
    return input;
  }
  if (input===null || typeof input==='boolean' || Number.isFinite(input)) return input;
  if (!input || typeof input!=='object' || Object.getPrototypeOf(input)!==Object.prototype) throw Error('Invalid arguments');
  const data={};
  for (const key of Object.keys(input).sort()) {
    const normalized=key.replace(/[-_]/gu,'');
    if (control.test(normalized) || control.test(key) ||
        /^sessionKey$/iu.test(normalized) && (key!=='sessionKey' || depth!==0 || input[key]!=='current')) throw Error('Reserved authority');
    data[key]=sorted(input[key],depth+1);
  }
  return data;
}

// Return only model-facing text or a bounded projection of structured data.
// Do not relay transport fields, credentials, entire data URIs or raw errors.
const hidden=/^(?:auth|authProfile|access|login|tokens?|cookie|headers?|apiKey|sessionKey|sessionId|transcriptPath|connectionString|endpoint|runtime|internal|metadata|private|env|credentials?|account|accountId|openId|tenantKey|ownerId|userId|byAgent)$/iu;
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
  if (!summary(value) || /(?:^|\s)data:\w+\/\S+;base64,|(?:\/(?:var\/lib|srv|Users|home|root|run\/credentials)\/)|\bagent:[\w-]+:/iu.test(value)) return;
  return value.slice(0,4800);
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

function receipt(reply,name) {
  if (!reply || reply.toolName!==undefined && reply.toolName!==name) return uncertain;
  if (reply.requiresApproval || reply.error?.code==='requires_approval')
    return {ok:false,status:'approval',error:'OpenClaw 要求额外批准，尚未执行。请告知用户，不能自行确认或换入口。'};
  if (reply.ok===false) {
    const code=reply.error?.code;
    if (code==='not_found' || code==='forbidden' || code==='tool_call_blocked')
      return {ok:false,status:'denied',error:'OpenClaw 未向当前会话开放该操作，不能改用其他身份。'};
    if (code==='validation_error') return invalid;
    return uncertain;
  }
  const output=reply.output,d=output?.details;
  if (reply.ok!==true || !output) return uncertain;
  const layers=[output,d,d?.structuredContent,output.structuredContent].filter(Boolean);
  if (layers.some(v=>v.disabled===true || v.unavailable===true || /^(?:unavailable|disabled)$/iu.test(v.status)))
    return {ok:false,status:'unavailable',error:'OpenClaw 返回工具或依赖服务暂不可用。没有取得结果，不要重复提交或推断账号权限。'};
  if (layers.some(v=>v.error || v.isError || v.ok===false || v.success===false ||
    /^(?:error|failed|denied|forbidden|rejected)$/iu.test(v.status))) return uncertain;
  const result=projected(output);
  return result!==undefined ? {ok:true,result} : uncertain;
}

export function gatewayCalls({client,scope,enter,turn}) {
  const submit=writeLedger();
  // A lease is shared by all native tools. Keep the refusal local to
  // this caller turn. Later requests still check live admission.
  let busyTurn;
  const busy={ok:false,status:'not-started',submission:'not-submitted',retryable:false,
    error:'测试环境正忙，本次未提交，也未排队。不会自动重试。'};
  return async (name,values,signal,separate=false)=>{
    let args;
    try {
      if (!values || Object.getPrototypeOf(values)!==Object.prototype || JSON.stringify(values).length>16000) return invalid;
      args=sorted(values);
    } catch {return invalid;}
    const current=turn?.();
    return submit(name,args,current,async()=>{
      const cancelled={ok:false,status:'not-started',submission:'not-submitted',error:'已取消，未提交。'};
      if (signal.aborted) return cancelled;
      if (current!=null && busyTurn===current) return busy;
      let release;
      try {release=await enter();}
      catch {busyTurn=current;return busy;}
      try {
        if (signal.aborted) return cancelled;
        const payload=args.sessionKey==='current'?{...args,sessionKey:scope.sessionKey}:args;
        const reply=await client.request('tools.invoke',{...scope,name,args:payload,
          idempotencyKey:randomUUID()},{timeoutMs:25000});
        return receipt(reply,name);
      } finally {release();}
    },{separate});
  };
}
