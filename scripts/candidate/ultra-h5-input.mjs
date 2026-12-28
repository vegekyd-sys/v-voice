// Build controls in memory on the recording host. Only the microphone
// clock is used. The previous assistant's audio is never in the mix.
import {createHash} from 'node:crypto';
import {streamTake} from '../../lab/realtime-direct-tools/ultra-replay.mjs';

const ms = value => Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 32);
async function microphone({take, fromMs = 0, untilMs}) {
  if (!ms(fromMs) || (untilMs !== undefined && (!ms(untilMs) || untilMs <= fromMs)))
    throw Error('Bad recording interval');
  const start = fromMs * 32, end = untilMs === undefined ? Infinity : untilMs * 32;
  const buffers = [];
  let offset = 0;
  for await (const frame of streamTake(take)) {
    if (frame.type !== 'mic16') continue;
    const next = offset + frame.data.length;
    if (next > start && offset < end)
      buffers.push(frame.data.subarray(Math.max(0, start - offset), end - offset));
    offset = next;
    if (next >= end) break;
  }
  if (offset <= start || (Number.isFinite(end) && offset < end)) throw Error('Incomplete recording');
  return Buffer.concat(buffers);
}

export async function prepareInput(plan) {
  const source = await microphone(plan);
  if (plan.control === undefined) return {source};
  const {condition, take, fromMs, atMs = 0} = plan.control;
  const durationMs = source.length / 32;
  if (!['clean','mixed','background'].includes(condition) || !ms(fromMs) ||
      !ms(atMs) || atMs >= durationMs || !ms(durationMs)) throw Error('Bad control interval');
  const other = await microphone({take, fromMs, untilMs: fromMs + durationMs - atMs});
  const key = createHash('sha256').update(JSON.stringify([durationMs, atMs, plan.fixtures ?? {}]))
    .update(source).update(other).digest('hex');
  // All three runs must be possible at the same gain. Never normalize a
  // single condition, time-stretch it or pad an incomplete background.
  const start = atMs * 32;
  for (let i = start; i < source.length; i += 2) {
    const b = other.readInt16LE(i - start), sum = source.readInt16LE(i) + b;
    if (sum < -32768 || sum > 32767) throw Error('Control would clip');
    if (condition !== 'clean') source.writeInt16LE(condition === 'mixed' ? sum : b, i);
  }
  return {source, control: {key, condition, atMs}};
}
