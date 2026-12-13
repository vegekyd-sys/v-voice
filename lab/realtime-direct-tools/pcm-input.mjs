// PCM16LE microphone input. The two transports use different sample positions:
// keep those exact phases, even when a packet ends in the middle of a group.
// DataView supports unaligned slices and makes byte order explicit.
const samples = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);

// Pack two PCM16 samples into one LE write. Mask the low half so a negative
// first sample cannot sign-extend into the second. Rounding ties goes up
// (including negative ties), exactly as Math.round does for these sums.
const pair = (first, second) => (first & 0xffff) | (second << 16);
const midpoint = (a, b) => (a + b + 1) >> 1;

export class Pcm24To16Resampler {
  #tail = null;

  push(audio) {
    if (!Buffer.isBuffer(audio) || audio.length % 2) throw Error('Seeduplex input must be PCM16LE');
    if (this.#tail) audio = Buffer.concat([this.#tail, audio]);
    const groups = Math.floor(audio.length / 6);
    this.#tail = audio.length % 6 ? Buffer.from(audio.subarray(groups * 6)) : null;
    const result = Buffer.allocUnsafe(groups * 4);
    const src = samples(audio), dst = samples(result);
    for (let i = 0, j = 0; i < groups * 6; i += 6, j += 4) {
      const first = src.getInt16(i, true);
      const next = midpoint(src.getInt16(i + 2, true), src.getInt16(i + 4, true));
      dst.setUint32(j, pair(first, next), true);
    }
    return result;
  }
}

export class PcmResampler {
  constructor(from, to) {
    if (![16000,24000,48000].includes(from) || ![24000,48000].includes(to)) throw Error('不支持的采样率');
    Object.assign(this, {from, to, seen:0, made:0, last:null});
  }

  push(bytes) {
    if (bytes.length % 2) throw Error('PCM 帧不完整');
    if (this.from === this.to || !bytes.length) return bytes;
    const src = samples(bytes);
    const offset = this.last === null ? 2 : 0;
    let left = this.last ?? src.getInt16(0, true);
    const ratio = this.to / this.from;
    // One allocation for the whole output. In particular, no growing array or
    // division per sample for the 24 kHz -> 48 kHz relay path.
    const end = Math.ceil((this.seen + bytes.length / 2 - 1) * this.to / this.from);
    const result = Buffer.allocUnsafe((end - this.made) * 2), dst = samples(result);
    const length = bytes.length;
    if (ratio === 2) {
      for (let i = offset, j = 0; i < length; i += 2, j += 4) {
        const right = src.getInt16(i, true);
        dst.setUint32(j, pair(left, midpoint(left, right)), true);
        left = right;
      }
    } else if (ratio === 3) {
      for (let i = offset, j = 0; i < length; i += 2, j += 6) {
        const right = src.getInt16(i, true);
        dst.setUint32(j, pair(left, Math.round((left * 2 + right) / 3)), true);
        dst.setInt16(j + 4, Math.round((left + right * 2) / 3), true);
        left = right;
      }
    } else {
      // Other supported ratios retain the fractional phase across packets.
      for (let n = this.made; n < end; n++) {
        const num = n * this.from, i = (Math.floor(num / this.to) - this.seen) * 2;
        const fraction = (num % this.to) / this.to;
        const a = i < 0 ? this.last : src.getInt16(i, true);
        const b = src.getInt16(i + 2, true);
        dst.setInt16((n - this.made) * 2, Math.round(a * (1 - fraction) + b * fraction), true);
      }
    }
    this.made = end;
    this.seen += bytes.length / 2;
    this.last = src.getInt16(bytes.length - 2, true);
    return result;
  }
}
