#!/usr/bin/env node
import {build} from 'esbuild';
import {readFile,writeFile,mkdir,copyFile,chmod,stat} from 'node:fs/promises';import {existsSync} from 'node:fs';
import {resolve,dirname,join,relative} from 'node:path';
import {createHash} from 'node:crypto';import {execFileSync} from 'node:child_process';
import {buildTvEntry,TV_ENTRY_BUNDLE,buildTvStartup,TV_STARTUP_BUNDLE} from './build-tv-entry.mjs';
import {AVATAR_FILES} from '../lab/gpt-live-h5/avatar-state.mjs';
const root=resolve(import.meta.dirname,'..');
const run=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
if(run('status','--porcelain'))throw Error('Commit and test the exact source before packaging');
const connector=process.argv[2]==='--connector';
const web=connector||process.argv[2]==='--web';
if(!web&&!Buffer.from(await buildTvEntry()).equals(await readFile(TV_ENTRY_BUNDLE)))throw Error('Rebuild and commit TV entry before packaging');
if(!web&&!Buffer.from(await buildTvStartup()).equals(await readFile(TV_STARTUP_BUNDLE)))throw Error('Rebuild and commit TV startup before packaging');
const commit=run('rev-parse','HEAD');
const baseline=JSON.parse(await readFile(join(root,'docs/migration-baseline.json'),'utf8'));
const names=[...new Set([...baseline.files.map(f=>f.path),...['v-voice-icon.svg','v-voice-icon-32.png','v-voice-apple-touch.png'].map(n=>'lab/gpt-live-h5/assets/'+n),...AVATAR_FILES.map(n=>'lab/gpt-live-h5/assets/'+n),'plugins/v-voice-gpt-live/package.json','plugins/v-voice-gpt-live/index.mjs','plugins/v-voice-gpt-live/provider.mjs','plugins/v-voice-gpt-live/delivery.mjs','plugins/v-voice-gpt-live/openclaw.plugin.json','lib/voice-task-control.mjs','plugins/v-voice-gpt-live/task-control.mjs','lib/gateway-client.mjs','lib/conversation-entries.mjs','lab/gpt-live-h5/call-control.mjs','lab/speaker-native/client.mjs','lab/gpt-live-h5/capability-policy.mjs','lab/gpt-live-h5/instructions.mjs','lab/gpt-live-h5/media-references.mjs','lab/gpt-live-h5/content-view.mjs','lab/gpt-live-h5/entry-startup.mjs','lab/gpt-live-h5/changelog.mjs','lab/gpt-live-h5/ui-bundle.mjs','lab/gpt-live-h5/call-view.mjs','lab/gpt-live-h5/screen-wake-lock.mjs','lab/gpt-live-h5/avatar-approved-reactions.mjs','lab/realtime-direct-tools/conversation-context.mjs','lab/realtime-direct-tools/lark-readonly.mjs','lab/realtime-direct-tools/task-delivery.mjs','lab/gpt-live-h5/listening.mjs','lab/gpt-live-h5/comparison.html','lab/gpt-live-h5/comparison.mjs','lab/gpt-live-h5/comparison.css','package.json','package-lock.json'])];
names.push(...['worker','tools','from-env','turns','group'].map(n=>'lib/iphone/'+n+'.mjs'));
names.push('lab/realtime-direct-tools/cloud-wire.mjs','lab/realtime-direct-tools/cloud-connector.mjs');
names.push('lib/customer-web.mjs','lib/fleet-adapters.mjs','lib/verify-phone-session.mjs');
names.push('lib/voice-operation-policy.mjs','lib/release-control.mjs','plugins/v-voice-gpt-live/tasks.mjs','plugins/v-voice-gpt-live/auth.mjs',
 ...['production.mjs','diagnostics.mjs','stream-service.mjs','service.mjs','online-speaker.mjs','embedding-worker.py','requirements-stream.txt','decision.mjs'].map(n=>'lab/speaker-native/'+n),
 ...['volc-asr.mjs','utterances.mjs','tts.mjs'].map(n=>'lab/volc-speaker/'+n),
 'lab/voice-decision-router.mjs');
names.push('lab/realtime-direct-tools/device-endpoint.mjs','lab/realtime-direct-tools/device-playout.mjs','lab/realtime-direct-tools/device-volume.mjs','lab/realtime-direct-tools/near-field-gate.mjs');
// Generated progress clips ship once scripts/generate-notice-clips.mjs has made them.
if(existsSync(join(root,'lab/realtime-direct-tools/assets/tool-progress-provenance.json')))names.push(...['tool-progress-provenance.json','tool-progress-1.pcm','tool-progress-2.pcm','tool-progress-3.pcm'].map(n=>'lab/realtime-direct-tools/assets/'+n));
names.push('lab/realtime-direct-tools/device-location.mjs','lab/realtime-direct-tools/lookup-recovery.mjs','lab/realtime-direct-tools/native-runtime.mjs','lab/realtime-direct-tools/task-progress.mjs','lab/realtime-direct-tools/search-result.mjs');
names.push('lab/realtime-direct-tools/audio-delivery-metrics.mjs','lab/realtime-direct-tools/media-cli-policy.mjs','lab/realtime-direct-tools/media-cli.mjs','lab/realtime-direct-tools/media-accounts.mjs','lab/realtime-direct-tools/media-turn-recovery.mjs','lab/realtime-direct-tools/task-promise.mjs','lab/realtime-direct-tools/task-reply.mjs','lab/realtime-direct-tools/local-executions.mjs');
names.push('lab/realtime-direct-tools/native-interrupt.mjs','lab/realtime-direct-tools/native-duplex-policy.mjs');
names.push('lab/gpt-live-h5/phone-assets.mjs','lab/gpt-live-h5/program-sound.mjs');
names.push('lib/voice-media-trace.mjs','lab/realtime-direct-tools/video-portrait.mjs','lab/realtime-direct-tools/photo-edit.mjs','lab/realtime-direct-tools/visual-subjects.mjs','lab/gpt-live-h5/model-choices.mjs');
names.push('lab/gpt-live-h5/one-voice-policy.mjs','lab/gpt-live-h5/improv-player.mjs','lab/realtime-direct-tools/improv-live.mjs');
names.push('lab/gpt-live-h5/ios-shell-release.json','lab/gpt-live-h5/app-bundle.mjs','lab/gpt-live-h5/entry-bootstrap.js');
names.push('lab/realtime-direct-tools/tool-write-policy.mjs','lab/realtime-direct-tools/tv-control-policy.mjs');
names.push('lab/noise-storm-gate.mjs');
names.push('lab/pstn-bridge/owner-tools.mjs','lab/pstn-bridge/owner-order.mjs','lab/pstn-bridge/order-stream.mjs','lab/pstn-bridge/dial-permit.mjs','lab/pstn-bridge/call-policy.mjs');
names.push('lab/pstn-bridge/report-order.mjs','lab/pstn-bridge/after-call.mjs','lab/pstn-bridge/call-report.mjs');
names.push('lab/pstn-bridge/phone-goal.mjs','lab/pstn-bridge/goal-voice.mjs','lab/pstn-bridge/phone-transport.mjs','lab/pstn-bridge/reservation-goal.mjs','lab/pstn-bridge/reservation.mjs');
// Whether a heard turn carried a voice at all (pitch), checked against the recognizer's words.
names.push('lab/realtime-direct-tools/speech-evidence.mjs','lab/realtime-direct-tools/pcm-input.mjs');
names.push(...['seed3-expression.mjs','seed3-ogg.mjs','seed3-speech.mjs'].map(n=>'lab/realtime-direct-tools/'+n));
names.push('lab/realtime-direct-tools/ultra-room.mjs','lab/realtime-direct-tools/ultra-speaker-review.mjs','lab/realtime-direct-tools/ultra-replay.mjs','lab/realtime-direct-tools/qwen-asr.mjs','lab/realtime-direct-tools/seed-asr.mjs','lab/realtime-direct-tools/qwen-live-transcript.mjs','lab/realtime-direct-tools/qwen-live-session.mjs','lab/realtime-direct-tools/ultra-timing82.mjs');
names.push('lab/realtime-direct-tools/turn-ear.mjs','lab/realtime-direct-tools/turn-ear.py');
names.push('lab/realtime-direct-tools/seed-conversation.mjs');
names.push('lab/realtime-direct-tools/speaker-activity.mjs','lab/realtime-direct-tools/speaker-activity.py');
names.push('lab/gpt-live-h5/mic-resampler.mjs','lab/gpt-live-h5/residual-echo.mjs','lab/gpt-live-h5/voice-probe.mjs','lab/gpt-live-h5/turn-review.mjs','lab/gpt-live-h5/speech-evidence.mjs','lab/realtime-direct-tools/ultra-overlap.mjs','lab/realtime-direct-tools/ultra-turn-context.mjs');
names.push('lab/realtime-direct-tools/speaker-ends.mjs','lab/realtime-direct-tools/speaker-ends.py');
// While the camera is shared, a voice that sees has Ultra's call (camera-handover.mjs).
names.push('lab/realtime-direct-tools/camera-handover.mjs');
names.push('lab/gpt-live-h5/tv-host.mjs','lab/gpt-live-h5/tv-entry.bundle.mjs','lab/gpt-live-h5/tv-startup.bundle.mjs');
names.push('lab/gpt-live-h5/model-traits.mjs','lab/gpt-live-h5/phone-echo-worker.js','lab/gpt-live-h5/phone-echo.mjs','lab/gpt-live-h5/tv-array-capture.mjs','lab/gpt-live-h5/tv-array-dsp.mjs','lab/gpt-live-h5/tv-array-worker.js','lab/gpt-live-h5/assets/tv-aec/webrtcaec3-0.3.0.js','lab/gpt-live-h5/assets/tv-aec/webrtcaec3-0.3.0.wasm','lab/gpt-live-h5/assets/tv-aec/license.js','lab/gpt-live-h5/assets/tv-aec/source.json');
names.push('lab/gpt-live-h5/tv-opus.mjs','lab/realtime-direct-tools/opus-downlink.mjs','lab/realtime-direct-tools/uplink-lag.mjs');
names.push('lab/realtime-direct-tools/xiaozhi-wire.mjs','lab/realtime-direct-tools/device-vision.mjs','lab/robot/robot-catalog.mjs','lab/robot/robot-reactions.mjs');
names.push('lib/call-summary.mjs','lib/ios-bindings.mjs','lib/relay-usage.mjs','scripts/relay-usage/collect.py', 'scripts/relay-usage/nexus.mjs','scripts/relay-usage/v-voice-usage.service','scripts/relay-usage/v-voice-usage.timer','lib/conversation-calls.mjs','lib/conversation-replies.mjs','lib/phone-provisioning.mjs','lib/private-phone-file.mjs','lib/feishu-phone-login.mjs','lib/feishu-card-confirmation.mjs','lib/feishu-group-menu.mjs','lib/feishu-phone-tab.mjs','scripts/feishu-menu.mjs','scripts/phone.mjs');
names.push('lab/gpt-live-h5/caller-context.mjs','lib/feishu-caller-identity.mjs','lab/gpt-live-h5/feishu-client-login.mjs','lab/gpt-live-h5/feishu-desktop.mjs','lib/feishu-actor-gateway.mjs','lib/feishu-conversation-directory.mjs');
names.push('lab/gpt-live-h5/feishu-confirmation-client.mjs','lib/access-context.mjs','lib/public-voice-gateway.mjs','lab/gpt-live-h5/public-instructions.mjs');
names.push('lib/backend-device-bundle.mjs','scripts/install-backend-device-bundle.mjs');
names.push('lib/voice-agent-control.mjs','lib/voice-cli-contract.mjs','bin/v-voice.mjs','lib/voice-calls.mjs','lib/voice-calls-render.mjs');
names.push(...run('ls-files','skills').split('\n').filter(Boolean));
names.push('lab/gpt-live-h5/model-options.mjs');
names.push('lab/gpt-live-h5/dial-connection.mjs');
names.push('lib/terminal-context.mjs','lib/device-requests.mjs','lab/gpt-live-h5/device-location.mjs','scripts/device-call.mjs','skills/device-use/SKILL.md');
names.push('lab/robot/robot-semantics.mjs');
names.push('lab/realtime-direct-tools/idle-hangup.mjs');
names.push(...['peer','provider','router','auth','video','api-video'].map(n=>`lab/realtime-direct-tools/gpt-live-${n}.mjs`));
// What differs between voice models, asked by session.mjs and the GPT Live bridge (docs/model-capabilities.md).
names.push('lab/realtime-direct-tools/capabilities.mjs','lab/realtime-direct-tools/seedrealtime-provider.mjs','lab/realtime-direct-tools/gemini-live-provider.mjs','lab/realtime-direct-tools/ultra-voice-provider.mjs');
// What the caller types, said aloud for a model that answers speech only (typedInput).
names.push('lab/realtime-direct-tools/typed-speech.mjs');
names.push('lab/realtime-direct-tools/playback-echo.mjs');
names.push('lab/realtime-direct-tools/conversation-tools.mjs','lab/realtime-direct-tools/call-goal.mjs');
names.push('lab/realtime-direct-tools/live-dialogue-policy.mjs','lab/realtime-direct-tools/conversation-floor.mjs','lab/realtime-direct-tools/floor-judge.mjs','lab/realtime-direct-tools/playback-position.mjs','lab/realtime-direct-tools/paced-downlink.mjs');
// The hand-over between V on the phone and V in the backend.
names.push('lab/realtime-direct-tools/call-handoff.mjs');
// The call's one record that the voice model, the lesson writer and backend V each see a view of (docs/call-context.md).
names.push('lab/realtime-direct-tools/call-context.mjs');
// Discussion mode: the voice model told a discussion is on, and each turn after it observed (discussion.mjs).
names.push('lab/realtime-direct-tools/discussion.mjs');
// The call's current camera picture, for its tools (docs/capabilities/live-frame.md).
names.push('lab/realtime-direct-tools/live-frame.mjs');
// Which kind of camera frame a JPEG is (live, sharp, still the same), read by the server.
names.push('lab/gpt-live-h5/frame-mark.mjs');
names.push('lab/gpt-live-h5/upload-backpressure.mjs');
names.push('lab/gpt-live-h5/board-album.mjs','lab/gpt-live-h5/camera-photo.mjs','lab/gpt-live-h5/assets/v-avatar.jpg','lab/gpt-live-h5/board-assets.mjs','lab/gpt-live-h5/board-assets-client.mjs','lab/gpt-live-h5/board-picture-size.mjs','lab/realtime-direct-tools/media-script.mjs','lab/realtime-direct-tools/material-check.mjs','lab/gpt-live-h5/board-scene.mjs','lab/gpt-live-h5/board-plot.mjs','lab/gpt-live-h5/board-director.mjs','lab/gpt-live-h5/board-client.mjs','lab/gpt-live-h5/board-sketch.mjs','lab/gpt-live-h5/board-photo.mjs','lab/gpt-live-h5/board-lesson.mjs','lab/gpt-live-h5/lite-backend.mjs','lab/gpt-live-h5/board-cue.mjs','lab/gpt-live-h5/board-clause.mjs','lab/gpt-live-h5/board-eye.mjs');
// Places as an explanation (docs/places.md): the lookup, the tool's call, the writer and the cards' links.
names.push('lab/gpt-live-h5/board-google-map.mjs','lab/gpt-live-h5/google-viewport.mjs');
// The board's 3D model: its spec (imported by board-scene.mjs) and its renderer, built on its own and loaded only when a model is up.
names.push('lab/gpt-live-h5/skills/visual-3d/SKILL.md','lab/gpt-live-h5/board-model.mjs','lab/gpt-live-h5/board-three.js');
names.push('lab/realtime-direct-tools/places.mjs','lab/realtime-direct-tools/places-call.mjs','lab/realtime-direct-tools/place-lookup.mjs','lab/gpt-live-h5/board-places.mjs','lab/gpt-live-h5/place-links.mjs');
// A call's board kept with its report, and looked back at beside the conversation.
names.push('lab/gpt-live-h5/board-history.mjs','lab/gpt-live-h5/board-replay.mjs');
// Lessons (the teaching edition): the store, its HTTP, the preview page. The authoring CLI stays outside the fleet artifact.
names.push('lab/gpt-live-h5/lesson-store.mjs','lab/gpt-live-h5/lesson-scene.mjs','lab/gpt-live-h5/lesson-teach.mjs','lab/gpt-live-h5/lesson-admin.mjs','lab/gpt-live-h5/lesson-routes.mjs','lab/gpt-live-h5/lesson-trial.mjs','lab/gpt-live-h5/lesson-bundle.mjs','lab/gpt-live-h5/lesson.css');
if(web){
 const {packageWeb}=await import('./package-web.mjs');
 await packageWeb({connector,root,commit,names,target:resolve(process.argv[3]??join(root,'artifacts',commit+'-web'))});
 process.exitCode=0;
} else {
// Every relative import of a packaged module must itself be packaged, so a
// new file can never ship as a release that fails to start.
// Browser URL aliases served by server.mjs: /voice/speaker-routing.mjs is
// speaker-native/client.mjs, so its ./relay-audio.mjs is the gpt-live-h5 one.
const urlAliases={'lab/gpt-live-h5/speaker-routing.mjs':'lab/speaker-native/client.mjs','lab/speaker-native/relay-audio.mjs':'lab/gpt-live-h5/relay-audio.mjs'};
for (const file of ['tools','skills','native','project','artifacts','canvas','owner'])
 names.push('lab/realtime-direct-tools/openclaw/'+file+'.mjs');
const sdk='lab/voice-ai.mjs';
names.push(sdk, 'lab/realtime-direct-tools/voice-harness.mjs', 'lab/realtime-direct-tools/voice-workspace.mjs','lab/realtime-direct-tools/workspace-worker.mjs');
const packaged=new Set(names),missing=[];
for(const name of packaged){
 if(!/\.m?js$/u.test(name))continue;
 const source=await readFile(join(root,name),'utf8');
 for(const [,spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/gu)){
  const dep=relative(root,resolve(root,dirname(name),spec.split(/[?#]/u,1)[0]));
  if(!packaged.has(urlAliases[dep]??dep))missing.push(name+' -> '+dep);
 }
}
if(missing.length)throw Error('Packaged modules import unpackaged files:\n'+missing.join('\n'));
const target=resolve(process.argv[2]??join(root,'artifacts',commit));
await mkdir(dirname(target),{recursive:true});
await mkdir(target,{recursive:false});
// Ship just the server SDK code used by Voice, not its development install.
const notices=await Promise.all(['@tanstack/ai/LICENSE','@tanstack/devtools-event-client/LICENSE','@ag-ui/core/LICENSE',
 'partial-json/LICENSE','fast-json-patch/LICENSE.txt'].map(file=>readFile(join(root,'node_modules',file),'utf8')));
const runtime=await build({absWorkingDir:root,entryPoints:[sdk],bundle:true,platform:'node',target:'node22',format:'esm',minify:true,
 legalComments:'eof',write:false,footer:{js:'/* @cfworker/json-schema MIT Copyright (c) 2020 Jeremy Danyow\n'+notices.join('\n')+'*/'}});
const files=[];
for(const name of [...new Set(names)].sort()){
 const dest=join(target,name);await mkdir(dirname(dest),{recursive:true});
 if(name===sdk)await writeFile(dest,runtime.outputFiles[0].contents);else await copyFile(join(root,name),dest);
 const bytes=await readFile(dest);
 files.push({path:name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length});
}
const backendFiles=files.filter(file=>file.path==='scripts/device-call.mjs'||file.path.startsWith('skills/device-use/'));
const backendBundle=Buffer.from(JSON.stringify({schema:'v-voice-backend-device-bundle-v1',sourceCommit:commit,files:backendFiles},null,2)+'\n');
await writeFile(join(target,'backend-device-bundle.json'),backendBundle,{flag:'wx'});
files.push({path:'backend-device-bundle.json',sha256:createHash('sha256').update(backendBundle).digest('hex'),bytes:backendBundle.length});
const shell=JSON.parse(await readFile(join(root,'lab/gpt-live-h5/ios-shell-release.json'),'utf8'));
const ios=JSON.parse(await readFile(join(root,'docs/ios/versions.json'),'utf8'));
const clients={web:{node:'web'},ios:{node:'web',shellRevision:shell.revision,minimumBridge:shell.minimumBridge,maximumBridge:shell.maximumBridge,acceptedBuild:ios.lastAcceptedBuild??ios.currentDeviceCandidate?.lastAcceptedBuild??ios.build,nativeSourceCommit:ios.sourceCommit},robot:{node:'devices',protocol:'xiaozhi-v1',firmwareUpdate:'separate-if-required'},speaker:{node:'devices',protocol:'voice-device-v1',firmwareUpdate:'separate-if-required'}};
const manifest={clients,schema:'v-voice-release-v1',commit,baselineCommit:baseline.sourceCommit,gatewayProtocol:4,gatewayRestartRequired:false,
 entrypoint:'lab/gpt-live-h5/server.mjs',files,filesSha256:createHash('sha256').update(JSON.stringify(files)).digest('hex')};
await writeFile(join(target,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
// The services run as their own users, so every packaged file must be readable whatever the
// packager's umask (11/26: a release packaged under umask 077 could not start on either node).
for(const name of ['manifest.json',...files.map(f=>f.path)]){
 const dest=join(target,name);await chmod(dest,(await stat(dest)).mode&0o111?0o755:0o644);
 for(let dir=dirname(dest);dir.startsWith(target+'/');dir=dirname(dir))await chmod(dir,0o755);
}
await chmod(target,0o755);
console.log(JSON.stringify({artifact:target,commit,files:files.length,bytes:files.reduce((a,f)=>a+f.bytes,0),filesSha256:manifest.filesSha256}));
}
