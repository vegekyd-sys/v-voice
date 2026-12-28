import {createMicDecoder} from './opus-downlink.mjs';

// Seed 3 returns a separate mono Ogg Opus stream for each flush. Pages can
// straddle JSON events. The provider emits complete packets within a page.
// RFC 7845 granules and pre-skip count 48 kHz samples, i.e. exactly the
// number of bytes in the corresponding mono 24 kHz signed PCM.
export function seed3OpusSink(onPcm) {
  let rest = Buffer.alloc(0), decoder, serial, sequence = 0, skip, position = 0;
  let ended = false, emitted = false;
  function page(header, sizes, data) {
    const flags = header[5], granule = Number(header.readBigUInt64LE(6));
    const number = header.readUInt32LE(18);
    serial ??= header.readUInt32LE(14);
    if (ended || flags & ~6 || flags & 2 && number !== 0 ||
        header.readUInt32LE(14) !== serial || number !== sequence++ || sizes.at(-1) === 255) {
      throw Error('Invalid Seed3 Opus sequence');
    }
    if (number === 0) {
      if (flags !== 2 || data.length !== 19 || data.toString('ascii',0,8) !== 'OpusHead' ||
          data[8] !== 1 || data[9] !== 1 || data.readInt16LE(16) !== 0 || data[18] !== 0) {
        throw Error('Unsupported Seed3 Opus head');
      }
      skip = data.readUInt16LE(10);
      return;
    }
    if (number === 1) {
      if (flags || data.toString('ascii',0,8) !== 'OpusTags') throw Error('Missing Seed3 Opus tags');
      return;
    }
    const frames = [];
    let start = 0, end = 0;
    for (const size of sizes) {
      end += size;
      if (size === 255) continue;
      if (end <= start || end - start > 1275) throw Error('Invalid Seed3 Opus packet');
      decoder ??= createMicDecoder();
      frames.push(decoder.decode(data.toString('base64',start,end)));
      start = end;
    }
    const pcm = Buffer.concat(frames);
    ended = Boolean(flags & 4);
    if (!pcm.length || granule < position || granule > position + pcm.length ||
        (!ended && granule !== position + pcm.length)) throw Error('Invalid Seed3 Opus duration');
    const keep = pcm.subarray(2 * Math.ceil(Math.max(skip - position, 0) / 2), 2 * Math.floor((granule-position) / 2));
    position = granule;
    return keep;
  }
  // A packet boundary alone is insufficient. Require the last Ogg page,
  // its final granule and no partial data from a subsequent page.
  const complete = () => emitted && ended && !rest.length;
  return {
    complete,
    write(audio) {
      if (typeof audio !== 'string') throw Error('Seed3 missing audio');
      const bytes = Buffer.concat([rest, Buffer.from(audio,'base64')]);
      const parts = [];
      let at = 0;
      while (at + 27 <= bytes.length) {
        const header = bytes.subarray(at, at+27);
        if (header.toString('ascii',0,4) !== 'OggS' || header[4] !== 0) throw Error('Invalid Seed3 Opus page');
        const body = at + 27 + header[26];
        if (body > bytes.length) break;
        const sizes = bytes.subarray(at+27,body);
        const end = body + sizes.reduce((sum,n) => sum+n, 0);
        if (end > bytes.length) break;
        const part = page(header,sizes,bytes.subarray(body,end));
        if (part?.length) parts.push(part);
        at = end;
      }
      rest = bytes.subarray(at);
      if (parts.length) { emitted = true; onPcm(Buffer.concat(parts)); }
    },
    finish() {
      if (!complete()) throw Error('Seed3 incomplete Opus');
    },
    close() { decoder?.close(); decoder = null; },
  };
}
