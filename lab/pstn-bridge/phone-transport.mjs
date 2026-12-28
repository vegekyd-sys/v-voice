import {Agent, Pool} from 'undici';
import {ULTRA_ENDPOINT} from '../realtime-direct-tools/ultra-voice-provider.mjs';

// Each revised ASR partial cancels the previous draft. With HTTP/1.1 this
// destroys the active socket, even with a long keep-alive. Negotiate h2 for
// chat so an abort resets a stream, not the connection needed by the final.
// Keep the existing pool for TTS and for servers negotiating HTTP/1.1.
export function createPhoneTransport({chatOrigin = new URL(ULTRA_ENDPOINT).origin, connect} = {}) {
  return new Agent({
    connections: 3, keepAliveTimeout: 45000, keepAliveMaxTimeout: 45000, connect,
    factory(origin, options) {
      return new Pool(origin, {...options, allowH2: new URL(origin).origin === chatOrigin});
    },
  });
}
