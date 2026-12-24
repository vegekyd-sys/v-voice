// Installed in an isolated loopback browser by ultra-h5-replay. The original
// getUserMedia never runs. Observe the actual speaker worklet, downstream of
// Opus decoding, clearing, queuing and resampling. Do not replay old V audio.
export function installAudioTap({decodedMic=false, micLeadMs}={}) {
  const now = () => Math.round(performance.timeOrigin + performance.now());
  const events = [], references = [], samples = [], stamps = [];
  let mic, outputRate, currentId, playing = false, sounded = 0, ended = 0;
  const record = (type, data) => events.push({ms: now(), type, ...data});
  const encode = bytes => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(s);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const ac = new AudioContext({sampleRate: 48000});
    const device = ac.createMediaStreamDestination();
    await ac.resume();
    mic = {ac, device};
    return device.stream;
  };
  // A mic16 recording has already passed through the phone codec. For
  // diagnosis only, pace it with the H5 binary fallback. [a,b,b] at
  // 24 kHz becomes [a,b] in Pcm24To16Resampler, with no rounding error.
  let original, sent=0, packets=0, first, last, gaps=0, primed=0;
  let pairedVoiceProbe;
  window.WebSocket = class extends WebSocket {
    send(data) {
      if (!decodedMic || typeof data==='string') return super.send(data);
      if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength%6 || data.byteLength>24000)
        throw Error('Unexpected binary microphone frame');
      const frame=new Int16Array(data.byteLength/2);
      const t=now(), duration=frame.length/24;
      if (micLeadMs!==undefined && duration!==20) throw Error('Unexpected microphone frame duration');
      if (original && primed===micLeadMs) original.begin(t-duration);
      if (original && sent<original.pcm.length &&
          (micLeadMs===undefined ? t>=original.epoch+duration : primed>=micLeadMs)) {
        first??=t-duration;
        if (last!==undefined && t-last>200) gaps++;
        last=t;
        for (let j=0;j<frame.length && sent<original.pcm.length;j+=3) {
          frame[j]=original.pcm[sent++];
          frame[j+1]=frame[j+2]=original.pcm[sent++];
        }
        packets++;
      }
      primed+=duration;
      return super.send(frame.buffer);
    }
    constructor(url, ...args) {
      if (new URL(url, location.href).host !== location.host) throw Error('Not a local test socket');
      super(url, ...args);
      this.addEventListener('message', event => {
        const {data}=event;
        if (typeof data !== 'string') return;
        let e;
        try { e = JSON.parse(data); } catch { return; }
        const {type, responseId, codec} = e;
        if (type==='reservation') pairedVoiceProbe=e.pairedVoiceProbe===true;
        if (decodedMic && type==='input.codec.ready') {
          // Keep this loopback socket on its PCM uplink. No change to
          // the downlink decoder, audio clock or playback observations.
          event.stopImmediatePropagation();
          record('mic-pcm');
          return;
        }
        if (type === 'audio') {
          if (responseId === currentId) return;
          currentId = responseId;
        } else if (!['audio.done', 'audio.clear', 'input.codec.ready', 'end.after-playback'].includes(type)) return;
        record(type, {id: responseId, codec});
      });
      this.addEventListener('close', () => record('close'));
    }
  };
  window.AudioWorkletNode = class extends AudioWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== 'v-direct-speaker') return;
      outputRate = context.sampleRate;
      const post = this.port.postMessage.bind(this.port);
      this.port.postMessage = (e, ...rest) => {
        if (e.type === 'audio' && e.buffer?.byteLength) {
          if (references.at(-1)?.id !== currentId) references.push({id: currentId, ms: now(), chunks: []});
          // Copy before transfer detaches the original.
          references.at(-1).chunks.push(new Uint8Array(e.buffer.slice(0)));
        }
        return post(e, ...rest);
      };
      this.port.addEventListener('message', ({data}) => {
        if (data.type === 'playback') playing = Boolean(data.playing);
      });
      this.port.start();
      // Silent parallel sink. Leave the product's output graph untouched.
      const tap = context.createScriptProcessor(512, 1, 1);
      this.connect(tap);
      tap.connect(context.destination);
      tap.onaudioprocess = e => {
        const x = e.inputBuffer.getChannelData(0);
        let power = 0;
        for (const v of x) power += v * v;
        const time = now();
        if (power / x.length > 2e-6) sounded = time;
        samples.push(x.slice());
        stamps.push(time);
      };
    }
  };

  window.replay = {
    pairedVoiceProbe: () => pairedVoiceProbe,
    ready: () => Boolean(mic && sounded && !playing && now() - sounded > 380),
    ended: () => ended,
    feed(base64) {
      const {ac, device} = mic;
      const pcm = new Int16Array(Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer);
      const buffer = ac.createBuffer(1, pcm.length, 16000);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
      const source = ac.createBufferSource();
      source.buffer = buffer;
      source.connect(device);
      source.onended = () => { ended = now(); };
      // Greeting lengths vary. Match the number of actual zero samples
      // preceding both recordings, including the first packet boundary.
      const delay=micLeadMs===undefined ? 200 : micLeadMs-primed;
      if (delay<120 || delay>9000 || delay%20) throw Error('Cannot align microphone pre-roll');
      if (micLeadMs!==undefined) {
        if (original || pcm.length%2) throw Error('Expected one recording with complete sample pairs');
        return new Promise((resolve,reject)=>{
          const timeout=setTimeout(()=>reject(Error('No microphone pre-roll')),10000);
          original={pcm,begin(epoch){
            clearTimeout(timeout);
            source.start(ac.currentTime);
            resolve(epoch);
          }};
        });
      }
      const epoch = now() + 200;
      if (decodedMic) {
        if (pcm.length%2 || original) throw Error('Expected one recording with complete sample pairs');
        original={pcm,epoch};
      }
      source.start(ac.currentTime + 0.2);
      return epoch;
    },
    async finish(epoch) {
      // Use the browser's resampler, retaining a wall clock per 20 ms. Keep
      // silence so that two adjacent utterances cannot be spliced together.
      const frames = samples.length * 512;
      const offline = new OfflineAudioContext(1, Math.ceil(frames * 16000 / outputRate), 16000);
      const source = offline.createBufferSource();
      source.buffer = offline.createBuffer(1, frames, outputRate);
      const data = source.buffer.getChannelData(0);
      samples.forEach((x, i) => data.set(x, i * 512));
      source.connect(offline.destination);
      source.start();
      const audio = (await offline.startRendering()).getChannelData(0);
      const pcm = new Int16Array(audio.length), clock = [];
      for (let i = 0; i < audio.length; i++) {
        pcm[i] = Math.max(-32768, Math.min(32767, Math.round(audio[i] * 32767)));
        if (i % 320 === 0) clock.push(stamps[Math.min(stamps.length - 1, Math.round(i * outputRate / 16000 / 512))]);
      }
      const refs = references.filter(r => r.ms >= epoch).map(({id, ms, chunks}) => {
        const bytes = new Uint8Array(chunks.reduce((sum, x) => sum + x.length, 0));
        let cursor = 0;
        for (const part of chunks) { bytes.set(part, cursor); cursor += part.length; }
        return {id, ms, pcm: encode(bytes)};
      });
      const transport=decodedMic ? {pcm:{sent,packets,gaps,start:first-epoch,finish:last-epoch}} : {};
      return {events, refs, ended, clock, ...transport, audio: encode(new Uint8Array(pcm.buffer))};
    },
  };
}
