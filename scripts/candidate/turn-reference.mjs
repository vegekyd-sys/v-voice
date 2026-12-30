// Extra control for a lab pair with a fixed synthetic opening answer.
// An identical source does not guarantee identical speech at the mic
// trigger. Check decoded, post-gain speaker samples before the intervention.
// No fitting or shifting of the actual trigger or of the score.
const WINDOW_MS=1000, MARGIN_MS=100, VOICE=10**(-50/20);

function prefix({rate,samples,times,at}) {
  if (!Number.isInteger(rate) || rate<8000 || rate>192000 || rate%50 ||
      !(samples instanceof Int16Array) || !Array.isArray(times) ||
      samples.length!==times.length*rate/50 || !Number.isFinite(at))
    throw Error('Expected one timestamp per rendered 20 ms PCM16 block');
  // Robust to a late callback on either side. Require evidence of
  // continuous playout callbacks: never fill a missing interval.
  const origins=[];
  let last=-Infinity;
  for (const [i,t] of times.entries()) {
    if (!Number.isFinite(t) || t<last) throw Error('Invalid speaker timestamps');
    if (t>at-WINDOW_MS && t<=at) {
      if (last>at-WINDOW_MS && t-last>100) return;
      origins.push(t-(i+1)*20);
    }
    last=t;
  }
  if (origins.length<45 || origins.length>55) return;
  origins.sort((a,b)=>a-b);
  const base=origins[Math.floor(origins.length/2)];
  const start=Math.round((at-base-WINDOW_MS)*rate/1000);
  if (start<0 || start+rate>samples.length) return;
  // Common 8 kHz grid for the correlation only. Both real device
  // clocks and the original audio remain untouched.
  const x=new Float64Array(8*WINDOW_MS);
  for (let i=0,j=start;i<x.length;i++) {
    const end=start+Math.floor((i+1)*rate/8000);
    const n=end-j;
    let sum=0;
    while (j<end) sum+=samples[j++];
    x[i]=sum/n/32768;
  }
  return x;
}

export function compareRenderedPrefix(a,b) {
  const x=prefix(a),y=prefix(b);
  const miss=reason=>({comparable:false,matched:false,reason});
  if (!x || !y) return miss('missing-clock');
  const m=MARGIN_MS*8, n=x.length-2*m;
  let xx=0,yy=0;
  for (let i=0;i<n;i++) { xx+=x[i+m]**2; yy+=y[i+m]**2; }
  if (Math.min(xx,yy)<n*VOICE**2) return miss('quiet');
  let lag=0,correlation=-1;
  for (let offset=-m;offset<=m;offset++) {
    let xy=0,power=0;
    for(let i=m;i<m+n;i++) {
      const s=y[i+offset];
      xy+=x[i]*s;
      power+=s*s;
    }
    if (power<n*VOICE**2)continue;
    const v=xy/Math.sqrt(xx*power);
    if (v>correlation){correlation=v;lag=offset;}
  }
  const gainDb=10*Math.log10(yy/xx);
  const offsetMs=lag/8;
  const matched=correlation>=.90 && Math.abs(offsetMs)<=60 && Math.abs(gainDb)<=3;
  return {comparable:true,matched,offsetMs,correlation,gainDb};
}
