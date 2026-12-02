// The speaker reference and microphone samples stay on this device.
importScripts('./assets/tv-aec/webrtcaec3-0.3.0.js');
WebRtcAec3().then(module => {
  const filter = new module.AEC3(32000, 1, 1);
  const format = {sampleRateIn:24000, sampleRateOut:24000};
  self.onmessage = ({data}) => {
    if (data.type === 'render') {
      filter.analyze([new Float32Array(data.buffer)], {sampleRateIn:data.sampleRate});
      return;
    }
    const samples = new Int16Array(data.buffer);
    const input = Float32Array.from(samples, value => value / 32768);
    const output = new Float32Array(filter.processSize([input], format));
    filter.process([output], [input], format);
    if (output.length !== samples.length) throw Error('Invalid microphone frame size');
    for (let i = 0; i < samples.length; i++)
      samples[i] = Math.round(Math.max(-1, Math.min(1, output[i])) * (output[i] < 0 ? 32768 : 32767));
    postMessage({type:'capture', sequence:data.sequence, buffer:samples.buffer}, [samples.buffer]);
  };
  postMessage({type:'ready'});
}).catch(() => postMessage({type:'unavailable'}));
