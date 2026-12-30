// Invoke only for the independent VLab service. Not part of the production package.
import {hostname} from 'node:os';
import {accessSync,constants,readdirSync,realpathSync,statSync} from 'node:fs';
import {startVoicePhone} from '../../lab/gpt-live-h5/server.mjs';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {connectDevices} from './vlab-commands.mjs';
import {labGateway} from './vlab-gateway.mjs';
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
const projects=sharedProjects({dir:'/run/'+name+'-web/widgets',project:'projects/'+name,
  assets:join(process.env.STATE_DIRECTORY,'project-device/assets')});
let terminal,providers,preview;
if (process.env.VOICE_LAB_PROGRAMS==='1') {
  const access=JSON.parse(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'programs.json'),'utf8'));
  if (access.sessionKey!==sessionKey || access.project!==name) throw Error('Incorrect lab account');
  preview=access.preview;
  // The workspace unit mounts /usr/bin read-only, plus its own Node.
  // Its shell cannot see service credentials or /usr/local/bin.
  terminal={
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
  providers=await mountedProviders(access.web);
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
await startVoicePhone({modelStandby,connectCandidate:async options=>{
  const devices=terminal && await connectDevices({token:options.token,sessionKey,terminal});
  return labGateway({...options,sessionKey,projects,lookups:true,library:'/run/'+name+'-guides/guide.sock',
    ...devices,providers,preview,leaseSocket:'/run/'+name+'-lease/lease.sock'});
}});
