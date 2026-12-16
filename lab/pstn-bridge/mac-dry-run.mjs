#!/usr/bin/env node
// Dry run of the mac-continuity dial path on the real Mac, with NO call:
//   open tel:<number> -> find the confirmation banner -> check the number ->
//   switch the audio route and restore it -> press 取消 -> confirm it is gone.
// There is no code path here that presses 呼叫; the press wrapper refuses it.
// Use an unassigned number. Run from the OpenClaw node (Accessibility), e.g.
//   node lab/pstn-bridge/mac-dry-run.mjs --tools ~/v-pstn-bridge/mac --number <未分配号段的 +86 号码> --caller-tail <本机卡尾号4位>
import {setTimeout as sleep} from 'node:timers/promises';
import {readCallSurfaces,sameNumber} from './mac-continuity.mjs';
import {createMacHost} from './mac-host.mjs';

const arg = name => {const i = process.argv.indexOf(name);return i > 0 ? process.argv[i + 1] : undefined;};
const toolsDir = arg('--tools'), number = arg('--number'), callerTail = arg('--caller-tail');
const steps = [], t0 = Date.now(), step = (name, extra = {}) => {steps.push({name, ms:Date.now() - t0, ...extra});};
const masked = n => n ? `${n.slice(0, 5)}…${n.slice(-2)}` : n;

const host = createMacHost({toolsDir, callerTail});
const press = t => {if (t.label !== '取消') throw Error(`dry run refuses to press ${t.label}`);return host.press(t);};
let route, report;
try {
  const ready = await host.readiness();
  step('readiness', {ok:ready.ok, problems:ready.problems});
  await host.openDial(number);step('open-tel');
  let prompt = null;
  for (let i = 0; i < 40 && !prompt; i++) {prompt = readCallSurfaces(await host.snapshot()).prompt;if (!prompt) await sleep(200);}
  step('prompt', {found:!!prompt, numberMatches:prompt ? sameNumber(prompt.number, number) : null, call:prompt?.call.label, cancel:prompt?.cancel.label});
  if (prompt) {
    route = await host.prepareRoute();  // throws unless the default input really became BlackHole
    step('route-set', {savedDefaultInput:route.defaultInput, phoneMic:route.phoneMic});
    await host.restoreRoute(route);route = null;step('route-restored');
    await press(prompt.cancel);step('pressed-cancel');
    let gone = false;
    for (let i = 0; i < 15 && !gone; i++) {await sleep(200);const s = readCallSurfaces(await host.snapshot());gone = !s.prompt && !s.call;}
    step('banner-gone', {gone});
  }
  report = {ok:true, number:masked(number), steps};
} catch (error) {
  if (route) await host.restoreRoute(route).catch(() => {});
  report = {ok:false, error:String(error?.message ?? error), number:masked(number), steps};
}
console.log(JSON.stringify(report, null, 2));
