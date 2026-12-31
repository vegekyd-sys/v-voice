// Opt-in Ultra workspace only. Voice owns hearing, the audible floor and
// authorized account actions. TanStack owns streamed steps, coding tools,
// parallel dispatch, validation and the dependent model continuation.
import {createHash} from 'node:crypto';
import {toolDefinition, createHarnessHost, defineHarness, memoryPersistence,
  createOpenAIClient, OpenAIBaseChatCompletionsTextAdapter} from '../voice-ai.mjs';

// Preserve the phone's tool schemas and in-order system interjections (including a
// correction after an assistant message). The default adapter rewrites both.
class UltraAdapter extends OpenAIBaseChatCompletionsTextAdapter {
  mapOptionsToRequest({model, modelOptions, messages, tools}) {
    this.schemas = this.describe((tools ?? []).map(({name, description, inputSchema}) => ({name, description, parameters:inputSchema})));
    return {model, messages, ...modelOptions, ...(this.schemas.length ? {tools:this.schemas, tool_choice:'auto'} : {})};
  }
  extractReasoning(chunk) {
    const delta = chunk.choices?.[0]?.delta;
    return {text: delta?.reasoning || delta?.reasoning_content};
  }
  // Join split names by index before the SDK opens a call. A name can
  // start with a real tool's name and still be unknown. Text stays live.
  async *joinNames(stream, preparing, speak) {
    let lead = '';
    const names = new Map(), pending = [], prefixes = new Map();
    for await (const chunk of stream) {
      const choice = chunk.choices?.[0], calls = choice?.delta?.tool_calls;
      if (calls?.length) {
        for (const {index, function: fn} of calls) {
          if (!fn?.name || index == null) continue;
          if (!names.has(index)) names.set(index, fn);
          else { names.get(index).name += fn.name; delete fn.name; }
        }
        // Read only a complete leading JSON string from the first call.
        // Large code/file arguments can take seconds. The caller needn't
        // wait for those bytes, but they never reach the speech parser.
        if (speak) for (const {index, function: fn} of calls) {
          if (index!==0 || !fn?.arguments) continue;
          lead += fn.arguments.slice(0,512-lead.length);
          const match=/^\s*\{\s*"voice"\s*:\s*("(?:[^"\\\u0000-\u001f]|\\.)*")\s*[,}]/u.exec(lead);
          if (match) {
            const name=names.get(0)?.name;
            const field=this.schemas.find(t=>t.function.name===name)?.function.parameters?.properties?.voice;
            let opening;
            try { opening=JSON.parse(match[1]).trim(); } catch { /* defer malformed input to the SDK */ }
            if (field && opening) speak({type:'tool-opening',field,opening});
          }
          if (match || lead.length===512) { speak=null; break; }
        }
        // A component can be written directly or in the workspace before
        // open(path). Only preview writes to the component directory. Never
        // send file names, code or partial tool arguments to the phone.
        if (preparing) for (const {index, function: fn} of calls) {
          const name = names.get(index)?.name;
          if (!fn?.arguments || (name !== 'show_app' && name !== 'openclaw' && name !== 'write_file' && name !== 'edit_file')) continue;
          const prefix = ((prefixes.get(index) || '') + fn.arguments).slice(0,1024);
          const writing = name === 'show_app' ? /"html"\s*:\s*"/u.test(prefix) :
            (name!=='openclaw' || /"tool"\s*:\s*"(?:write|edit)"/u.test(prefix)) &&
            /"path"\s*:\s*"(?:\.\/|\/workspace\/|projects\/[\w-]+\/)?(?:widgets|work)\/[^"/\\]+\.html?"/iu.test(prefix);
          if (writing) { preparing(); preparing = null; break; }
          prefixes.set(index,prefix);
        }
        pending.push(...calls);
        delete choice.delta.tool_calls;
      }
      if (pending.length && (choice?.finish_reason || (!choice && chunk.usage)))
        yield {choices:[{index:0, delta:{tool_calls:pending.splice(0)}}]};
      yield chunk;
    }
  }
  processStreamChunks(stream, options, state) {
    return super.processStreamChunks(this.joinNames(stream, this.preparing, this.opening), options, state);
  }
}

const silent = {debug() {}, info() {}, warn() {}, error() {}};
const unavailable = {ok:false,reason:'not-available'};

// Lookups can return the same page under different spellings. Conversely
// different work (e.g. writing each page) can produce the same short "OK".
// Keep only fingerprints, not an extra copy of every command and result.
function observation(input,result) {
  const operation=input.tool ? [input.tool,input.args??{}] : null;
  return createHash('sha256').update(JSON.stringify([operation,result],(_,value)=>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value)).digest('base64');
}

// The model never receives credentials. Use the injected Nexus route, with
// exactly the same destination, payload and no automatic retries as Ultra.
export function createPhoneHarness({workspace, definitions, describe, invoke, model, endpoint, fetchImpl, effort, timeoutMs, maxTokens}) {
  const tools = definitions.map(({name,description='',parameters}) =>
    toolDefinition({name,description,inputSchema:parameters ?? {type:'object', properties:{}}})
      .server((args, {toolCallId}) => invoke({name,args,callId:toolCallId})));
  if (workspace.cancel) tools.push(workspace.cancel);
  if (workspace.openclaw) tools.push(workspace.openclaw);
  if (workspace.app) tools.push(workspace.app);
  const createAdapter = () => {
    const client = createOpenAIClient({apiKey:'managed',baseURL:endpoint.replace(/\/chat\/completions$/u,''),
      maxRetries:0,logLevel:'off',fetch: (url, {signal,body}) => {
        if (String(url)!==endpoint) throw Error('Invalid voice destination');
        return fetchImpl(endpoint,{method:'POST',body,signal,redirect:'error',headers:{'content-type':'application/json'}});
      }});
    return Object.assign(new UltraAdapter(model,'ultra',client),{describe});
  };

  // Keep one warm session per phone. A new question or a speculative draft
  // overlapping an active tool gets a short-lived, independent session.
  return function chat({messages, signal, workNote}) {
    const slot = workspace.busy ? {} : workspace;
    let work;
    const adapter = slot.adapter ??= createAdapter();
    const host = slot.host ??= createHarnessHost({persistence:memoryPersistence(),logger:silent});
    let operation, stop, output, gate, approved, malformed, results, discardDraft;
    // Compare the returned pages within this run, independent of how the
    // model spells defaults or orders the arguments. Parallel reads are
    // one step. A new page in that batch still permits a continuation.
    const seenLookups=new Set(), corrections=new Set();
    let stalled=0, statusRead=false, answerOnly=false, received=false;
    function offered(tool) {
      if (tool.name==='openclaw') return stalled<2;
      // Project status is a snapshot. Progress is pushed to the phone. A
      // new turn can ask again but a directory miss cannot start polling.
      if (workspace.openclaw && tool.name==='openclaw_agent_control') return !statusRead;
      return true;
    }
    function cancel() {
      gate?.resolve();
      void operation?.cancel().catch(()=>{});
    }
    function listen(input) {
      gate = approved = results = null;
      malformed = received = false;
      messages = input.workNote ? [...input.messages,{role:'system',content:input.workNote}] : input.messages;
      // Each inference gets its own deadline. The time spent in a script or
      // an external tool doesn't count against the spoken answer.
      stop = AbortSignal.any([input.signal,AbortSignal.timeout(timeoutMs)]);
      stop.addEventListener('abort',cancel,{once:true});
      return new ReadableStream({start(controller){output=controller;},cancel});
    }
    const voice = {
      onConfig(_,config) {
        // Omitting the schemas alone can leave a provider imitating an
        // earlier invocation. Describe the current step only on this
        // terminal request. Keep the tool receipts and history intact.
        const providerMessages=answerOnly && workspace.openclaw
          ? [...messages,{role:'system',content:'本轮不再调用工具。只说已确认的进展和卡在哪里。没有仍在运行的回执就明确已经停下，不许诺继续或稍后通知。'}] : messages;
        return {providerMessages,tools:answerOnly ? [] : config.tools.filter(offered).map(workspace.adapt)};
      },
      onChunk(_,event) {
        if (event.type==='TOOL_CALL_END' && (!event.input || Array.isArray(event.input))) malformed=true;
        if (event.type==='TEXT_MESSAGE_CONTENT') {
          if (!received && event.delta?.trim()) {
            received=true;
            work?.close();
          }
          output.enqueue({type:'text',text:event.delta});
        }
        if (event.type==='REASONING_START') output.enqueue({type:'reasoning'});
        if (event.type==='RUN_FINISHED' && event.usage) output.enqueue({type:'usage',usage:{
          prompt_tokens:event.usage.promptTokens,completion_tokens:event.usage.completionTokens,
          prompt_tokens_details:{cached_tokens:event.usage.cachedPromptTokens}}});
      },
      async onInterruptBoundary(ctx) {
        if (ctx.phase!=='beforeTools') return;
        if (malformed || answerOnly || stop.aborted) return ctx.abort();
        const raw = adapter.convertMessage(ctx.messages.at(-1)).tool_calls;
        if (workspace.readingCurrent(raw)) adapter.preparing?.(true);
        const calls = raw.map(({id,function:fn})=>({id,...fn}));
        gate = Promise.withResolvers();
        output.enqueue({type:'tools',calls,schemas:adapter.schemas,confirm(actions,complete) {
          if (stop.aborted || !actions) { gate.resolve(); return false; }
          // Once the phone commits the action, cutting its preface must not
          // cancel a command or a submitted background job.
          stop.removeEventListener('abort',cancel);
          gate.resolve({actions,complete});
          return true;
        }});
        output.close();
        output=null;
        approved=await gate.promise;
        if (!approved) ctx.abort();
      },
      onBeforeToolCall(_, {toolName,toolCallId}) {
        // Only confirmed invocations, without the optional spoken preface.
        const action=approved?.actions.find(c=>c.id===toolCallId && c.name===toolName);
        if (!action || workspace.signal.aborted) return {type:'skip', result:{ignored:true}};
        const args=JSON.parse(action.arguments || '{}');
        if (workspace.openclaw) work ??= workspace.activity?.open();
        work?.begin(toolCallId,toolName,args);
        return {type:'transformArgs',args};
      },
      onAfterToolCall(_, {toolCallId}) { work?.settled(toolCallId); },
      onToolPhaseComplete(_,phase) { results=phase.results; },
      async onShouldContinue(_,state) {
        if (!approved || !state.lastTurnToolCallCount) return false;
        const {actions,complete}=approved;
        approved=null;
        // A validation failure may contain source code. Only deliver a
        // bounded refusal. Pair parallel results even when completion races.
        let lookup=false, progress=false, failed=false;
        const receipts=actions.map(({id,name,arguments:body})=>{
          const r=results?.find(item=>item.toolCallId===id);
          const result=!r || r.state==='output-error' ? unavailable : r.result ?? null;
          if (name==='openclaw_agent_control') {
            statusRead=true;
            // An in-call status read observes a different, live TanStack
            // run. That run owns the next action and its completion.
            if (actions.length===1 && result?.source==='call' && result.active) answerOnly=true;
          }
          // Some providers keep emitting a tool present only in the
          // history. The SDK refuses it. Reserve the next step for speech.
          if (workspace.openclaw && result===unavailable && !adapter.schemas.some(t=>t.function.name===name))
            answerOnly=true;
          if (name==='openclaw') {
            lookup=true;
            if (!result?.ok) {
              // A different preflight error is useful information, but a
              // submitted or ambiguous job must never earn a second try.
              const reason=result?.error;
              if (result?.retryable===true && result.submission==='not-submitted' && reason &&
                  !corrections.has(reason)) {
                corrections.add(reason);
                progress=true;
              } else failed=true;
            } else if (result.matches?.length!==0) {
              const input=JSON.parse(body || '{}');
              // A live process can legitimately be quiet for many polls.
              // Reissuing its launch command is still a repeated observation.
              if (result.status==='running' && input.tool==='process' && input.args?.action==='poll')
                progress=true;
              else {
                const key=observation(input,result);
                if (seenLookups.has(key)) failed=true;
                else progress=true;
                seenLookups.add(key);
              }
            }
          }
          return {id,result};
        });
        if (lookup) {
          stalled=progress ? 0 : stalled+1;
          // Two empty searches can still fall back to the project. After
          // repeated errors or pages, close the loop with the receipts.
          if (stalled>=2 && failed) answerOnly=true;
        }
        const ready=Promise.withResolvers();
        const resume=input=>{
          const stream=input && listen(input);
          ready.resolve(Boolean(stream));
          return stream;
        };
        if (!complete(receipts,resume)) return false;
        return await ready.promise && !stop.aborted;
      },
    };
    slot.busy=true;
    slot.voice=voice;
    if (workspace.openclaw) adapter.opening=item=>output?.enqueue(item);
    if (workspace.app) adapter.preparing=reading=>output?.enqueue({type:'app-draft',show() {
      if (slot.voice===voice && !stop.aborted && !(reading && discardDraft)) discardDraft=workspace.preparing(reading);
    }});
    async function run() {
      try {
        if (!slot.session) {
          const hooks={name:'phone'};
          for (const key of Object.keys(voice)) hooks[key]=(...args)=>slot.voice[key](...args);
          // Omitting the strategy would restore the SDK's fixed turn limit.
          // Let onShouldContinue follow actual receipts until the answer,
          // cancellation or repeated lack of progress, regardless of length.
          const harness=defineHarness({name:'voice',adapter,tools,agentLoopStrategy:()=>true,
            middleware:[hooks],plugins:()=>workspace.plugin?[workspace.plugin()]:[]});
          slot.session=await host.open(harness,{threadId:'voice'});
        }
        stop.throwIfAborted();
        workspace.signal.throwIfAborted();
        operation=slot.session.send(messages.at(-1)?.content || ' ', {overrides:{modelOptions:{
          temperature:0.6,reasoning_effort:effort,...(maxTokens>0 ? {max_tokens:maxTokens} : {})}}});
        await operation;
        stop.throwIfAborted();
        // A provider can emit a historical tool even on a tool-free
        // request. The SDK drops it. Surface that empty final through
        // normal call recovery, respecting intentional silence markers.
        if (workspace.openclaw && output && !adapter.schemas.length && !received)
          throw Error('Empty final tool response');
        output?.close();
      } catch (error) {
        const status=Number(/^(?:HTTP )?([45]\d\d)\b/u.exec(error.message)?.[1]);
        const failure=status ? Object.assign(Error('Ultra HTTP '+status),{status}) : Error('Ultra stream failed');
        output?.error(stop.aborted ? stop.reason : failure);
        if (approved) approved.complete(approved.actions.map(({id})=>({id,result:unavailable})));
      } finally {
        work?.close();
        stop.removeEventListener('abort',cancel);
        discardDraft?.();
        slot.busy=false;
        slot.voice=null;
        adapter.preparing=adapter.opening=null;
        if (slot!==workspace) await host.close();
      }
    }
    const first=listen({messages,signal,workNote});
    void run().catch(()=>output?.error(Error('Ultra session failed')));
    return first;
  };
}
