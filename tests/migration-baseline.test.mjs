import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,existsSync} from 'node:fs';import {createHash} from 'node:crypto';
const baseline=JSON.parse(readFileSync(new URL('../docs/migration-baseline.json',import.meta.url)));
const updates=JSON.parse(readFileSync(new URL('../docs/deployed-baseline-updates.json',import.meta.url)));
const currentHashes=new Map(updates.files.map(f=>[f.path,f.sha256]));
// Deployed files since removed from the source on purpose (docs/deployed-baseline-updates.json `retired`); not packaged.
const retired=new Set((updates.retired??[]).map(f=>f.path));
// Reviewed name-only source changes; keep the deployed migration baseline intact.
const nameCorrections=new Map([
 ['lab/voice-decision-router.mjs','610ea1b6d930bf13ad0197134620f3581994f0c48e7ea9f36372d370c4ad10aa'],
 ['lab/gpt-live-h5/persona.mjs','344e69b7755e2751a5db239285607806a5b59a1fb11404a9469beef58647bf2d'],
]);
// Caption context and display receipts intentionally share the reviewed chronological presentation adapter.
// The shared selector now optionally emits a cosmetic robot head gesture.
const adapters=new Set(['lab/gpt-live-h5/avatar-decision.mjs','lab/gpt-live-h5/avatar-reactions.mjs','lab/gpt-live-h5/avatar-telemetry.mjs','lab/gpt-live-h5/microphone-session.mjs','lab/realtime-direct-tools/grok-provider.mjs','lab/gpt-live-h5/avatar-state.mjs','lab/gpt-live-h5/avatar.test.mjs','lab/gpt-live-h5/avatar.mjs','lab/gpt-live-h5/index.html','lab/gpt-live-h5/server.mjs','lab/gpt-live-h5/access.mjs','lab/gpt-live-h5/app.js','lab/gpt-live-h5/styles.css','lab/gpt-live-h5/transcript-presentation.mjs','lab/gpt-live-h5/relay-audio.mjs','lab/realtime-direct-tools/session.mjs','lab/realtime-direct-tools/tools.mjs','lab/realtime-direct-tools/tool-start-audio.mjs','lab/realtime-direct-tools/backend.mjs','lab/realtime-direct-tools/transcript-log.mjs','lab/seeduplex-realtime-provider.mjs','lab/gpt-live-h5/result-presentation.mjs']);
test('unchanged modules outside explicit Voice adapters retain deployed bytes',()=>{
 assert.equal(baseline.files.length,114);
 for(const f of baseline.files){if(retired.has(f.path)){assert.equal(existsSync(new URL('../'+f.path,import.meta.url)),false,f.path+' is retired');continue;}if(adapters.has(f.path))continue;const bytes=readFileSync(new URL('../'+f.path,import.meta.url));assert.equal(createHash('sha256').update(bytes).digest('hex'),nameCorrections.get(f.path)??currentHashes.get(f.path)??f.sha256,f.path);}
});
test('startup no longer loads OpenClaw install-directory SDK or dependencies',()=>{
 const code=readFileSync(new URL('../lab/gpt-live-h5/server.mjs',import.meta.url),'utf8');assert.doesNotMatch(code,/dist\/plugin-sdk\/gateway-runtime|node_modules\/ws\/wrapper|pathToFileURL|RUNTIME_ROOT/);
});
