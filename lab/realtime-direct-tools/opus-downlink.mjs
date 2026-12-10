// Self-contained speech chunks: a queued response can be discarded immediately
// on interrupt, without making the following chunk depend on its decoder state.
import OpusScript from 'opusscript';
import instantiate from 'opusscript/build/opusscript_native_wasm.js';
const FRAME = 480; // 20 ms at 24 kHz
// The decoders (web page and App) reset for every chunk and drop its first FRAME + 156 samples.
const SKIP = FRAME + 156;
// libopus at 24 kHz and 24 kbit/s VOIP (SILK or hybrid) delays its output by 154 samples, not 156:
// a primer of SKIP - 154 samples puts the chunk's first sample exactly at the decoders' cut. With 480
// every chunk came out two samples early, and its seam with the next one was a step.
export const OPUS_DOWNLINK_PRIMER = SKIP - 154;

// Each chunk starts the encoder (and the listener's decoder) afresh; the primer is what they hear
// before it and is cut away again. It is what really came before: the end of the previous chunk when
// this one continues it (`stream` unchanged), otherwise silence. It used to be a copy of the chunk's own
// onset. GPT Live passes its voice on in 20 ms pieces, so every 20 ms started from a copy of itself:
// the seams were heard as a hiss over V's voice (12/09, offline replay: 8–12 kHz log-spectral distance
// 25 dB, against 16 dB primed with what came before and 9 dB for one uninterrupted encoder).
export function createOpusDownlink() {
  const encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP);
  encoder.setBitrate(24000);
  let tail = Buffer.alloc(0), last;
  return {
    encode(pcm, stream) {
      if (pcm.length < FRAME * 2 || pcm.length > 480000 || pcm.length % 2) return null;
      encoder.encoderCTL(4028, 0); // OPUS_RESET_STATE
      const samples = pcm.length / 2, primer = OPUS_DOWNLINK_PRIMER * 2;
      const padded = Buffer.alloc(Math.ceil((SKIP + samples) / FRAME) * FRAME * 2);
      const before = stream !== undefined && stream === last ? tail : Buffer.alloc(0);
      before.copy(padded, primer - before.length);
      pcm.copy(padded, primer, 0, Math.min(pcm.length, padded.length - primer));
      const packets = [];
      for (let at = 0; at < padded.length; at += FRAME * 2) {
        packets.push(encoder.encode(padded.subarray(at, at + FRAME * 2), FRAME).toString('base64'));
      }
      last = stream;
      tail = Buffer.from(pcm.subarray(Math.max(0, pcm.length - primer)));
      return {codec:'opus24-v1', packets, samples};
    },
    close() { encoder.delete(); },
  };
}

// Use explicitly sized buffers for the byte-in-uint16 PCM binding. Validate
// the decoded duration before feeding the normal capture/admission pipeline.
let micModule;
export function createMicDecoder() {
  const module = micModule ??= instantiate();
  const codec = new module.OpusScriptHandler(24000, 1, 2048);
  const input = module._malloc(1275), output = module._malloc(2880 * 2 * 2);
  return {
    decode(packet) {
      if (typeof packet !== 'string' || !packet.length || packet.length > 1700) throw Error('麦克风语音包格式异常');
      const bytes = Buffer.from(packet, 'base64');
      if (!bytes.length) throw Error('麦克风语音包为空');
      module.HEAPU8.set(bytes, input);
      const samples = codec._decode(input, bytes.length, output);
      if (![480, 960, 1440].includes(samples)) throw Error('麦克风语音包时长异常');
      return Buffer.from(module.HEAPU16.subarray(output / 2, output / 2 + samples * 2));
    },
    close() { module.OpusScriptHandler.destroy_handler(codec); module._free(input); module._free(output); },
  };
}
