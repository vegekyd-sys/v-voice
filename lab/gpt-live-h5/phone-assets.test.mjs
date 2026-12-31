import test from 'node:test';
import assert from 'node:assert/strict';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {phoneAssets} from './phone-assets.mjs';

const bundle='/app-bundle.mjs';
const source=Buffer.from('export default 1;\n'.repeat(500));

test('only reviewed static paths can be encoded',async()=>{
  const encode=phoneAssets();
  for (const path of ['/','/index.html','/api/status','/api/log','/private/app-bundle.mjs','/assets/opus-0.1.1/other']) {
    assert.deepEqual(await encode(path,source,'br'), {headers:{},body:source});
  }
});
test('negotiate br or gzip without changing unsupported clients', async()=>{
  const encode=phoneAssets();
  for (const [header,expected] of [
    [undefined,null],['identity',null],['zstd, br;q=0',null],
    ['br;q=0, gzip;q=0, *',null],['br;q=bad, gzip;q=2, *',null],
    ['identity;q=1, br;q=0.2',null],['gzip, BR','br'],
    ['gzip, br;q=0.930','gzip'],['*;q=0.1, br;q=0','gzip'],
  ]) {
    const {headers,body}=await encode(bundle,source,header);
    assert.equal(headers.vary,'Accept-Encoding');
    assert.equal(headers['content-encoding']??null,expected);
    if (!expected) assert.equal(body,source);
    else {
      assert.ok(body.length<source.length);
      assert.deepEqual((expected==='br'?brotliDecompressSync:gunzipSync)(body),source);
    }
  }
});
test('share work for identical contents, never serve stale bytes',async()=>{
  const encode=phoneAssets();
  const [a,b]=await Promise.all([source,Buffer.from(source)].map(bytes=>encode(bundle,bytes,'br')));
  assert.equal(a.body,b.body);
  const changed=Buffer.from('new version');
  const c=await encode(bundle,changed,'br');
  assert.deepEqual(brotliDecompressSync(c.body),changed);
});
