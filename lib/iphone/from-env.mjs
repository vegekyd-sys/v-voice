// Turns the private configuration into the relay and the owner's operator. Off unless
// VOICE_IPHONE_CONNECTOR_FILE names the private connector file (see tools.mjs readIphoneConfig).
import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createChatCompletionStream} from '../../lab/gpt-live-h5/board-director.mjs';
import {createPokiRelay} from './poki-relay.mjs';
import {createIphoneOperator} from './operator.mjs';
import {readIphoneConfig} from './tools.mjs';

/** The operator's model: fast, no thinking. A DeepSeek key goes direct, else the service's OpenRouter key. */
export function iphoneCompletionFromEnv(env = process.env, {fetchImpl} = {}) {
  const direct = env.VOICE_IPHONE_API_KEY ?? env.DEEPSEEK_API_KEY;
  const provider = direct
    ? {apiKey: direct, endpoint: env.VOICE_IPHONE_ENDPOINT ?? 'https://api.deepseek.com/chat/completions',
      model: env.VOICE_IPHONE_MODEL ?? 'deepseek-flash', extra: {thinking: {type: 'disabled'}}}
    : env.OPENROUTER_API_KEY
      ? {apiKey: env.OPENROUTER_API_KEY, endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        model: env.VOICE_IPHONE_MODEL ?? 'deepseek/deepseek-v4.1-flash', extra: {reasoning: {enabled: false}}}
      : null;
  return provider ? createChatCompletionStream({...provider, fetchImpl, maxTokens: 400, timeoutMs: 8000}) : null;
}

export function iphoneFromEnv(env = process.env, {log = console} = {}) {
  const config = readIphoneConfig(env.VOICE_IPHONE_CONNECTOR_FILE);
  if (!config?.phones.length) return null;
  const owner = env.VOICE_IPHONE_OWNER ?? 'tianyi';
  const phone = config.phones.find(p => p.owner === owner);
  if (!phone) return null;
  const relay = createPokiRelay({phones: config.phones,
    onState: state => log.info?.(JSON.stringify({type: 'iphone.relay', connected: state.connected, reason: state.reason ?? null, app: state.app ?? null}))});
  // Timing only (task kind, app name, statuses, milliseconds): never what was on the screen.
  const directory = env.VOICE_IPHONE_LOG_DIR ?? env.RTC_H5_TRANSCRIPT_DIR;
  const record = event => {
    log.info?.(JSON.stringify({type: event.type, task: event.task, status: event.status, steps: event.steps, ...event.timing}));
    if (!directory) return;
    const at = new Date(), file = join(directory, `iphone-${at.toISOString().slice(0, 10)}.jsonl`);
    void mkdir(directory, {recursive: true, mode: 0o700}).then(() => appendFile(file, JSON.stringify({at: at.toISOString(), ...event}) + '\n', {mode: 0o600})).catch(() => {});
  };
  const operator = createIphoneOperator({relay, label: phone.label, complete: iphoneCompletionFromEnv(env), record});
  return {relay, operator, host: env.VOICE_IPHONE_RELAY_HOST ?? ''};
}
