import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {blockQaMedia} from '../scripts/candidate/block-qa-media.mjs';

const root = new URL('../', import.meta.url);
const media = new URL('lab/realtime-direct-tools/media-cli.mjs', root);

test('a stale or late preload cannot claim media isolation', () => {
  const mod = new URL('scripts/candidate/block-qa-media.mjs', root);
  const code = [
    "import assert from 'node:assert/strict';",
    'import {blockQaMedia} from '+JSON.stringify(mod.href)+';',
    'await import('+JSON.stringify(media.href)+');',
    'await assert.rejects(blockQaMedia(process.cwd(),()=>{}), /before loading Voice/);',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module','--eval',code], {cwd:root});
});

test('the exact Voice adapter denies lessons and direct media before account, CLI and files', async t => {
  const baseDirectory = await mkdtemp(join(tmpdir(), 'voice-qa-test-'));
  t.after(() => rm(baseDirectory, {force:true,recursive:true}));
  let reads = 0;
  const events = [];
  const guard = await blockQaMedia(import.meta.dirname + '/..', e => events.push(e));
  assert.throws(() => guard.assertGuarded(), /No verified/);
  const {createVoiceMediaCli, mediaArgv} = await import(media);
  const accounts = {async resolve() { reads++; throw Error('fixture account'); }};
  const config = {accounts, baseDirectory, environment:{}, binary:join(baseDirectory,'no-such-command')};
  const api = createVoiceMediaCli(config);
  assert.deepEqual(mediaArgv('makaron edit sample'), ['edit','sample']);
  assert.equal(createVoiceMediaCli({environment:{}}), null);
  assert.equal(api.sessionAccounts,true);
  guard.assertGuarded();
  const scoped = {scope:{owner:true}};
  const runner = await api.forCall(scoped);
  const edit = "makaron edit --image-model gpt-image-2.6-flare 'moon'";
  const denied = err => err.submission==='not-submitted' && err.code==='QA_READ_ONLY';
  for (const [command, opts] of [[edit, {separate:true}], [edit,{}],
      ["makaron create --image 'sample.jpg'",{}],
      ["makaron video create --video-model fal-h3-max --duration 5 --script 'test'",{}]]) {
    await assert.rejects(runner.execute(command, undefined, opts), denied);
  }
  assert.deepEqual(await readdir(baseDirectory), []);
  assert.equal(reads, 0);
  assert.equal(events.filter(x => x.kind === 'qa-media-blocked').length, 4);
  assert.doesNotMatch(JSON.stringify(events), /sample|moon|fal-h3-max/);
  guard.release();
  assert.throws(() => guard.release(), /No verified/);
  await assert.rejects(runner.execute(edit), denied);
  assert.equal(reads, 0);
  const owner = await api.forCall(scoped);
  await assert.rejects(owner.execute(edit), /fixture account/);
  assert.equal(reads, 1);
  const later = await createVoiceMediaCli(config).forCall(scoped);
  await assert.rejects(later.execute(edit), /fixture account/);
  assert.equal(reads, 2);
});
