// Only the VLab service downloads public pictures. An account runner accepts
// bytes, never a request to read a path, fetch a URL or use its own network.
import {lookup} from 'node:dns/promises';
import {get} from 'node:https';
import {isIP} from 'node:net';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const limit=1500000, count=6;
export const wireLimit=96000+count*limit*4/3;
const picture=/!\[([^\[\]()\r\n]{0,96})\]\((https:\/\/[^\s()<>\\]{1,1800}|image:[^()\r\n\\]{1,100})\)/gu;

function publicUrl(value) {
  let u;
  try { u=new URL(value); } catch { return; }
  if (u.protocol!=='https:' || u.port || u.username || u.password || u.hash || isIP(u.hostname) ||
      !/^[a-z0-9.-]+\.[a-z]{2,63}$/u.test(u.hostname) || /\.(?:localhost|internal|local|home|corp|lan)$/u.test(u.hostname)) return;
  return u;
}

// Parse once per trust boundary. No reference images, HTML, escaped
// delimiters, data URIs, local paths or indirect attachment syntax.
export function illustrated(text) {
  if (/[<>＠@\\\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:file|data|javascript):|&#|&(?:commat|excl|lbrack|lsqb|lt);/iu.test(text)) return;
  const refs=[];
  const rest=text.replace(picture,(_,label,value)=>{refs.push(value);return '';});
  if (rest.includes('![') || refs.length>count || refs.some(x=>x.startsWith('image:')?
      !x.slice(6).trim() || /[\/:?#]/u.test(x.slice(6)) : !publicUrl(x))) return;
  return refs;
}

function extension(b) {
  if (!Buffer.isBuffer(b) || b.length<24 || b.length>limit) return;
  if (b.readUInt32BE(0)===0x89504e47 && b.readUInt32BE(4)===0x0d0a1a0a && b.toString('ascii',12,16)==='IHDR') return 'png';
  if (b.readUIntBE(0,3)===0xffd8ff && b.readUInt16BE(b.length-2)===0xffd9) return 'jpg';
  if (b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP') return 'webp';
}

export async function imageAddress(value,resolve=lookup) {
  const url=publicUrl(value);
  if (!url) throw Error('Invalid picture');
  // Pin the exact address on the TLS connection. No implicit redirects,
  // environment proxy, DNS rebinding or fallback to an unchecked AAAA.
  const answers=await resolve(url.hostname,{all:true,family:4});
  for (const {address} of answers) {
    const [a,b,c]=address.split('.').map(Number);
    if (isIP(address)!==4 || [0,10,127].includes(a) || a>=224 || a===169 && b===254 ||
        a===172 && b>=16 && b<=31 || a===192 && (b===168 || b===0 && [0,2].includes(c) || b===88 && c===99) ||
        a===100 && b>=64 && b<=127 || a===198 && ([18,19].includes(b) || b===51 && c===100) ||
        a===203 && b===0 && c===113)
      throw Error('Non-public picture');
  }
  if (!answers.length) throw Error('Missing address');
  return {url,address:answers[0].address};
}

export async function downloadPicture(value,signal) {
  const {url,address}=await imageAddress(value);
  signal.throwIfAborted();
  const response=await new Promise((resolve,reject)=>get(url,{signal,agent:false,family:4,
    headers:{accept:'image/png,image/jpeg,image/webp'},lookup:(_,opts,cb)=>cb(null,address,4)
  },resolve).on('error',reject));
  try {
    if (response.statusCode!==200 || !/^image\/(?:png|jpeg|webp)\b/iu.test(response.headers['content-type']??'') ||
        Number(response.headers['content-length'])>limit) throw Error('Not a picture');
    let bytes=0;
    const chunks=[];
    for await (const chunk of response) {
      if ((bytes+=chunk.length)>limit) throw Error('Large picture');
      chunks.push(chunk);
    }
    const data=Buffer.concat(chunks);
    if (!extension(data)) throw Error('Unsupported picture');
    return data;
  } finally { response.destroy(); }
}

// Collect all missing positions in one pass. Retain just the successful
// pictures from the last incomplete batch in this call, never after submission.
export function pictureBatch() {
  const retained=new Map();
  return async (refs,resolve,signal)=>{
    signal.throwIfAborted();
    const stop=AbortSignal.any([signal,AbortSignal.timeout(7000)]);
    const pending=new Map();
    const cancelled=Promise.withResolvers();
    stop.addEventListener('abort',()=>cancelled.resolve(null),{once:true});
    const fetchOne=async ref=>{
      if (retained.has(ref)) return retained.get(ref);
      const data=await Promise.race([resolve(ref,stop),cancelled.promise]);
      return extension(data) ? data.toString('base64') : null;
    };
    const files=await Promise.all(refs.map(ref=>{
      if (!pending.has(ref)) pending.set(ref,fetchOne(ref).catch(()=>null));
      return pending.get(ref);
    }));
    signal.throwIfAborted();
    const missing=files.flatMap((data,i)=>data?[]:[i+1]);
    retained.clear();
    if (missing.length) files.forEach((data,i)=>{if (data) retained.set(refs[i],data);});
    return {files,missing};
  };
}

// Only generated basenames in a fresh private directory. No supplied name
// becomes an argument or a file path. The CLI sees local Markdown embeds.
export async function stagePictures(dir,{body,files}) {
  if (!files?.length) return body;
  if (illustrated(body)?.length!==files.length) throw Error('Mismatched files');
  const names=[];
  for (const item of files) {
    const data=Buffer.from(item,'base64');
    const ext=extension(data);
    if (!ext || data.toString('base64')!==item) throw Error('Invalid file');
    const name='asset-'+(names.length+1)+'.'+ext;
    await writeFile(join(dir,name),data,{flag:'wx',mode:0o600});
    names.push(name);
  }
  let index=0;
  return body.replace(picture,(_,caption)=>'!['+caption+'](@./'+names[index++]+')');
}
