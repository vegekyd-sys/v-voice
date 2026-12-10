export const LOCATION_TOOL={type:'function',name:'get_current_location',description:'仅当当前用户明确要求使用手机当前位置（例如从这里打车、查附近需要坐标的事）时，向当前通话的 iPhone 请求一次定位。找附近的店、地方和怎么去不用先调用本工具：recommend_places 的 near 写 here，show_route 不写 from，它们自己取位置。不得用于其他人或静默追踪。返回时间、精度及 WGS84 坐标；approximate=true 只适合附近搜索，不能当作已确认上车点。打车必须先核实地图坐标系、实际上车点和目的地，再报价并等用户明确确认；本工具不下单、不授予工具身份、不写长期记忆。失败/拒绝/过期必须如实解释，不用历史位置补全。',parameters:{type:'object',properties:{},required:[],additionalProperties:false}};

import {createDeviceRequests} from '../../lib/device-requests.mjs';
export const locationOperation={timeoutMS:25_000,sideEffect:false,validateArguments(args){if(!args||Object.keys(args).length)throw Error('Location takes no arguments');return {};},validateResult(value,{now}){
 const {latitude,longitude,horizontalAccuracyM,capturedAt,accuracyAuthorization,coordinateSystem,source}=value??{};
 if(![latitude,longitude,horizontalAccuracyM,capturedAt].every(Number.isFinite)||Math.abs(latitude)>90||Math.abs(longitude)>180||horizontalAccuracyM<0||horizontalAccuracyM>100_000||coordinateSystem!=='WGS84'||!['full','reduced'].includes(accuracyAuthorization)||!['core_location','web_geolocation'].includes(source)||now-capturedAt>120_000||now-capturedAt< -5000)throw Error('Invalid/stale device location');
 // The phone may answer with the position it already has, up to two minutes old (a new fix took 7–10 s, 12-09):
 // older than 10 s it is approximate, as a coarse one is (not a pickup point); it is usable until two minutes after it
 // was taken, or 30 s for a fresh one.
 return {latitude,longitude,horizontalAccuracyM,capturedAt,expiresAt:Math.max(capturedAt+30_000,Math.min(now+30_000,capturedAt+120_000)),coordinateSystem,source,accuracyAuthorization,approximate:accuracyAuthorization==='reduced'||horizontalAccuracyM>100||now-capturedAt>10_000};
}};
export function createDeviceLocation({voiceSessionId,send,now=Date.now,timeoutMS=25_000,capabilities={'location.current':{status:'prompt'}},requests:sharedRequests}){
 let last=null,pending=null;
 const requests=sharedRequests??createDeviceRequests({voiceSessionId,send,now,capabilities,operations:{'location.current':{...locationOperation,timeoutMS}}});
 return {requests,
  // One request at a time is the phone's rule (a second answers "busy"): a request made while one is on its way waits
  // for that one (call 890b35e9, 12-09: a route asked for while the places lookup was still locating failed at once).
  // Each waiter keeps its own signal: one that gives up is answered "cancelled" alone; the phone is told to stop only
  // when every waiter has.
  request(signal){
   if(!pending){
    const stop=new AbortController(),shared={waiters:0,stop};
    shared.answer=(async()=>{last=null;const receipt=await requests.request('location.current',{}, {signal:stop.signal});if(receipt.status==='ok'){last=receipt.result;return {ok:true,location:{...last},requestId:receipt.requestId,scope:'current_call',pickupConfirmed:false};}return {ok:false,reason:receipt.reason??receipt.status,status:receipt.status};})().finally(()=>{if(pending===shared)pending=null;});
    pending=shared;
   }
   const shared=pending;shared.waiters++;
   if(!signal)return shared.answer;
   if(signal.aborted){if(--shared.waiters<=0)shared.stop.abort();return Promise.resolve({ok:false,reason:'cancelled',status:'failed'});}
   return new Promise(resolve=>{
    const gone=()=>{resolve({ok:false,reason:'cancelled',status:'failed'});if(--shared.waiters<=0)shared.stop.abort();};
    signal.addEventListener('abort',gone,{once:true});
    shared.answer.then(answer=>{signal.removeEventListener('abort',gone);resolve(answer);});
   });
  },
  // The position the phone gave in this call no longer ago than maxAgeMs, for a lookup near the caller (the phone takes
  // 7–10 s for each fix: calls 890b35e9, c02a2b58). Not for anything that needs where the caller is now (a pickup).
  recent(maxAgeMs){if(!last||now()-last.capturedAt>maxAgeMs||requests.state('location.current')==='denied')return null;return {ok:true,location:{...last},scope:'current_call',pickupConfirmed:false,reused:true};},
  receive:frame=>requests.receive(frame),
  context(){if(!last||now()>last.expiresAt||requests.state('location.current')==='denied')throw Error('当前位置缺失或已过期，请重新请求手机定位');return '\n当前通话手机提供的位置（capturedAt 是定位的时间；设备报告，仅供本次任务，不默认存入长期记忆；不是已确认的上车点，不能直接下单；WGS84 不可直接冒充其他地图坐标系）：\n'+JSON.stringify(last);},
  close(){last=null;requests.close();},
 };
}
