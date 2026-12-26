// Run separately under the managed provider identity. Do not expose a TCP listener.
import {createServer} from 'node:http';
import {chmodSync} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';
import {nexusModel,nexusEndpoint} from './nexus.mjs';

export function broker({modelId, endpoint, nexusFetch}) {
  if (modelId!==nexusModel || endpoint!==nexusEndpoint || typeof nexusFetch!=='function') {
    throw Error('Nexus adapter mismatch');
  }
  return createServer(async (req,res) => {
    const stop=new AbortController();
    res.once('close',()=>stop.abort());
    try {
      if (req.method!=='POST' || req.url!=='/chat' || req.headers['content-type']!=='application/json') {
        return res.writeHead(404).end();
      }
      const chunks=[];
      let size=0;
      for await(const bytes of req) {
        if ((size+=bytes.length)>4*1024*1024) return res.writeHead(413).end();
        chunks.push(bytes);
      }
      const {model,messages,tools,temperature,max_tokens,reasoning_effort}=JSON.parse(Buffer.concat(chunks));
      if (model!==modelId || !Array.isArray(messages) || !messages.length ||
          (tools && (!Array.isArray(tools) || !tools.every(t=>t?.type==='function'))) ||
          !['none','low'].includes(reasoning_effort)) return res.writeHead(400).end();
      const body={model,messages,stream:true,stream_options:{include_usage:true},temperature,
        ...(Number.isSafeInteger(max_tokens)&&max_tokens>0?{max_tokens}:{}),
        reasoning_effort,...(tools?.length?{tools,tool_choice:'auto'}:{})};
      const result=await nexusFetch(endpoint,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},signal:stop.signal,body:JSON.stringify(body)});
      if(!result.ok || !result.body){
        await result.body?.cancel();
        return res.writeHead(result.status===429?429:502).end();
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      await pipeline(result.body,res,{signal:stop.signal});
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });
}

if (process.argv[2]==='serve-broker') {
  const {VOICE_CLOUD_NEXUS_SOCKET:path,VOICE_CLOUD_NEXUS_ADAPTER:adapter}=process.env;
  if(!path?.startsWith('/')||!adapter?.startsWith('/')) throw Error('Private provider paths required');
  process.umask(0o077);
  const server=broker(await import(pathToFileURL(adapter)));
  server.listen(path,()=>chmodSync(path,0o660));
}
