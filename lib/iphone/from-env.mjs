// Turns the private configuration into the relay and the owner's operator. Off unless
// VOICE_IPHONE_CONNECTOR_FILE names the private connector file (see tools.mjs readIphoneConfig).
import {statSync} from 'node:fs';
import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createChatCompletionStream} from '../../lab/gpt-live-h5/board-director.mjs';
import {createPokiRelay} from './poki-relay.mjs';
import {createIphoneOperator} from './operator.mjs';
import {readIphoneConfig} from './tools.mjs';

/** The operator's model: fast, no thinking, takes images. A DeepSeek key goes direct, else the service's OpenRouter key. */
export function iphoneCompletionFromEnv(env = process.env, {fetchImpl} = {}) {
  const direct = env.VOICE_IPHONE_API_KEY ?? env.DEEPSEEK_API_KEY;
  const provider = direct
    ? {apiKey: direct, endpoint: env.VOICE_IPHONE_ENDPOINT ?? 'https://api.deepseek.com/chat/completions',
      model: env.VOICE_IPHONE_MODEL ?? 'deepseek-flash', extra: {thinking: {type: 'disabled'}}}
    : env.OPENROUTER_API_KEY
      ? {apiKey: env.OPENROUTER_API_KEY, endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        model: env.VOICE_IPHONE_MODEL ?? 'deepseek/deepseek-v4.1-flash', extra: {reasoning: {enabled: false}}}
      : null;
  // It reads a screenshot each step, so it must take images (the board's eye uses the same model).
  return provider ? createChatCompletionStream({...provider, fetchImpl, maxTokens: 400, timeoutMs: 12_000}) : null;
}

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
  // Timing only (task kind, app name, statuses, milliseconds): never what was on the screen.
  const directory = env.VOICE_IPHONE_LOG_DIR ?? env.RTC_H5_TRANSCRIPT_DIR;
  const record = event => {
    log.info?.(JSON.stringify({type: event.type, task: event.task, status: event.status, steps: event.steps, ...event.timing}));
    if (!directory) return;
    const at = new Date(), file = join(directory, `iphone-${at.toISOString().slice(0, 10)}.jsonl`);
    void mkdir(directory, {recursive: true, mode: 0o700}).then(() => appendFile(file, JSON.stringify({at: at.toISOString(), ...event}) + '\n', {mode: 0o600})).catch(() => {});
  };
  // VOICE_IPHONE_PICTURES=0 reads elements only (a model without images, or to compare speed).
  const operator = createIphoneOperator({relay, label, complete: iphoneCompletionFromEnv(env), record, pictures: env.VOICE_IPHONE_PICTURES !== '0'});
  return {relay, operator, host: relayHostFromEnv(env)};
}
