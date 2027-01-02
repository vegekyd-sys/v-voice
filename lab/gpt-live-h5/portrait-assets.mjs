// A release pins declarative performance data and browser assets together.
// There is no server-side plugin, URL, directory listing or request-time file IO.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {gzipSync,brotliDecompressSync,gunzipSync} from 'node:zlib';
import {pieceSize} from './room/transfer.mjs';

export const glimmerRelease = 'd866dc6fdb19cdecb23ca833fb2397cc0631307f5ac8039c3baebca8de5b37bb';
export const portraitPrefix = '/api/glimmer/';
export const roomNames=Object.freeze([
  'room.mjs','room.css','portal.mjs','still.webp','near.webp','wide.webp','horizon.webp',
  'face.br','body.br','voice.br','outfit.br','dawn.webp','iris.webp','speech.mjs',
]);
const roomPaths=new Set(roomNames.map(name=>portraitPrefix+name));
export const isRoomResource=path=>roomPaths.has(path);
const mime={mjs:'text/javascript; charset=utf-8',webp:'image/webp',bin:'application/octet-stream',css:'text/css; charset=utf-8'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

export async function loadPortrait(directory=join('/var/lib/v-voice-glimmer',glimmerRelease),digest=glimmerRelease) {
  const manifest=await readFile(join(directory,'manifest.json'));
  if(hash(manifest)!==digest)throw Error('Room manifest mismatch');
  const ledger=JSON.parse(manifest);
  const readChecked=async name=>{
    const bytes=await readFile(join(directory,name));
    if(hash(bytes)!==ledger[name])throw Error('Room resource mismatch');
    return bytes;
  };
  const profile=JSON.parse(await readChecked('profile.json'));
  if(profile?.format!==1||!profile.readings||!profile.body?.words||!profile.expression?.question?.look||
     !profile.expression.question.gesture||!profile.expression.spaceQuestions||profile.frames?.length!==2)
    throw Error('Room profile mismatch');
  // Native WebKit receives the decoded body. Pin those bytes, including
  // resumable fragments, without sending the private directory or profile.
  const assets=new Map(),nativeFiles={};
  for(const name of roomNames){
    const bytes=await readChecked(name);
    const type=name.split('.').pop();
    const encoding=type==='br'?'br':type==='webp'?null:'gzip';
    const body=encoding==='gzip'?gzipSync(bytes,{level:7}):bytes;
    // Prepare the authenticated recovery path once, never decompress
    // a multi-megabyte packet synchronously on the active phone call.
    let pieces,fallback;
    const description=nativeFiles[name]={length:bytes.length,sha256:hash(bytes)};
    if(type==='br'){
      const source=brotliDecompressSync(bytes);
      pieces=[];
      Object.assign(description,{length:source.length,sha256:hash(source),pieces:[]});
      for(let at=0;at<source.length;at+=pieceSize){
        const part=source.subarray(at,at+pieceSize);
        description.pieces.push(hash(part));
        pieces.push(gzipSync(part,{level:2}));
      }
      fallback=gzipSync(source,{level:2});
    }
    assets.set(portraitPrefix+name,{body,pieces,fallback,headers:{
      'Content-Type':type==='br'?mime.bin:mime[type],'Content-Length':body.length,
      'Cache-Control':'private, no-store, no-transform','Vary':'Accept-Encoding',
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
      ...(encoding?{'Content-Encoding':encoding}:{}),
    }});
  }
  return Object.assign(serve,{portal:true,profile,digest,nativeFiles});
  function serve(res,pathname,accept='',piece=null) {
    const asset = assets.get(pathname);
    if (!asset) { res.writeHead(404,{'Cache-Control':'no-store'}); res.end(); return; }
    const supports=encoding=>accept.split(',').some(part=>part.trim()===encoding);
    if(piece===null&&asset.headers['Content-Encoding']==='gzip'&&!supports('gzip')){
      const body=gunzipSync(asset.body);
      const headers={...asset.headers,'Content-Length':body.length};
      delete headers['Content-Encoding'];
      res.writeHead(200,headers);res.end(body);return;
    }
    if(piece!==null||asset.pieces&&!supports('br')){
      if(!asset.pieces||piece!==null&&(!/^(0|[1-9][0-9]?)$/u.test(piece)||!asset.pieces[Number(piece)])){
        res.writeHead(404,{'Cache-Control':'no-store'});res.end();return;
      }
      const packed=piece===null?asset.fallback:asset.pieces[Number(piece)];
      const bytes=supports('gzip')?packed:gunzipSync(packed);
      const headers={...asset.headers,'Content-Length':bytes.length};
      if(piece!==null)headers['X-Room-Offset']=String(Number(piece)*pieceSize);
      if(supports('gzip'))headers['Content-Encoding']='gzip';
      else delete headers['Content-Encoding'];
      res.writeHead(200,headers);res.end(bytes);return;
    }
    res.writeHead(200,asset.headers); res.end(asset.body);
  }
}
