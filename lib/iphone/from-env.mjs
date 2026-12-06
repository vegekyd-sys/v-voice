// Turns the private configuration into the relay and the owner's operator. Off unless
// VOICE_IPHONE_CONNECTOR_FILE names the private connector file (see tools.mjs readIphoneConfig).
import {statSync} from 'node:fs';
import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createPokiRelay} from './poki-relay.mjs';
import {createPokiWorker} from './worker.mjs';
import {readIphoneConfig} from './tools.mjs';
import {backendTokenFile, createIphoneBackendEntry} from './backend-entry.mjs';

/**
 * The connector file, read again when it changes (checked at most once a second), so the owner's
 * phone can be added after the service starts: the relay is on while the file is named, even
 * before it lists a phone. A file that is missing, not private or not valid lists no phones.
 */
export function connectorFile(file, {log = console, now = Date.now} = {}) {
  let checkedAt = -Infinity, stamp = null, phones = [];
  return () => {
    if (now() - checkedAt < 1000) return phones;
    checkedAt = now();
    let next = null;
    try { const stat = statSync(file); next = `${stat.mtimeMs}:${stat.size}:${stat.mode}`; } catch {}
    if (next === stamp) return phones;
    stamp = next;
    try { phones = next ? readIphoneConfig(file).phones : []; } catch (error) {
      phones = [];
      log.warn?.(JSON.stringify({type: 'iphone.config', error: String(error?.message ?? error).slice(0, 120)}));
    }
    return phones;
  };
}

/** The relay's host: VOICE_IPHONE_RELAY_HOST, else the host of the service's own public origin. */
export function relayHostFromEnv(env = process.env) {
  if (env.VOICE_IPHONE_RELAY_HOST) return env.VOICE_IPHONE_RELAY_HOST;
  try { return new URL(env.RTC_H5_PUBLIC_ORIGIN || env.GPT_LIVE_H5_PUBLIC_ORIGIN).hostname; } catch { return ''; }
}

export function iphoneFromEnv(env = process.env, {log = console} = {}) {
  if (!env.VOICE_IPHONE_CONNECTOR_FILE) return null;
  const phones = connectorFile(env.VOICE_IPHONE_CONNECTOR_FILE, {log});
  const owner = env.VOICE_IPHONE_OWNER ?? 'tianyi';
  const label = () => phones().find(p => p.owner === owner)?.label ?? '';
  const relay = createPokiRelay({phones,
    onState: state => log.info?.(JSON.stringify({type: 'iphone.relay', connected: state.connected, reason: state.reason ?? null, app: state.app ?? null}))});
  // Timing only (task kind, status, milliseconds, call counts): never what was asked, answered or on the screen.
  const directory = env.VOICE_IPHONE_LOG_DIR ?? env.RTC_H5_TRANSCRIPT_DIR;
  const record = event => {
    log.info?.(JSON.stringify({type: event.type, task: event.task, status: event.status, ...event.timing}));
    if (!directory) return;
    const at = new Date(), file = join(directory, `iphone-${at.toISOString().slice(0, 10)}.jsonl`);
    void mkdir(directory, {recursive: true, mode: 0o700}).then(() => appendFile(file, JSON.stringify({at: at.toISOString(), ...event}) + '\n', {mode: 0o600})).catch(() => {});
  };
  // The phone's own agent does the work (ask_poki); V hands tasks over and follows them.
  const operator = createPokiWorker({relay, label, record});
  // The backend V outside a call (OpenClaw's iPhone plugin): a loopback entry behind a private token,
  // closed unless VOICE_IPHONE_BACKEND_TOKEN_FILE names the file (backend-entry.mjs).
  const backend = env.VOICE_IPHONE_BACKEND_TOKEN_FILE ? createIphoneBackendEntry({operator, token: backendTokenFile(env.VOICE_IPHONE_BACKEND_TOKEN_FILE, {log})}) : null;
  return {relay, operator, backend, host: relayHostFromEnv(env)};
}
