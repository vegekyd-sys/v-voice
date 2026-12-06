#!/usr/bin/env node
// A stand-in Poki phone for checking a Voice relay end to end (docs/iphone-control/README.md):
// its own made-up Ed25519 key and connector secret, dialing the relay's public address the way
// PokiCore does (challenge → signed hello → ready). It proves the address, the WebSocket upgrade
// through the tunnel, the host check, the signature and the connector hash. It is not the real
// Poki app and does not touch anyone's phone.
//
//   node scripts/candidate/iphone-relay-probe.mjs make <key-file>
//       writes a new key and secret (600) and prints the connector entry for the relay's file
//       ({"owner":"relay-probe","label","secretHash"}); "relay-probe" is not an owner, so a call
//       is never offered phone tools by it.
//   node scripts/candidate/iphone-relay-probe.mjs dial <https-origin> <key-file> [--expect refused]
//       dials once and prints {outcome, httpStatus?, closeCode?, challengeMs, readyMs}.
import {generateKeyPairSync, createPrivateKey, sign, randomBytes} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import WebSocket from 'ws';
import {base32, secretHash} from '../../lib/iphone/poki-relay.mjs';

const [command, ...rest] = process.argv.slice(2);
if (command === 'make') {
  const [file] = rest;
  if (!file) throw Error('make <key-file>');
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const raw = publicKey.export({format: 'der', type: 'spki'}).subarray(12);
  const secret = randomBytes(32).toString('base64url');
  writeFileSync(file, JSON.stringify({key: privateKey.export({format: 'pem', type: 'pkcs8'}), raw: raw.toString('base64'), secret}), {mode: 0o600, flag: 'wx'});
  process.stdout.write(JSON.stringify({owner: 'relay-probe', label: base32(raw), secretHash: secretHash(secret)}) + '\n');
} else if (command === 'dial') {
  const [origin, file] = rest;
  const expectRefused = rest.includes('--expect') && rest[rest.indexOf('--expect') + 1] === 'refused';
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  const raw = Buffer.from(stored.raw, 'base64'), label = base32(raw), privateKey = createPrivateKey(stored.key);
  const url = new URL(`/v1/${label}/connect`, origin.replace(/^http/u, 'ws'));
  const started = performance.now(), ms = () => Math.round(performance.now() - started);
  const result = await new Promise(resolve => {
    const ws = new WebSocket(url, {handshakeTimeout: 15_000});
    let challengeMs = null;
    const done = outcome => { resolve({outcome, challengeMs, ...outcome.extra}); try { ws.close(); } catch {} };
    ws.on('unexpected-response', (req, res) => done({outcome: 'refused', extra: {httpStatus: res.statusCode}}));
    ws.on('error', error => done({outcome: 'error', extra: {error: String(error.message).slice(0, 120)}}));
    ws.on('close', code => done({outcome: 'closed', extra: {closeCode: code}}));
    ws.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.t === 'challenge') {
        challengeMs = ms();
        const message = Buffer.concat([Buffer.from(`poki-relay-v1:${label}:`), Buffer.from(frame.nonce, 'base64')]);
        ws.send(JSON.stringify({t: 'hello', v: 1, key: raw.toString('base64'), sig: sign(null, message, privateKey).toString('base64'),
          access: [secretHash(stored.secret)], app: 'relay-probe'}));
      } else if (frame.t === 'ready') done({outcome: 'ready', extra: {readyMs: ms(), maxBody: frame.max_body, reqTimeoutMs: frame.req_timeout_ms}});
    });
  });
  const {outcome: inner, ...fields} = result;
  const outcome = inner.outcome;
  process.stdout.write(JSON.stringify({outcome, ...fields}) + '\n');
  process.exitCode = expectRefused ? (outcome === 'ready' ? 1 : 0) : (outcome === 'ready' ? 0 : 1);
} else {
  throw Error('make <key-file> | dial <https-origin> <key-file> [--expect refused]');
}
