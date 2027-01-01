// Only the server-owned, fixed private phone has this connection. The ordinary
// connection (Ultra, public, scoped actors, devices) never negotiates X.
import {isAbsolute,join} from 'node:path';
import {GatewayClient} from '../../../lib/gateway-client.mjs';
import {createLibrary,WORKSPACE_CAPS} from './tools.mjs';
import {nativeCanvas} from './canvas.mjs';
import {sharedProjects} from './project.mjs';

export function ownerWorkspace({gateway,sessionKey,workspace,state,preview,
  connect=options=>new GatewayClient(options)}) {
  if (!sessionKey?.startsWith('agent:makaron:feishu:group:') || !workspace || !isAbsolute(workspace) ||
      !state || !isAbsolute(state) || gateway.labSession) throw Error('Missing personal project binding');
  const client=connect({url:gateway.url,getToken:gateway.getToken,subscribeSessions:false,
    scopes:gateway.scopes,onHelloOk:()=>directory.warm(),caps:WORKSPACE_CAPS});
  const directory=createLibrary({client,sessionKey,preview});
  const project='projects/voice-x';
  const projects=sharedProjects({project,dir:join(workspace,project,'widgets'),work:join(workspace,project,'work'),
    assets:join(state,'voice-x','assets'),
    async writePage(path,content) {
      const receipt=await directory.request('write',{path,content});
      const result=receipt?.output;
      if (receipt?.ok!==true || !result || result.isError || result.details?.error ||
          receipt.requiresApproval || result.details?.status==='approval-pending') throw Error('Page not confirmed');
    }});
  client.start();
  return {
    projectSession:sessionKey,openLibrary:directory.openLibrary,openProject:projects.openProject,
    readProjectAsset:projects.readAsset,projectMedia:nativeCanvas(directory.request),
    get ready(){return client.ready && gateway.ready;},
    stop(){client.stop();},
    // Keep phone history, task events and explicit delegation on the
    // subscribed connection. Only direct tools need the workspace client.
    request(method,params,options) {
      if (method!=='tools.invoke') return gateway.request(method,params,options);
      if (params?.sessionKey!==sessionKey || params?.agentId!=='makaron') throw Error('Mismatched phone session');
      return client.request(method,params,options);
    },
  };
}
