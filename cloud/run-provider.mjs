import {createHash} from 'node:crypto';
import {nexusModel} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {
  createUltraChat,
  ULTRA_MODEL,
  ULTRA_ENDPOINT,
} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {planWindows} from '../scripts/relay-usage/nexus.mjs';
import {seedRealtime} from '../lab/realtime-direct-tools/seed-asr.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';

// Selected by the worker deployment. The phone never supplies an ASR
// endpoint, credential, language preference or model-specific settings.
export function runAsr(env) {
  const apiKey = env.VOLCENGINE_ASR_API_KEY || env.VOLCENGINE_REALTIME_API_KEY;
  const model = env.VOICE_ULTRA_ASR || 'volc';
  if (!apiKey) throw Error('Missing ASR credential');
  if (model === 'volc') {
    if (env.VOICE_RUN_ASR_DELAY) throw Error('ASR delay requires Seed 2.5');
    return {model, createAsr: (opts) => new VolcAsrStream({...opts, apiKey})};
  }
  if (model !== 'seed-asr-realtime-2.5-261225') throw Error('Unsupported Cloud Run ASR');
  const {createAsr} = seedRealtime(
    {
      VOICE_ULTRA_ASR: model,
      VOLCENGINE_ASR_API_KEY: apiKey,
      VOICE_ULTRA_SEED_MULTILINGUAL: '1',
      VOICE_ULTRA_SEED_CONVERSATION: '1',
    },
    undefined,
    env.VOICE_RUN_ASR_DELAY || 'medium',
  );
  return {model, createAsr};
}

// A successful inference response alone cannot distinguish Nexus from a
// platform API key. Pin the operator's subscription account and check the
// user-specific plan windows through Fireworks, without logging identity.
export function runNexus({apiKey, accountHash, fetchImpl = fetch, now = Date.now, record = () => {}}) {
  if (ULTRA_MODEL !== nexusModel || !apiKey || !/^[a-f0-9]{64}$/.test(accountHash))
    throw Error('Nexus subscription identity required');
  const headers = {authorization: 'Bearer ' + apiKey};
  let validUntil = 0,
    refreshAt = Infinity,
    generation = 0,
    loading;
  function invalidate() {
    validUntil = 0;
    refreshAt = Infinity;
    generation++;
  }
  async function verify() {
    const revision = generation;
    const windows = await planWindows(async (path) => {
      const response = await fetchImpl('https://api.fireworks.ai' + path, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw Error('Nexus plan unavailable');
      }
      if (path === '/verifyApiKey') {
        const account = response.headers.get('x-fireworks-account-id')?.replace(/^accounts\//, '');
        // Only the verified response headers carry the identity. Finish this
        // small body so the same connection can be reused for the plan reads.
        await response.arrayBuffer();
        if (!account || createHash('sha256').update(account).digest('hex') !== accountHash)
          throw Error('Unexpected Nexus account');
      }
      return response;
    }, now());
    if (windows.length !== 2 || windows.some((w) => w.used >= 100))
      throw Error('Nexus allowance unavailable');
    const checked = now();
    const boundary = Math.min(...windows.map((w) => w.reset * 1000));
    if (revision !== generation || boundary <= checked) throw Error('Nexus allowance expired');
    validUntil = Math.min(checked + 60000, boundary);
    // No polling at the end of a period. Re-check at the actual boundary.
    refreshAt = boundary <= checked + 60000 ? boundary : checked + 45000;
    return windows;
  }
  function refresh(phase) {
    if (loading) return loading;
    const started = now();
    let ok = false;
    loading = verify().then((windows) => {
      ok = true;
      return windows;
    }).finally(() => {
      if (!ok) invalidate();
      loading = null;
      record({event: 'voice.nexus.check', phase, ok, ms: Math.round(now() - started)});
    });
    return loading;
  }
  function check() {
    // An explicit check never reuses a cached result.
    validUntil = 0;
    return refresh('startup');
  }
  // Called only by connected Ultra sessions. A successful, still-current
  // check remains usable while its replacement is in flight. Never extend
  // either the 60 s deadline or the provider's own reset time on failure.
  function maintain() {
    if (!loading && now() >= refreshAt) void refresh('advance').catch(() => {});
  }
  async function ready(phase = 'admission') {
    if (!(validUntil > now())) await refresh(phase);
    if (!(validUntil > now())) throw Error('Nexus allowance expired');
  }
  const chat = createUltraChat({
    model: nexusModel,
    effort: 'low',
    confirmModel: (id) => id === nexusModel || id === nexusModel.split('/').at(-1),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (
        url !== ULTRA_ENDPOINT ||
        options.method !== 'POST' ||
        body.model !== nexusModel ||
        !body.stream ||
        !['low', 'none'].includes(body.reasoning_effort)
      )
        throw Error('Invalid inference route');
      await ready('inference');
      const response = await fetchImpl(ULTRA_ENDPOINT, {
        method: 'POST',
        headers: {...headers, 'content-type': 'application/json'},
        body: options.body,
        signal: options.signal,
        redirect: 'error',
      });
      if (!response.ok) {
        invalidate();
        await response.body?.cancel();
        throw Error('Nexus request failed');
      }
      return response;
    },
  });
  return {model: nexusModel, chat, check, ready, maintain};
}
