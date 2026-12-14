// Generate a single standalone, offline test page. Serve it on loopback or open it
// as a local secure context. No microphone, credentials, provider calls or playback.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {modelTraits} from '../../lab/realtime-direct-tools/capabilities.mjs';

if (!process.argv[2]) throw Error('Usage: node scripts/candidate/turn-worklet.mjs BASE_CHECKOUT > index.html');
const programs = await Promise.all([process.argv[2], resolve(import.meta.dirname, '../..')].map(async dir => {
  const {relayWorkletSource} = await import(pathToFileURL(resolve(dir, 'lab/gpt-live-h5/relay-audio.mjs')));
  return relayWorkletSource() + `
// Send the same message envelopes to both actual processors at exact render quanta.
// Cross-thread postMessage scheduling is undefined during an offline render.
class MeasuredSpeaker extends Speaker {
 constructor(options) {
   super(options);
   this.plan=options.processorOptions.plan;
 }
 process(inputs,outputs,parameters) {
   while(this.plan.length && currentFrame>=this.plan[0][0]*sampleRate/1000) {
     const [,ms,n]=this.plan.shift();
     for(let i=0;i<n;i++)this.port.onmessage({data:{epoch:0,type:'audio',buffer:new Int16Array(24*ms).fill(6000).buffer}});
     if(this.plan.length===0)this.port.onmessage({data:{epoch:0,type:'done'}});
   }
   return super.process(inputs,outputs,parameters);
 }
}
registerProcessor('measured-speaker',MeasuredSpeaker);`;
}));
const cases = [
  ['ultra', 'Ultra', 120, 375, 3, 1018, true],
  ['gpt-live-11', 'GPT 1.1', 320, 20, 48, 820, true],
  ['seedrealtime', 'Seed', 120, 500, 4, 1780, true],
  ['ultra', 'Ultra', 120, 500, 2, 1018, false],
  ['seedrealtime', 'Seed', 120, 500, 3, 1508, false],
  ['ultra', 'Ultra', 120, 375, 2, 830, false],
  ['gpt-live-11', 'GPT 1.1', 320, 20, 32, 820, false],
  ['seedrealtime', 'Seed', 120, 341, 2, 750, false],
].map(([model, name, prefillMs, ms, n, gap, fast]) => ({
  name, ms, n, gap, fast, prefillMs, burstStartMs: modelTraits(model).burstStartMs,
}));

async function measure(source, {ms, n, gap, prefillMs, burstStartMs}) {
  const ctx = new OfflineAudioContext(1, 48000*3, 48000);
  const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  const node = new AudioWorkletNode(ctx, 'measured-speaker', {
    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
    processorOptions: {plan: [[0, ms, n], [gap, 200, 1]], prefillMs, burstStartMs,
      prefillGrowMs: prefillMs===320 ? 120 : 0, prefillMaxMs: prefillMs===320 ? 680 : prefillMs},
  });
  node.connect(ctx.destination);
  const out = (await ctx.startRendering()).getChannelData(0);
  const first = out.findIndex(x => x>0);
  if (first < 0) throw Error('未检测到音频');
  const count = (ms*n+200)*48;
  const missing = count-out.slice(first, first+count).reduce((sum,x) => sum+Number(x>0), 0);
  return {at: first/48, missing};
}

async function run() {
  const button = document.querySelector('button');
  const body = document.querySelector('tbody');
  const status = document.querySelector('#status');
  button.disabled = true;
  body.replaceChildren();
  status.textContent = '正在渲染…';
  try {
    let ok = true;
    for (const plan of cases) {
      const a = await measure(programs[0],plan), b = await measure(programs[1],plan);
      const row = body.insertRow();
      for (const value of [plan.name, plan.ms*plan.n+' ms',plan.gap+' ms',a.at.toFixed(1)+' ms',
          b.at.toFixed(1)+' ms',(b.missing/48).toFixed(1)+' ms']) row.insertCell().textContent = value;
      ok &&= (plan.fast ? b.at<a.at : b.at===a.at) && a.missing===0 && b.missing===0;
    }
    status.innerHTML = ok ? '<strong>三组提前起播，五组保留原有缓冲。八组均连续播放。</strong>' : '结果需复核';
  } catch (e) { status.textContent = e.message; } finally { button.disabled = false; }
}
const inline = value => JSON.stringify(value).replaceAll('<', '\\u003c');
console.log(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>V Voice · 起播对照</title><style>
body{font:16px/1.6 system-ui;color:#192923;margin:8vw auto;padding:0 6vw;max-width:780px;background:#f9fbf9}
header{color:#287255;font-weight:700}h1{font-size:30px;line-height:1.35}p{color:#495f57}button{background:#185b46;color:white;border:0;padding:12px 20px;border-radius:9px;font:inherit;cursor:pointer}table{width:100%;border-collapse:collapse;margin:20px 0}td,th{padding:14px 4px;text-align:right;font-variant-numeric:tabular-nums;border-bottom:1px solid #ccd9d4}td:first-child,th:first-child{text-align:left}small{color:#547163}strong{color:#176548}@media(max-width:460px){table{font-size:11px}td,th{padding:11px 2px}}
</style><header>V VOICE　/　AudioWorklet</header><h1>开口能提前多少？</h1>
<p>同一批合成音频，测量入队到首个有效采样的时间。前三组测试提前起播，后五组测试缓存不足时能否保持连续播放。</p><button>运行对照</button>
<table><thead><tr><th>模型</th><th>已排队</th><th>下一批</th><th>旧版</th><th>候选</th><th>断音时长</th></tr></thead><tbody></tbody></table>
<div id="status">等待运行</div><p><small>48 kHz 离线渲染 · 断音按候选版连续播放区间内的静音样本计算<br>合成 PCM · 不拨号 · 不使用麦克风<br>不包含模型生成、真实网络传输或扬声器延迟。</small></p>
<script>
const programs = ${inline(programs)};
const cases = ${inline(cases)};
${measure.toString()}
document.querySelector('button').onclick = ${run.toString()};
</script></html>`);
