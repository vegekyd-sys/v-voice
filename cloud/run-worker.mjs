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
  if (!models.length || models.some((id) => !isCall(id))) throw Error('Expected voice models');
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
    available: () => 1,
    open(_tenant, _rates, model) {
      const start = performance.now(),
        usage = initialUsage();
      let readyMs = null;
      return {
        usage,
        connected() {
          readyMs ??= Math.round(performance.now() - start);
        },
        checkpoint: () => true,
        settle(status) {
          record({
            event: 'voice.stream',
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
