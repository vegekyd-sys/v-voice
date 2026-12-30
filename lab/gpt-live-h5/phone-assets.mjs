// Only fixed public code. In particular, never compress or cache the
// authenticated HTML, mixed request/response data or a caller's media here.
import {promisify} from 'node:util';
import {brotliCompress, constants, gzip} from 'node:zlib';
const br=promisify(brotliCompress), gz=promisify(gzip);
const publicFiles=new Set([
  '/app-bundle.mjs',
  '/assets/opus-0.1.1/decoder.mjs',
  '/assets/opus-0.1.1/decoder.wasm',
]);

// Prefer Brotli at equal weights. No header or no explicit support keeps
// the original body. An explicit q=0 overrides any wildcard.
function encoding(header) {
  const weights=new Map();
  for (const value of (header??'').toLowerCase().split(',')) {
    const part=/^(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/.exec(value.trim());
    const name=value.split(';',1)[0].trim();
    if (name) weights.set(name,Number(part ? part[2]??1 : 0));
  }
  const score=k=>weights.get(k)??weights.get('*')??0;
  const name=score('br')>=score('gzip')?'br':'gzip';
  return score(name)>0 && score(name)>=(weights.get('identity')??0) ? name : null;
}

// At most two compressed representations per public file per server.
// Share in-flight async work. A failed encoder cannot block a call.
export function phoneAssets() {
  const variants=new Map();
  return async function encode(path,bytes,accept) {
    if (!publicFiles.has(path)) return {headers:{},body:bytes};
    const headers={vary:'Accept-Encoding'};
    const name=encoding(accept);
    if (!name) return {headers,body:bytes};
    const key=path+':'+name;
    let slot=variants.get(key);
    if (!slot || !slot.bytes.equals(bytes)) {
      const work=name==='br' ? br(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:4}}) :
        gz(bytes,{level:4});
      slot={bytes,work};
      variants.set(key,slot);
    }
    try {
      const body=await slot.work;
      return {headers:{...headers,'content-encoding':name},body};
    } catch {
      if (variants.get(key)===slot) variants.delete(key);
      return {headers,body:bytes};
    }
  };
}
