import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
export const portraitPrefix = '/api/glimmer/';
const fixed = new Set(['scene.mjs','speech.mjs','motion.bin','wardrobe.bin','portrait.bin','arc.bin',
  'articulation.bin','expressions.bin','silver.bin','seat.bin','figure.bin','gestures.bin','dawn.bin','iris.bin',
  'dawn.webp','iris.webp','atelier.webp','back.webp','cover.webp']);
const interfaceFiles = new Map([['presentation.mjs','glimmer-client.mjs'],['presentation.css','glimmer.css']]);
const mime = {mjs:'text/javascript; charset=utf-8',webp:'image/webp',bin:'application/octet-stream',css:'text/css; charset=utf-8'};
export function ownerPortrait(binding) {
  return binding?.id === 'tianyi' && binding.permissionProfile === 'personal-tianyi' && !binding.cliManaged;
}
// Read and hash once at launch. Requests can only name these immutable bytes.
// No directory server and no public module preload of the private likeness.
export async function loadPortrait(directory, manifestSha256) {
  if (!directory) return;
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const manifest = await readFile(join(directory,'assets.json'));
  if (hash(manifest) !== manifestSha256) throw Error('Portrait manifest mismatch');
  const files = JSON.parse(manifest);
  const assets = new Map();
  for (const name of [...fixed, ...interfaceFiles.keys()]) {
    const type = name.split('.').pop();
    const page = interfaceFiles.get(name);
    const bytes = await readFile(page ? join(here,page) : join(directory,name));
    if (!page && hash(bytes) !== files[name]) throw Error('Portrait resource mismatch: '+name);
    const gz = type === 'bin' || type === 'mjs' || type === 'css';
    const body = gz && type !== 'bin' ? gzipSync(bytes,{level:7}) : bytes;
    assets.set(portraitPrefix+name, {body,headers:{
      'Content-Type':mime[type], 'Content-Length':body.length,
      'Cache-Control':'private, no-store, no-transform',
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
      ...(gz ? {'Content-Encoding':'gzip'} : {}),
    }});
  }
  return function serve(res,pathname) {
    const asset = assets.get(pathname);
    if (!asset) { res.writeHead(404,{'Cache-Control':'no-store'}); res.end(); return; }
    res.writeHead(200,asset.headers); res.end(asset.body);
  };
}
