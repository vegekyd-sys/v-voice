import {execFile,spawn as nodeSpawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createWriteStream,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {isDialTarget} from './call-policy.mjs';

// The real host for mac-continuity.mjs: runs on the Mac that places the calls,
// launched from a process with Accessibility (the OpenClaw node), never over
// SSH (no Accessibility, and Core Audio refuses IO outside the GUI session).
//
//   mac/pstn-mac-ui     screen: snapshot, press one labelled button, Phone menu,
//                       system default input, relay capability, quit Phone
//   mac/pstn-mac-audio  audio: BlackHole playback (V -> call mic) and a process
//                       tap on the call (callee -> V); owns its own permissions
//
// Audio route during a call (all measured on macOS 26.1 real calls, 2026-12-16):
// - The Phone app binds its devices at launch, so it is quit first and the call
//   is placed with a freshly started Phone app.
// - System default input = BlackHole 2ch (V speaks into it).
// - System default output = a second, separate virtual device (BlackHole 16ch).
//   Left on the built-in speaker, the call's voice-processing aggregate also wrote
//   the callee into BlackHole 2ch; echo cancellation then muted the whole uplink
//   and the callee heard nothing of V.
// - Output volume 100: call audio rides the system output path and the process
//   tap hears it after the volume (63 gave -60…-85 dBFS, 100 gave -20…-45).
// Everything is put back afterwards. The Phone app's own menu stays on
// 使用系统设置: choosing BlackHole there moves its output into BlackHole too.
const SYSTEM = '使用系统设置';
/** Voice's device rates (device-link.mjs): the Mac leg passes them straight through. */
export const MAC_RATES = Object.freeze({up:16000, down:24000});

// Continuity silently falls back to any other iPhone on the same Apple Account
// that still allows this Mac, so readiness fails closed unless the call will
// go out on the configured line: `callerTail` (last four digits of the relay
// caller ID) when macOS reports one, otherwise `callerDevice` (the device id of
// the SIM's iPhone, as recorded for the last relayed call). The relay caller
// ID stayed empty on macOS 26.1 even after successful calls, so in practice the
// device id decides; it only changes after a call, which makes it a tripwire:
// one call from the wrong iPhone blocks every later dial until someone looks.
// Keep numbers and ids out of the repo; pass them from local config.
export function createMacHost({toolsDir, callerTail, callerDevice, playDevice = 'BlackHole 2ch', callOutputDevice = 'BlackHole 16ch', tapTargets = ['avconferenced', 'Phone', 'callservicesd'],
  muteCallInRoom = true, callVolume = 100, prefillMs = 60, recordDir = null, spawn = nodeSpawn, audit = () => {}, toolTimeoutMs = 4000}) {
  const ui = join(toolsDir, 'pstn-mac-ui'), audioBin = join(toolsDir, 'pstn-mac-audio');

  /** Runs a tool once and returns its JSON result; failures reject. */
  function run(bin, args, timeoutMs = toolTimeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {stdio:['ignore', 'pipe', 'pipe']});
      let out = '', timer = setTimeout(() => {child.kill('SIGKILL');reject(Error(`${args[0]} timed out`));}, timeoutMs);
      child.stdout.on('data', d => {out += d;});
      child.stderr.on('data', () => {});
      child.on('error', error => {clearTimeout(timer);reject(error);});
      child.on('close', () => {
        clearTimeout(timer);
        // One JSON document (preflight pretty-prints) or JSON lines (take the last).
        let value;
        try {value = JSON.parse(out);} catch {
          try {value = JSON.parse(out.trim().split('\n').filter(Boolean).pop());} catch {return reject(Error(`${args[0]} gave no JSON`));}
        }
        if (value?.ok === false) return reject(Object.assign(Error(`${args[0]}: ${value.reason}`), {result:value}));
        resolve(value);
      });
    });
  }

  /** Reads (no argument) or sets the system output volume, 0-100. */
  function osascriptVolume(set) {
    const script = set === undefined ? 'output volume of (get volume settings)' : `set volume output volume ${Math.max(0, Math.min(100, Math.round(set)))}`;
    return new Promise(resolve => {
      const child = spawn('/usr/bin/osascript', ['-e', script], {stdio:['ignore', 'pipe', 'ignore']});let out = '';
      child.stdout?.on('data', d => {out += d;});child.on('error', () => resolve(null));
      child.on('close', () => {const n = Number(String(out).trim());resolve(set === undefined ? (Number.isFinite(n) && String(out).trim() !== '' ? n : null) : set);});
    });
  }
  async function restore(saved) {
    if (!saved) return;
    if (saved.defaultInput && saved.defaultInput !== '?') await run(ui, ['default-input', '--set', saved.defaultInput]).catch(() => {});
    if (saved.defaultOutput && saved.defaultOutput !== '?') await run(ui, ['default-output', '--set', saved.defaultOutput]).catch(() => {});
    if (Number.isFinite(saved.volume)) await osascriptVolume(saved.volume);
    audit({type:'mac.route-restored'});
  }

  return {
    async readiness() {
      const problems = [];
      const [relay, audio, screen] = await Promise.allSettled([run(ui, ['relay-status']), run(audioBin, ['preflight']), run(ui, ['snapshot'])]);
      if (relay.status !== 'fulfilled' || !relay.value.relayCallingEnabled || !relay.value.supportsTelephonyRelayCalling) problems.push('relay-calling-off');
      else if (!/^\d{4}$/u.test(String(callerTail ?? '')) && !callerDevice) problems.push('caller-line-unconfigured');
      else if (relay.value.outgoingCallerIdTail != null) {
        if (relay.value.outgoingCallerIdTail !== String(callerTail)) problems.push('caller-line-mismatch');
      } else if (!callerDevice || relay.value.lastOutgoingDevice !== callerDevice) problems.push('caller-line-mismatch');
      if (screen.status !== 'fulfilled') problems.push('accessibility');
      if (audio.status !== 'fulfilled') problems.push('audio-helper');
      else {
        const p = audio.value.permissions ?? {};
        if (p.microphone !== 'granted') problems.push('microphone-permission');
        if (p.audioCapture !== 'granted') problems.push('system-audio-permission');
        if (!audio.value.blackHole) problems.push('blackhole-missing');
      }
      return {ok:problems.length === 0, problems};
    },
    async openDial(to) {
      // Only an admitted mainland mobile in E.164 ever reaches a URL.
      if (!isDialTarget(to)) throw Error('refusing to open a non-mainland or unsupported tel: URL');
      await new Promise((resolve, reject) => {
        const child = spawn('/usr/bin/open', [`tel:${to}`], {stdio:'ignore'});
        child.on('error', reject);child.on('close', code => code === 0 ? resolve() : reject(Error(`open exited ${code}`)));
      });
    },
    snapshot:() => run(ui, ['snapshot']),
    press:t => run(ui, ['press', '--surface', t.surface, '--path', t.path.join('.'), '--expect', t.label]),
    quitPhone:() => run(ui, ['quit-phone']),
    async prepareRoute() {
      await run(ui, ['quit-phone']);
      const input = await run(ui, ['default-input']), output = await run(ui, ['default-output']), volume = await osascriptVolume();
      const saved = {defaultInput:input.defaultInput, defaultOutput:output.defaultOutput, volume};
      const setIn = await run(ui, ['default-input', '--set', playDevice]);
      if (setIn.defaultInput !== playDevice) throw Error('could not route BlackHole to the call microphone');
      const setOut = await run(ui, ['default-output', '--set', callOutputDevice]).catch(error => {void restore(saved);throw error;});
      if (setOut.defaultOutput !== callOutputDevice) {await restore(saved);throw Error('could not route the call output to its own virtual device');}
      if (callVolume !== null) await osascriptVolume(callVolume);
      audit({type:'mac.route', phoneMic:SYSTEM, defaultInput:playDevice, defaultOutput:callOutputDevice});
      return saved;
    },
    restoreRoute:restore,
    /** One duplex helper per call: stdin (24 kHz PCM16, Voice's own rate) -> BlackHole,
     * call tap -> stdout (16 kHz PCM16). The Mac leg never narrows audio to 8 kHz: the
     * relay call is wideband, and the helper's resampler is far cleaner than ours.
     * The helper buffers the whole reply and plays it on the device clock. */
    openAudio({attemptId} = {}) {
      const audio = new EventEmitter();
      const args = ['duplex', '--rate', String(MAC_RATES.up), '--play-rate', String(MAC_RATES.down), '--play-buffer-ms', '120000',
        '--prefill-ms', String(prefillMs), '--play-device', playDevice, '--tap', tapTargets.map(n => `name:${n}`).join(',')];
      if (muteCallInRoom) args.push('--mute');
      const child = spawn(audioBin, args, {stdio:['pipe', 'pipe', 'pipe']});
      let carry = null, lastError = null, errText = '', player;
      // recordDir (diagnostics, on the owner's say-so): both directions as raw PCM16
      // plus the arrival time of every chunk, to find where a call lags or breaks.
      let rec = null;
      if (recordDir) {
        const dir = join(recordDir, attemptId ?? String(Date.now()));mkdirSync(dir, {recursive:true, mode:0o700});
        const open = name => createWriteStream(join(dir, name), {mode:0o600});
        rec = {up:open(`up-${MAC_RATES.up}.pcm`), down:open(`down-${MAC_RATES.down}.pcm`), times:open('times.jsonl'), bytes:{up:0, down:0},
          add(dir, pcm) {this[dir].write(pcm);this.times.write(JSON.stringify({t:Date.now(), dir, at:this.bytes[dir], n:pcm.length}) + '\n');this.bytes[dir] += pcm.length;},
          end() {for (const k of ['up', 'down', 'times']) this[k].end();}};
      }
      child.stdout.on('data', chunk => {
        let pcm = carry ? Buffer.concat([carry, chunk]) : chunk;
        carry = pcm.length % 2 ? pcm.subarray(pcm.length - 1) : null;
        if (carry) pcm = pcm.subarray(0, pcm.length - 1);
        if (pcm.length) {rec?.add('up', pcm);audio.emit('audio', Buffer.from(pcm));}
      });
      child.stderr.on('data', d => {
        errText += d;let at;
        while ((at = errText.indexOf('\n')) >= 0) {
          const line = errText.slice(0, at);errText = errText.slice(at + 1);
          let e;try {e = JSON.parse(line);} catch {continue;}
          // Levels (about once a second per direction) say which way a silent call failed.
          if (e.type === 'level') {audio.levels = {...audio.levels, [e.dir]:e};audit({type:'mac.audio.level', attemptId, dir:e.dir, rmsDbfs:e.rmsDbfs, peakDbfs:e.peakDbfs, queuedMs:e.queuedMs, underruns:e.underruns});continue;}
          if (e.type === 'error') lastError = e.reason;
          audit({type:`mac.audio.${e.type}`, attemptId, ...e, t:undefined});
        }
      });
      child.stdin.on('error', () => {});
      child.on('error', error => {lastError = String(error.message);});
      child.on('close', (code, signal) => audio.emit('closed', {code, signal, reason:lastError}));
      return Object.assign(audio, {
        levels:{}, rates:MAC_RATES,
        write:pcm => {rec?.add('down', pcm);return child.stdin.writable && child.stdin.write(pcm);},
        // The helper re-launches itself disclaimed (its own permissions); the child
        // plays. Signal the child: a launcher built before it forwarded SIGUSR1
        // dies of it, and the call's audio with it.
        flush() {
          rec?.times.write(JSON.stringify({t:Date.now(), dir:'flush'}) + '\n');
          const send = pid => {try {process.kill(pid, 'SIGUSR1');} catch {}};
          if (player !== undefined) return send(player);
          execFile('/usr/bin/pgrep', ['-P', String(child.pid)], (error, out) => {
            player = Number(String(out ?? '').trim().split('\n')[0]) || null;
            if (player) send(player);else audit({type:'mac.audio.flush-skipped', attemptId, reason:'no-player-process'});
          });
        },
        close() {try {child.stdin.end();} catch {}rec?.end();setTimeout(() => child.kill('SIGTERM'), 500).unref?.();},
      });
    },
  };
}
