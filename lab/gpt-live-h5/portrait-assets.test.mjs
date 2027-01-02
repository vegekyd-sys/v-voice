import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {brotliCompressSync,gunzipSync} from 'node:zlib';
import {loadPortrait,roomNames,portraitPrefix} from './portrait-assets.mjs';
import {pieceSize} from './room/transfer.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const profile={format:1,readings:{},body:{words:{}},frames:[{},{}],
  expression:{question:{look:{},gesture:{}},spaceQuestions:{}}};
async function pack(t){
  const dir=await mkdtemp(join(tmpdir(),'voice-room-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=Buffer.concat([Buffer.alloc(pieceSize,7),Buffer.from('last-piece')]);
  const compressed=brotliCompressSync(source);
  const ledger={};
  for(const name of [...roomNames,'profile.json']){
    const body=name.endsWith('.br')?compressed:name==='profile.json'?JSON.stringify(profile):name;
    ledger[name]=hash(body);
    await writeFile(join(dir,name),body);
  }
  const manifest=JSON.stringify(ledger);
  await writeFile(join(dir,'manifest.json'),manifest);
  return {dir,digest:hash(manifest),source,compressed};
}
function get(serve,name,accept='',piece=null){
  const reply={};
  serve({writeHead(status,headers){Object.assign(reply,{status,headers});},
    end(bytes){reply.bytes=bytes;}},portraitPrefix+name,accept,piece);
  return reply;
}

test('room startup rejects an unpinned, incomplete or changed release',async t=>{
  const {dir,digest}=await pack(t);
  await assert.rejects(loadPortrait(dir),/manifest mismatch/);
  await writeFile(join(dir,'room.mjs'),'changed');
  await assert.rejects(loadPortrait(dir,digest),/resource mismatch/);
  await writeFile(join(dir,'room.mjs'),'room.mjs');
  await writeFile(join(dir,'profile.json'),'{}');
  await assert.rejects(loadPortrait(dir,digest),/resource mismatch/);
  await rm(join(dir,'profile.json'));
  await assert.rejects(loadPortrait(dir,digest),{code:'ENOENT'});
});

test('only the approved browser bytes are served, including authenticated recovery chunks',async t=>{
  const {dir,digest,source,compressed}=await pack(t);
  const serve=await loadPortrait(dir,digest);
  assert.deepEqual(Object.keys(serve.nativeFiles).sort(),[...roomNames].sort());
  for(const name of roomNames){
    const file=serve.nativeFiles[name];
    assert.equal(file.sha256.length,64);
    assert.ok(file.length>0);
    if(name.endsWith('.br')){
      const body=get(serve,name,'').bytes;
      assert.equal(file.length,body.length);
      assert.equal(createHash('sha256').update(body).digest('hex'),file.sha256);
      assert.deepEqual(file.pieces,Array.from({length:Math.ceil(body.length/pieceSize)},(_,i)=>
        createHash('sha256').update(body.subarray(i*pieceSize,(i+1)*pieceSize)).digest('hex')));
    }
  }
  await writeFile(join(dir,'room.mjs'),'changed');
  assert.equal(get(serve,'room.mjs').bytes.toString(),'room.mjs');
  assert.equal(gunzipSync(get(serve,'room.css','gzip').bytes).toString(),'room.css');
  for(const n of ['manifest.json','profile.json','../profile.json','studio-events.mjs','scene.mjs']){
    assert.equal(get(serve,n).status,404);
  }
  for(const n of roomNames){
    const r=get(serve,n,'gzip, br');
    assert.equal(r.status,200);
    assert.match(r.headers['Cache-Control'],/private, no-store/);
    assert.equal(r.headers['Cross-Origin-Resource-Policy'],'same-origin');
  }
  assert.deepEqual(get(serve,'face.br','br').bytes,compressed);
  assert.deepEqual(gunzipSync(get(serve,'body.br','gzip').bytes),source);
  assert.deepEqual(get(serve,'voice.br').bytes,source);
  const chunk=get(serve,'outfit.br','br, gzip','1');
  assert.equal(chunk.headers['X-Room-Offset'],String(pieceSize));
  assert.deepEqual(gunzipSync(chunk.bytes),source.subarray(pieceSize));
  for(const piece of ['','-1','2','00','1e0'])assert.equal(get(serve,'voice.br','br',piece).status,404);
  assert.equal(get(serve,'room.css','gzip','0').status,404);
});
