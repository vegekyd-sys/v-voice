// Invoke only for the independent VLab service. Not part of the production package.
import {hostname} from 'node:os';
import {startVoicePhone} from '../../lab/gpt-live-h5/server.mjs';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {nativeCanvas} from '../../lab/realtime-direct-tools/openclaw/canvas.mjs';
import {labGateway} from './vlab-gateway.mjs';
import {sharedProjects} from '../../lab/realtime-direct-tools/openclaw/project.mjs';

const {VOICE_LAB_NAME:name,VOICE_LAB_SESSION:sessionKey} = process.env;
if (!process.env.VOICE_LAB_EXPECTED_HOST || hostname()!==process.env.VOICE_LAB_EXPECTED_HOST ||
    !/^voice-d-[a-z0-9-]{1,18}$/u.test(name) ||
    process.env.VOICE_WORKSPACE_SOCKET || !sessionKey?.startsWith('agent:makaron:explicit:vlab-dev-'+name+'-') ||
    !process.env.GPT_LIVE_H5_ACCESS_TOKEN || !process.env.GPT_LIVE_H5_PUBLIC_ORIGIN || !process.env.VOICE_LESSONS_DIR ||
    process.env.VOICE_DEFAULT_MODEL!=='ultra' || process.env.VOICE_ULTRA!=='1' ||
    process.env.VOICE_ENTRIES_FILE || process.env.VOICE_FEISHU_LOGIN_FILE || process.env.VOICE_DEVICES_FILE || process.env.VOICE_CLI_SOCKET)
  throw Error('Missing isolated VLab entry');
const projects=sharedProjects({dir:'/run/'+name+'-web/widgets',work:'/run/'+name+'-web/work',project:'projects/'+name,
  assets:join(process.env.STATE_DIRECTORY,'project-device/assets')});
const preview=await readFile(join(process.env.CREDENTIALS_DIRECTORY,'hints.json'),'utf8')
  .then(JSON.parse).catch(()=>undefined);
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
await startVoicePhone({modelStandby,connectCandidate:options=>
  labGateway({...options,sessionKey,projects,lookups:true,library:true,preview,
    canvas:nativeCanvas,
    leaseSocket:'/run/'+name+'-lease/lease.sock'})});
