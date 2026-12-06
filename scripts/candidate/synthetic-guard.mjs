// Before a script dials a Candidate: refuse unless it is a synthetic-test Candidate bound to the 接电话 group
// (docs/UPDATE-GUIDE.md "合成测试 Candidate"). Acceptance Candidates and production are never dialed by scripts.
//
//   import {assertSyntheticCandidate} from './synthetic-guard.mjs'; await assertSyntheticCandidate(entryUrl);
//   node scripts/candidate/synthetic-guard.mjs --entry-file <entry-link.private>   # or --entry-env ENTRY_LINK, or the URL
//
// Exit 0 and one JSON line ({ok, origin, version}) when it may be dialed; exit 2 with the reason otherwise.
// The entry token is never sent or printed: only the Candidate's public page is read, for the release
// it was started with (server.mjs injects it as #voiceCandidateRelease, from the running mode).
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {GPT_LIVE_PERSONAL_SESSION_KEY} from '../../lab/gpt-live-h5/personal-session.mjs';

export const PRODUCTION_HOSTS = Object.freeze(['openclaw.tianyi.live']);
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const refused = reason => Object.assign(Error('Refused: ' + reason), {code: 'SYNTHETIC_GUARD_REFUSED'});

/** A Candidate's origin, from its entry link: https://<name>.trycloudflare.com/voice/ only. */
export function candidateOrigin(entry) {
  let url;
  try { url = new URL(String(entry).trim()); } catch { throw refused('not a URL'); }
  if (PRODUCTION_HOSTS.includes(url.hostname)) throw refused('the production origin is never dialed by scripts');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hostname === 'api.trycloudflare.com' ||
      !/^[a-z0-9-]+\.trycloudflare\.com$/u.test(url.hostname)) throw refused('not a Candidate origin (https://*.trycloudflare.com/voice/)');
  if (!/^\/voice\/?$/u.test(url.pathname)) throw refused('not a Candidate entry (/voice/)');
  return url.origin;
}

/** The release a Candidate page carries, or null. */
export function readCandidateRelease(html) {
  const match = /<script type="application\/json" id="voiceCandidateRelease">([^<]*)<\/script>/u.exec(String(html));
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

export async function assertSyntheticCandidate(entry, {fetch: fetchImpl = globalThis.fetch, expectedSessionKey = GPT_LIVE_PERSONAL_SESSION_KEY, timeoutMs = 15000} = {}) {
  const origin = candidateOrigin(entry);
  let response;
  try { response = await fetchImpl(origin + '/voice/', {redirect: 'error', headers: {accept: 'text/html'}, signal: AbortSignal.timeout(timeoutMs)}); }
  catch { throw refused('the Candidate page could not be read'); }
  if (!response.ok) throw refused(`the Candidate page answered ${response.status}`);
  const release = readCandidateRelease(await response.text());
  if (release?.synthetic !== true) throw refused('not a synthetic Candidate (an acceptance Candidate is for the owner\'s own calls only)');
  if (release.syntheticSession !== sha256(expectedSessionKey)) throw refused('this synthetic Candidate is not bound to the 接电话 group');
  return {ok: true, origin, version: typeof release.version === 'string' ? release.version : null};
}

async function entryFromArgs(argv, env = process.env) {
  const [flag, value] = argv;
  if (flag === '--entry-file' && value) return (await readFile(value, 'utf8')).trim();
  if (flag === '--entry-env' && value) return env[value] ?? '';
  if (flag && !flag.startsWith('--')) return flag;
  throw Error('usage: synthetic-guard.mjs --entry-file <file> | --entry-env <NAME> | <entry url>');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await assertSyntheticCandidate(await entryFromArgs(process.argv.slice(2)))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
