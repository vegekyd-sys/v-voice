#!/usr/bin/env node
// One outbound call from the Mac (Continuity via the SIM's iPhone) into Voice as
// a device. Run on the Mac from a process with Accessibility (the OpenClaw node).
// Exactly one attempt; nothing redials. Everything private stays in local files:
//
//   node lab/pstn-bridge/mac-call.mjs --tools <mac dir> --config <call.private.json> (signed permit on private stdin)
//
// Also pin ownerPublicKey (Ed25519 public PEM) in the private config.
// call.private.json (0600, never in the repo):
//   {"voice": {"url": "ws://127.0.0.1:<port>/device/voice", "host": "<Voice public host, when tunnelled>", "tokenFile": "<file>"},
//    "line": {"callerTail": "<last 4 digits>", "callerDevice": "<SIM iPhone device id>"},
//    "policy": {"initiators": [...], "callees": [{"number": "+86…", "label": "…", "consent": {"by": "…", "at": "…"}}]},
//    "ledger": "<file recording each call placed>"}
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {claimDialPermit} from './dial-permit.mjs';
import * as ws from 'ws';
import {createCallPolicy,parsePolicy} from './call-policy.mjs';
import {createPstnBridge} from './bridge.mjs';
import {createMacHost} from './mac-host.mjs';
import {createMacContinuityLine} from './mac-continuity.mjs';

const arg = name => {const i = process.argv.indexOf(name);return i > 0 ? process.argv[i + 1] : undefined;};
const config = JSON.parse(readFileSync(arg('--config'), 'utf8'));
if (process.argv.some(x=>['--initiator','--to','--report-ref'].includes(x)))
  throw Error('Caller-supplied dialing arguments are not accepted');
// The Mac's audio route is put back after the leg ends, which can be after the
// outcome (Voice ending the call first). Exit only once that is done.
let routeBack = null;const routeSettled = new Promise(resolve => {routeBack = resolve;});
const audit = event => {
  process.stderr.write(JSON.stringify({at:new Date().toISOString(), ...event}) + '\n');
  if (event.type === 'mac.route-restored' || event.type === 'mac.route-restore-failed' || event.type === 'mac.not-ready') routeBack();
};

// The ledger is a record of calls placed, kept across runs; it does not limit them.
const policy = parsePolicy(config.policy, {macContinuity:true}), day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
let permit;
try{permit=JSON.parse(readFileSync(0,'utf8'));}catch{throw Error('Missing signed dial permit');}
const {initiator,to,ref,expires}=claimDialPermit(permit,{
  policy,publicKey:config.ownerPublicKey,directory:join(dirname(config.ledger),'claimed-phone-orders')
});
const ledger = config.ledger && existsSync(config.ledger) ? JSON.parse(readFileSync(config.ledger, 'utf8')) : [];
const admission = createCallPolicy(policy);

const host = createMacHost({toolsDir:arg('--tools'), callerTail:config.line?.callerTail, callerDevice:config.line?.callerDevice, recordDir:arg('--record') ?? null, audit});
const line = createMacContinuityLine({host, audit});
const bridge = createPstnBridge({policy:admission, dialer:line.dialer, media:line.media, audit,
  voice:{reportRef:ref,url:config.voice.url, host:config.voice.host ?? null, token:readFileSync(config.voice.tokenFile, 'utf8').trim(), wsModule:ws}});
if(Date.now()>=expires)throw Error("Expired dial permit");
const outcome = await bridge.call({initiator, to});
if (config.ledger && outcome.dials) writeFileSync(config.ledger, JSON.stringify([...ledger, {day, to, at:new Date().toISOString(), status:outcome.status}]), {mode:0o600});
if (outcome.dials) await Promise.race([routeSettled, new Promise(resolve => setTimeout(resolve, 15000))]);
console.log(JSON.stringify(outcome));
process.exit(0);
