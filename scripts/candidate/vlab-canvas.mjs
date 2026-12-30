// Keep the fast, typed phone canvas. The generic exec tool is independent:
// it never goes through Voice's image/video parser or an account runner.
import {basename} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createVoiceMediaCli,withoutUpdateNotice} from '../../lab/realtime-direct-tools/media-cli.mjs';
import {summary} from './vlab-skills.mjs';

const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
export function nativeCanvas(request,binary='makaron') {
  return createVoiceMediaCli({catalog:{},async native({argv,signal,remainingMs,outputFile,onStart}) {
    const start=Date.now();
    let command=[binary,...argv].map(quote).join(' ');
    // edit chooses the actual extension. Return only an image generated
    // under this random stem; never read arbitrary paths from CLI output.
    if (outputFile) command+=' && for f in '+quote(outputFile.slice(0,-4))+
      '*; do if [ -f "$f" ] && [ ! -L "$f" ]; then printf "\\nVoice image: %s\\n" "$f"; break; fi; done';
    const args={command:'umask 077; '+command,yieldMs:10000,timeoutSeconds:Math.ceil(remainingMs/1000)};
    let reply=await request('exec',args,signal,{onStart,timeoutMs:remainingMs+5000});
    while (reply?.ok && reply.output?.details?.status==='running' && Date.now()-start<remainingMs) {
      const {sessionId}=reply.output.details;
      if (!sessionId) break;
      await delay(400,undefined,{signal});
      reply=await request('process',{action:'poll',sessionId,timeout:5000},signal);
    }
    if (!reply?.ok || reply.requiresApproval) throw Object.assign(
      Error(reply?.requiresApproval?'OpenClaw 需要批准。':'未取得 OpenClaw 的创作回执，请勿重试。'),
      {submission:reply?.busy || reply?.requiresApproval?'not-submitted':'unknown'});
    const {details,content,isError}=reply.output;
    const text=withoutUpdateNotice(details?.aggregated || content?.map(x=>x.text).join('\n') || '');
    if (!summary(text) || details?.status==='running') throw Error('未取得完整创作回执，请勿重试。');
    const failed=Boolean(isError || details?.status!=='completed' || details.exitCode!==0);
    const file=text.match(/\nVoice image: (\/tmp\/[\w.-]+)\n?/u)?.[1];
    return {isError:failed,imageName:file && basename(file),content:[{type:'text',text}],
      details:{status:failed?'failed':'completed',exitCode:details?.exitCode,source:'openclaw',ms:Date.now()-start}};
  }});
}
