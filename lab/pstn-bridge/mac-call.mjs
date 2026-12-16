#!/usr/bin/env node
// One outbound call from the Mac (Continuity via the SIM's iPhone) into Voice as
// a device. Run on the Mac from a process with Accessibility (the OpenClaw node).
// Exactly one attempt; nothing redials. Everything private stays in local files:
//
//   node lab/pstn-bridge/mac-call.mjs --tools <mac dir> --config <call.private.json> --initiator ou_… --to +86…
//
// call.private.json (0600, never in the repo):
//   {"voice": {"url": "ws://127.0.0.1:<port>/device/voice", "host": "<Voice public host, when tunnelled>", "tokenFile": "<file>"},
//    "line": {"callerTail": "<last 4 digits>", "callerDevice": "<SIM iPhone device id>"},
//    "policy": {"initiators": [...], "callees": [{"number": "+86…", "label": "…", "consent": {"by": "…", "at": "…"}}]},
//    "ledger": "<file for today's attempts>"}
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import * as ws from 'ws';
import {createCallPolicy,parsePolicy} from './call-policy.mjs';
import {createPstnBridge} from './bridge.mjs';
import {createMacHost} from './mac-host.mjs';
import {createMacContinuityLine} from './mac-continuity.mjs';

const arg = name => {const i = process.argv.indexOf(name);return i > 0 ? process.argv[i + 1] : undefined;};
const config = JSON.parse(readFileSync(arg('--config'), 'utf8'));
const initiator = arg('--initiator'), to = arg('--to');
const audit = event => process.stderr.write(JSON.stringify({at:new Date().toISOString(), ...event}) + '\n');

// Attempts per number per day survive restarts: one process per call would
// otherwise reset the policy's in-memory count.
const policy = parsePolicy(config.policy), day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const ledger = config.ledger && existsSync(config.ledger) ? JSON.parse(readFileSync(config.ledger, 'utf8')) : [];
const today = ledger.filter(e => e.day === day && e.to === to).length;
if (today >= policy.perNumberDaily) {console.log(JSON.stringify({status:'refused', reason:'daily-limit', dials:0}));process.exit(2);}
const admission = createCallPolicy(policy);

const host = createMacHost({toolsDir:arg('--tools'), callerTail:config.line?.callerTail, callerDevice:config.line?.callerDevice, audit});
const line = createMacContinuityLine({host, audit});
const bridge = createPstnBridge({policy:admission, dialer:line.dialer, media:line.media, audit,
  voice:{url:config.voice.url, host:config.voice.host ?? null, token:readFileSync(config.voice.tokenFile, 'utf8').trim(), wsModule:ws}});
const outcome = await bridge.call({initiator, to});
if (config.ledger && outcome.dials) writeFileSync(config.ledger, JSON.stringify([...ledger, {day, to, at:new Date().toISOString(), status:outcome.status}]), {mode:0o600});
console.log(JSON.stringify(outcome));
process.exit(0);
