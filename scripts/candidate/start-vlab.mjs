// Invoke only for the independent VLab service. Not part of the production package.
import {hostname} from 'node:os';
import {join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {accessSync,constants,readdirSync,realpathSync,statSync} from 'node:fs';
import {createMediaAccounts} from '../../lab/realtime-direct-tools/media-accounts.mjs';
import {createVoiceMediaCli,mediaCommandUsage} from '../../lab/realtime-direct-tools/media-cli.mjs';
import {startVoicePhone} from '../../lab/gpt-live-h5/server.mjs';
import {labGateway} from './vlab-gateway.mjs';
import {commandRegistry} from './vlab-commands.mjs';
import {gatewayGrants} from './vlab-grants.mjs';
import {mountedProviders} from './vlab-providers.mjs';
import {sharedProjects} from './vlab-project.mjs';

const {VOICE_LAB_NAME:name,VOICE_LAB_SESSION:sessionKey,VOICE_WORKSPACE_SOCKET:socket} = process.env;
if (!process.env.VOICE_LAB_EXPECTED_HOST || hostname()!==process.env.VOICE_LAB_EXPECTED_HOST ||
    !/^voice-d-[a-z0-9-]{1,18}$/u.test(name) ||
    socket!=='/run/'+name+'/work.sock' || !sessionKey?.startsWith('agent:makaron:explicit:vlab-dev-'+name+'-') ||
    !process.env.GPT_LIVE_H5_ACCESS_TOKEN || !process.env.GPT_LIVE_H5_PUBLIC_ORIGIN || !process.env.VOICE_LESSONS_DIR ||
    process.env.VOICE_DEFAULT_MODEL!=='ultra' || process.env.VOICE_ULTRA!=='1' ||
    process.env.VOICE_ENTRIES_FILE || process.env.VOICE_FEISHU_LOGIN_FILE || process.env.VOICE_DEVICES_FILE || process.env.VOICE_CLI_SOCKET)
  throw Error('Missing isolated VLab entry');
const projects=sharedProjects({dir:'/run/'+name+'-web/widgets',project:'projects/'+name});
let labMedia,commands,providers,mediaBinary,catalog,grants;
if (process.env.VOICE_LAB_PROGRAMS==='1') {
  const access=JSON.parse(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'programs.json'),'utf8'));
  if (access.sessionKey!==sessionKey || access.project!==name) throw Error('Incorrect lab account');
  grants=gatewayGrants(access.tools);
  const binding=access.bindings.find(b=>b.rules.some(r=>r.handler==='media'));
  if (!binding?.program.endsWith('/makaron') || binding.credential?.source!=='makaron') throw Error('Media account mismatch');
  // The workspace unit mounts /usr/bin read-only, plus its own Node.
  // Its shell cannot see service credentials or /usr/local/bin.
  const bins={
    keys:()=>['node',...readdirSync('/usr/bin')],
    has(name){
      if (name==='node') return true;
      try {
        const path=realpathSync('/usr/bin/'+name);
        if (!path.startsWith('/usr/bin/') || !statSync(path).isFile()) return false;
        accessSync(path,constants.X_OK);
        return true;
      } catch { return false; }
    }
  };
  commands=await commandRegistry(access.bindings,undefined,bins,{media:mediaCommandUsage});
  providers=await mountedProviders(access.web);
  mediaBinary=binding.program;
  catalog=await commands.catalog('makaron').catch(()=>undefined);
  console.info('VLab provider count',providers.size,'media options',catalog?.image?.length??0,catalog?.video?.length??0);
}
if (process.env.VOICE_MEDIA_CLI==='1') {
  // systemd credentials can be root:root 0440 plus a per-service ACL.
  // Preserve the regular media account's private-file check. This dynamic
  // user's runtime directory is removed with the service, outside /workspace.
  if (process.env.RUNTIME_DIRECTORY!=='/run/'+name+'-web') throw Error('Missing private runtime directory');
  const file=join(process.env.RUNTIME_DIRECTORY,'makaron');
  await writeFile(file,await readFile(join(process.env.CREDENTIALS_DIRECTORY,'makaron')),{flag:'wx',mode:0o600});
  labMedia=createVoiceMediaCli({accounts:createMediaAccounts(null,file),binary:mediaBinary,catalog,cliVideoTimeoutMs:635000});
}
// The existing slow-start race already sends a second request. In the
// lab, use our managed route for that second 3D draw so a stalled origin
// cannot strand both. Same messages, no tools, no change to call audio.
async function* modelStandby({messages,signal}) {
  const {ultraChatFromNexus}=await import('../../lab/realtime-direct-tools/ultra-voice-provider.mjs');
  const {chat}=await ultraChatFromNexus();
  if (signal.aborted) return;
  const start=Date.now();
  let first=true;
  for await (const item of chat({messages,signal,tools:[],temperature:0.3,disposition:true})) {
    if (item.type!=='text' || !item.text) continue;
    if (first) console.info('VLab 3D standby first text ms',Date.now()-start);
    first=false;
    yield item.text;
  }
}
await startVoicePhone({modelStandby,connectCandidate:options=>labGateway({...options,sessionKey,projects,lookups:true,
  library:'/run/'+name+'-guides/guide.sock',labMedia,commands,providers,grants,leaseSocket:'/run/'+name+'-lease/lease.sock'})});
