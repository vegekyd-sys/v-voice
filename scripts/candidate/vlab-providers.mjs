// D can load the same *installed* OpenClaw providers in its private service.
// Provider modules and the SDK are read-only deployment mounts. They are not
// workspace skills. No paths, credentials or provider ids come from a call.
import {publicHttps} from '../../lab/gpt-live-h5/board-photo.mjs';

export function webProviders(plugin,selected) {
  const active=new Map();
  function register(name,provider) {
    if (!selected[name] || selected[name]!==provider.id) return;
    if (active.has(name)) throw Error('Ambiguous VLab provider');
    const tool=provider.createTool({config:{}});
    active.set(name,async(args,outer)=>{
      const timeout=AbortSignal.timeout(15000);
      const signal=outer?AbortSignal.any([timeout,outer]):timeout;
      if (name==='web_fetch' && !await publicHttps(args.url)) throw Error('Expected public HTTPS');
      signal.throwIfAborted();
      const output=await tool.execute(args,{signal});
      signal.throwIfAborted();
      if (output?.error || (name==='web_search' ? !Array.isArray(output?.results) : !output?.text?.trim()))
        throw Error('No provider result');
      const details={...output,externalContent:{source:name,provider:provider.id,untrusted:true,wrapped:false}};
      if (name==='web_fetch') {
        details.text=output.text.slice(0,6400);
        details.truncated=details.text.length<output.text.length;
      }
      return {ok:true,output:{content:[{type:'text',text:JSON.stringify(details)}],details}};
    });
  }
  plugin.register({
    registerWebSearchProvider:p=>register('web_search',p),
    registerWebFetchProvider:p=>register('web_fetch',p)
  });
  return active;
}

export async function mountedProviders({id,selected}) {
  if (!/^[a-z][a-z0-9-]{0,62}$/u.test(id)) throw Error('Invalid provider');
  const plugin=(await import('/opt/voice-vlab/plugins/'+id+'/index.js')).default;
  if (plugin.id!==id) throw Error('Unexpected provider');
  const active=webProviders(plugin,selected);
  if (Object.keys(selected).some(key=>!active.has(key))) throw Error('Unregistered provider');
  return active;
}
