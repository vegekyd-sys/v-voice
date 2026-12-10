// The synthetic caller's lines for lesson-delivery-eval.mjs, said in a voice that is not V's (typed-speech.mjs), as
// 24 kHz PCM16. Run on V; the speech key comes from the environment and is never printed.
//   VOICE_TEST_TTS_KEY=… node lesson-delivery-material.mjs <out dir> [lines.json]
// lines.json: other lines for the same six steps ({l1, last, l2, hm, l3, mid}), e.g. a discussion run; kept beside the
// run's private results, not in the repository.
import {readFile, writeFile} from 'node:fs/promises';
import {createTypedSpeech} from '../../lab/realtime-direct-tools/typed-speech.mjs';
const LINES = {
  l1: '给我讲讲彩虹是怎么形成的。',
  last: '你刚才最后问了我什么？',
  l2: '那再给我讲讲，天空为什么是蓝色的。',
  hm: '嗯。',
  l3: '再讲讲月亮为什么有时候圆有时候缺。',
  mid: '等一下，那月食又是怎么回事？',
};
const speak = createTypedSpeech({apiKey: process.env.VOICE_TEST_TTS_KEY, sampleRate: 24000, timeoutMs: 15000});
if (!speak) throw Error('VOICE_TEST_TTS_KEY required');
const dir = process.argv[2];
const lines = process.argv[3] ? {...LINES, ...JSON.parse(await readFile(process.argv[3], 'utf8'))} : LINES;
for (const [name, text] of Object.entries(lines)) {
  if (!Object.hasOwn(LINES, name)) continue;
  const pcm = await speak(text);
  // Half a second of silence after the words, as a person pauses before waiting for the answer.
  await writeFile(`${dir}/${name}.pcm`, Buffer.concat([pcm, Buffer.alloc(24000)]), {mode: 0o600});
  console.log(name, (pcm.length / 48000).toFixed(2) + ' s');
}
