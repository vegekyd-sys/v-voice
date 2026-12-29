// Invoke only for the independent VLab service. Not part of the production package.
import {hostname} from 'node:os';
import {join} from 'node:path';
import {createMediaAccounts} from '../../lab/realtime-direct-tools/media-accounts.mjs';
import {createVoiceMediaCli} from '../../lab/realtime-direct-tools/media-cli.mjs';
import {startVoicePhone} from '../../lab/gpt-live-h5/server.mjs';
import {labGateway} from './vlab-gateway.mjs';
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
const labMedia=process.env.VOICE_MEDIA_CLI==='1'?createVoiceMediaCli({
  accounts:createMediaAccounts(null,join(process.env.CREDENTIALS_DIRECTORY,'makaron'))
}):null;
await startVoicePhone({connectCandidate:options=>labGateway({...options,sessionKey,projects,lookups:true,
  library:'/run/'+name+'-guides/guide.sock',labMedia,leaseSocket:'/run/'+name+'-lease/lease.sock'})});
