import {timingSafeEqual} from 'node:crypto';
import {apiRates, apiTariff} from './api-prices.mjs';
import {initialUsage} from './ledger.mjs';
import {offered} from './http.mjs';
import {voiceService} from './service.mjs';
import {runTransport} from './run-transport.mjs';
import {isCall} from './catalog.mjs';

// The worker authenticates exactly one trusted relay in addition to Cloud Run
// IAM. Only the relay can reserve or settle credits. Local counters are for
// cost reconciliation, never a second wallet or a persisted call history.
export function worker({digest, providers, record = () => {}, concurrency = 8, validation}) {
  if (!/^[a-f0-9]{64}$/.test(digest) || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw Error('Invalid relay configuration');
  const models = offered(providers);
  if (!models.some(isCall) || models.some(id => !isCall(id) && !['board', 'summary', 'deepseek-images'].includes(id))) throw Error('Expected voice models');
  const account = {
    tenant: 'relay',
    models,
    revision: 1,
    concurrency,
    enabled: true,
    tariff: apiTariff,
    rates: apiRates(models),
  };
  const expected = Buffer.from(digest, 'hex');
  const ledger = {
    trial: true,
    byHash: (hash) => (timingSafeEqual(expected, Buffer.from(hash, 'hex')) ? account : null),
    available: () => Number.MAX_SAFE_INTEGER,
    open(_tenant, _rates, model) {
      const start = performance.now(),
        usage = initialUsage();
      let readyMs = null, settled = false;
      return {
        usage,
        connected() {
          readyMs ??= Math.round(performance.now() - start);
        },
        checkpoint: () => true,
        settle(status = 'complete') {
          if (settled) return;
          settled = true;
          record({
            event: isCall(model) ? 'voice.stream' : 'voice.request',
            model,
            status,
            readyMs,
            elapsedMs: Math.round(performance.now() - start),
            usage,
          });
        },
      };
    },
  };
  return voiceService({ledger, providers, run: {...runTransport(), validation}});
}
