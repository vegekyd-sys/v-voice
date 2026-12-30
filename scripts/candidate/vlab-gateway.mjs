// VLab's existing chat.send test route, limited to one explicit session.
// Never emulate a Feishu identity, subscribe to personal sessions or forward
// an arbitrary RPC from the web server. No changes to the shared Gateway.
import {randomUUID} from 'node:crypto';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {connectGatewayClient} from '../../lib/gateway-client.mjs';
import {createLibrary} from './vlab-tools.mjs';
import {visibleText} from '../../lab/realtime-direct-tools/backend.mjs';
import {validateTool} from '../../lab/realtime-direct-tools/tools.mjs';

// Share a single integration lease across parallel lookups and a background
// run, including the interval before the lease socket has answered.
function together(acquire) {
  let pending, readers=0;
  return async () => {
    const opening=pending??=acquire();
    let release;
    try { release=await opening; }
    catch (e) { if (opening===pending) pending=null; throw e; }
    readers++;
    let active=true;
    return () => {
      if (!active) return;
      active=false;
      if (!--readers) { pending=null; release(); }
    };
  };
}

async function acquire(socketPath) {
  const socket = createConnection(socketPath);
  socket.on('error',()=>{});
  try {
    socket.setTimeout(6000,()=>socket.destroy(Error('Lease unavailable')));
    const [result] = await once(socket,'data',{signal:AbortSignal.timeout(6500)});
    if (result.toString() !== 'ok') throw Error('VLab busy');
    socket.setTimeout(0);
    return () => socket.end();
  } catch {
    socket.destroy();
    throw Error('VLab 正在做其他集成测试，后台未启动。');
  }
}

export async function labGateway({port,token,sessionKey,projects,leaseSocket,lookups=false,library,labMedia,providers,commands,findPicture,preview,
  connect=connectGatewayClient,lease=()=>acquire(leaseSocket)}) {
  if (port !== 24993 || !token || !/^agent:makaron:explicit:vlab-dev-voice-d-[a-z0-9-]{1,60}$/u.test(sessionKey))
    throw Error('Expected isolated VLab Gateway');
  const tasks = new Map();
  const enter=together(lease);
  const key = p => JSON.stringify([p.voiceSessionId,p.callId]);
  const byCall = p => [...tasks.values()].find(t=>t.key===key(p));
  const receipt = t => ({taskId:t.id,runId:t.id,runs:[t.id],status:t.status,text:t.text,error:t.error});
  function finish(t,status,text,error) {
    if (t.status !== 'running') return;
    clearTimeout(t.timeout);
    Object.assign(t,{status,text,error});
    t.discard?.();
    t.change = t.discard = null;
    t.release();
    setTimeout(()=>tasks.delete(t.id),3600000).unref();
  }
  async function onEvent({event,payload:p}) {
    if (event !== 'chat' || p?.sessionKey !== sessionKey) return;
    const t = tasks.get(p.runId);
    if (!t || t.status !== 'running' || t.publishing) return;
    if (p.state === 'aborted') return finish(t,'cancelled');
    if (p.state === 'error') return finish(t,'error',null,'实验后台未完成。');
    if (p.state !== 'final') return;
    t.publishing = true;
    try {
      const page = await t.change.finish();
      // Only the owning call's display callback can confirm an open page.
      // The backend's final text and a file on disk are not display proof.
      if (page) t.page={shown:page.shown===true};
      const result = visibleText(p.message);
      const text = page ? [result, page.shown?'新版已在讲解中打开。':'新版已保存，可按名称打开。'].filter(Boolean).join('') : result;
      if (text) finish(t,'ok',text);
      else finish(t,'error',null,'没有确认后台结果。');
    } catch (e) {
      finish(t,'error',null,e.code==='STALE'?'你已修改过这个版本，后台草稿已保留，未覆盖当前讲解。':'后台草稿未能发布，原版保留。');
    }
  }
  const client = await connect({url:'ws://127.0.0.1:24993',token,scopes:['operator.read','operator.write'],
    caps:[],subscribeSessions:false,onEvent});
  // Discover once at service startup. The real Gateway rechecks permission
  // on every invocation. The lab memory index isn't project-scoped. Use
  // the mounted files for project recall, never the account-wide index.
  const reads=new Set();
  if (lookups) {
    const catalog=await client.request('tools.catalog',{agentId:'makaron',includePlugins:true},{timeoutMs:15000});
    for (const group of catalog.groups??[]) for (const {id} of group.tools??[])
      if (id==='web_search' || id==='web_fetch') reads.add(id);
  }
  const directory=library && createLibrary({client,sessionKey,socket:library,enter,providers,commands,findPicture,preview});
  async function lookup({agentId,sessionKey:target,name,args}) {
    if (agentId!=='makaron' || target!==sessionKey || !reads.has(name)) throw Error('Lookup not allowed');
    const checked=validateTool(name,args);
    // A stateless provider has its own credentials, no shared session
    // mutation and no dependency on another developer's integration lease.
    if (providers?.has(name)) {
      try { return await directory.lookup(name,checked); }
      catch { return {ok:false,error:{code:'LOOKUP_UNAVAILABLE',message:'本次查询未取得结果。'}}; }
    }
    const release=await enter();
    try {
      const r=await client.request('tools.invoke',{agentId,sessionKey,name,args:checked},{timeoutMs:25000});
      const info=r?.output?.details;
      if (r?.ok!==true || r.output?.isError || info?.disabled || info?.unavailable || info?.error)
        return {ok:false,error:{code:'LOOKUP_UNAVAILABLE',message:'本次查询没有成功。'}};
      return r;
    } finally { release(); }
  }
  const abort = t => client.request('chat.abort',{sessionKey,runId:t.id},{timeoutMs:8000});
  let starting;
  function start(p) {
    if (starting) {
      if (p.sessionKey===sessionKey && key(p)===starting.key && p.publicQuestion===starting.question)
        return starting.promise;
      throw Error('已有一个项目任务正在提交。');
    }
    const promise=submit(p).finally(()=>{ starting=null; });
    starting={key:key(p),question:p.publicQuestion,promise};
    return promise;
  }
  async function submit(p) {
    if (p.sessionKey !== sessionKey || !p.voiceSessionId || !p.callId || !p.publicQuestion?.trim()) throw Error('Invalid lab task');
    const existing = byCall(p);
    if (existing) {
      if (p.publicQuestion !== existing.question) throw Error('Changed lab request');
      return receipt(existing);
    }
    if ([...tasks.values()].some(t=>t.status==='running')) throw Error('已有一个项目任务在后台处理。');
    const change = await projects.begin(p.voiceSessionId);
    const message = [change.context,'本次电话委托（限以上范围）',p.publicQuestion,'用一句话说明实际结果，不念代码、服务器路径或内部文件名。'].join('\n');
    if (message.length>=16000) throw Error('Lab request too long');
    const release = await enter();
    const id = 'vlab-dev-voice-d-'+randomUUID();
    const t = {id,key:key(p),change,question:p.publicQuestion,status:'running',release};
    tasks.set(id,t);
    t.timeout = setTimeout(async()=>{
      await abort(t).catch(()=>{});
      finish(t,'error',null,'没有收到该任务的完成回执，请核对工作区。');
    },195000).unref();
    try {
      const r = await client.request('chat.send',{agentId:'makaron',sessionKey,message,deliver:false,thinking:'low',
        timeoutMs:180000,idempotencyKey:id},{timeoutMs:20000});
      if (r?.runId !== id) throw Error('Unexpected lab run');
      if (t.status==='running' && !t.publishing) t.discard=change.announce();
      return receipt(t);
    } catch (error) {
      // A transport timeout does not prove non-admission. Never resubmit.
      if (!['TIMEOUT','CONNECTION_CLOSED'].includes(error.code)) {
        tasks.delete(id);
        finish(t,'error');
      }
      throw error;
    }
  }
  function projectStatus() {
    const last=[...tasks.values()].at(-1);
    if (!last) return {ok:true,active:false,status:'none'};
    // A short answer can be meaningless on redial. Pair it with the public
    // task only on an explicit status read, never with the backend envelope.
    return {ok:true,active:last.status==='running',status:last.status==='ok'?'completed':last.status,
      originalRequest:last.question.slice(0,1000),
      ...(last.text && {summary:last.text.slice(0,4000)}),...(last.error && {error:last.error})};
  }
  return {
    labSession:sessionKey, openProject:projects.openProject,readProjectAsset:projects.readAsset,
    ...(library && {openLibrary:directory.openLibrary,authorizeMedia:directory.authorizeMedia,labMedia}),
    projectStatus,
    projectReceipt({voiceSessionId,callId,runId}) {
      const t=tasks.get(runId);
      if (t?.status==='ok' && t.key===key({voiceSessionId,callId})) return t.page;
    },
    labTools:new Set(['current_time','show_content','delegate_to_v','openclaw_agent_control','cancel_task','end_call',...reads]),
    get ready() {return client.ready;},
    stop() {client.stop();},
    async request(method,p={}) {
      if (method==='tools.catalog') return {groups:reads.size?[{tools:[...reads].map(id=>({id}))}]:[]};
      if (method==='tools.invoke') return lookup(p);
      if (method==='chat.history' && p.sessionKey===sessionKey) {
        // Keep the receipt out of unrelated turns. Read it from the status
        // tool on demand, including after hangup. No dial-time Gateway call.
        const last=[...tasks.values()].at(-1);
        const status=last?.status==='running'?'上一次电话委托还在后台处理。':
          last ? '上一次电话有后台委托，可查项目状态和回执。' : '';
        return {messages:status?[{role:'assistant',content:[{type:'text',text:status}]}]:[]};
      }
      if (method==='voice.product.task.start') return start(p);
      if (method==='voice.product.task.lookup') {
        const t=byCall(p);
        return t?receipt(t):{found:false};
      }
      const t=tasks.get(p.taskId);
      if (t && method==='voice.product.task.read') return receipt(t);
      if (t && method==='voice.product.task.cancel') {
        if (t.status==='running' && !t.publishing) {
          const result=await abort(t);
          if (result?.aborted && result.runIds?.includes(t.id)) finish(t,'cancelled');
        }
        return {...receipt(t),cancelled:t.status==='cancelled',completed:t.status==='ok'};
      }
      throw Error('Not available in the isolated VLab project');
    },
  };
}
