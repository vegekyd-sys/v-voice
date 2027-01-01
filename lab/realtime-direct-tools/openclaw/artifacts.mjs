// Admission to the sandboxed player only. Commands run in OpenClaw.
import {constants} from 'node:fs';
import {open,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const limit=24*1024*1024;
function detect(b) {
  if (b.length<32 || b.length>limit) return;
  if (b.toString('ascii',0,3)==='ID3' || b[0]===255 && (b[1]&0xfe)===0xfa) return 'mp3';
  if (b.toString('ascii',0,4)==='OggS') return 'ogg';
  if (b.toString('ascii',0,4)==='RIFF') {
    const kind=b.toString('ascii',8,12);
    if (kind==='WAVE') return 'wav';
    if (kind==='WEBP') return 'webp';
  }
  if (b.readUInt32BE(0)===0x89504e47 && b.readUInt32BE(4)===0x0d0a1a0a) return 'png';
  if (b[0]===255 && b[1]===216 && b[2]===255) return 'jpg';
  if (b.toString('ascii',4,8)==='ftyp') return b.toString('ascii',8,11)==='M4A'?'m4a':'mp4';
}

// Snapshot a regular, bounded media file from the read-only work mount.
// Existing saved revisions keep their content id after edits or redial.
export async function importArtifact(dir,work,name) {
  if (!work || !name || /[\\/\0]/u.test(name)) throw Error('Invalid file');
  const file=await open(join(work,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const info=await file.stat();
    if (!info.isFile() || info.nlink!==1 || info.size>limit) throw Error('Invalid file');
    const {buffer,bytesRead}=await file.read(Buffer.alloc(info.size+1),0,info.size+1,0);
    if (bytesRead!==info.size || (await file.stat()).ctimeMs!==info.ctimeMs) throw Error('Unstable file');
    return storeArtifact(dir,buffer.subarray(0,bytesRead));
  } finally {await file.close();}
}

async function storeArtifact(dir,bytes) {
  const ext=detect(bytes);
  if (!ext) throw Error('Unsupported media');
  const id=createHash('sha256').update(bytes).digest('hex').slice(0,32)+'.'+ext;
  await mkdir(dir,{recursive:true,mode:0o700});
  const file=join(dir,'.'+randomUUID());
  try {
    await writeFile(file,bytes,{mode:0o600,flag:'wx'});
    await rename(file,join(dir,id));
  } finally {await rm(file,{force:true});}
  return id;
}
