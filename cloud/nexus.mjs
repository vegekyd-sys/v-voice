// The cloud process can submit one kind of inference to a local broker.
// No provider secret, URL, transport options or account selection crosses this boundary.
import {request} from 'node:http';
import {createUltraChat} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';

import {nexusModel} from '../lab/realtime-direct-tools/cloud-wire.mjs';
export {nexusModel};
export const nexusEndpoint = 'https://api.fireworks.ai/inference/v1/chat/completions';

export function nexusRoute(env) {
  const socketPath = env.VOICE_CLOUD_NEXUS_SOCKET;
  if (!socketPath?.startsWith('/') || env.OPENROUTER_API_KEY) throw Error('Voice Cloud requires an isolated Nexus socket');
  const fetchImpl = async (url, {method, body, signal}) => {
    if (url !== nexusEndpoint || method !== 'POST') throw Error('Invalid Nexus route');
    const input = JSON.parse(body);
    delete input.provider;
    const data = JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const req = request({socketPath, method, path:'/chat',signal,
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}}, res => {
        resolve({ok:res.statusCode === 200,status:res.statusCode,body:res,text:async()=>{res.resume();return '';}});
      });
      req.on('error',reject);
      req.end(data);
    });
  };
  // createUltraChat supplies the parser only. The local broker owns authentication.
  return {model:nexusModel,effort:'low',chat:createUltraChat({
    apiKey:'broker', endpoint:nexusEndpoint, model:nexusModel, effort:'low', fetchImpl,
  })};
}
