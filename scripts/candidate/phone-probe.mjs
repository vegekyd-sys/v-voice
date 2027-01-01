// Pure helpers for paid, synthetic phone QA. No credentials, networking or
// filesystem. A test signal is 24 kHz, mono PCM16, sent in 20 ms packets.
export const packet = 960;
export const lengthSeconds = 4504;
export function trimSpeech(input) {
  if (input.length % 2 || input.length > 48000 * 15) throw Error('Expected short mono PCM');
  let first, end;
  for (let start = 0; start < input.length; start += packet) {
    const bytes = input.subarray(start, start + packet);
    let level = 0;
    for (let i = 0; i < bytes.length; i += 2) level += Math.abs(bytes.readInt16LE(i));
    if (level > bytes.length * 75) {
      first ??= start;
      end = start + packet;
    }
  }
  if (first === undefined) throw Error('Silent test input');
  const result = Buffer.alloc(end - first);
  input.copy(result, 0, first, end);
  return result;
}

export function longSchedule() {
  // Explicit reminders and probes on either side of the 45 and 60 minute
  // boundaries test *conversation* continuity, not durable user memory.
  const prompts = [
    [1, 'mark'],
    [23, 'recall'],
    [2665, 'mark'],
    [2698, 'sky'],
    [2724, 'recall'],
    [3565, 'mark'],
    [3598, 'math'],
    [3620, 'recall'],
    [4465, 'mark'],
    [4487, 'recall'],
  ];
  const rotation = ['math', 'sun', 'ice', 'china', 'cat', 'sky', 'check'];
  for (let i = 0, s = 96; s < 4430; s += 80, i++) {
    if (!prompts.some(([time]) => Math.abs(s - time) < 25)) prompts.push([s, rotation[i % rotation.length]]);
  }
  return prompts.sort(([a], [b]) => a - b);
}

export function checkProbe(name, text) {
  const answer = String(text).replace(/[\s，。？！、,.!?]/gu, '');
  if (name === 'recall') return /白云(?:七六五|765)/u.test(answer);
  if (name === 'eiffel') return /埃菲尔|艾菲尔|巴黎铁塔|Eiffel/iu.test(answer);
  if (name === 'sky') return /散射|蓝光|蓝色光/u.test(answer);
  if (name === 'cut') return /^(?:等于|答案是)?(?:七|7)$/u.test(answer);
  if (name === 'math') return /九|9/u.test(answer);
  return null;
}

// One measurement per expected answer, from the end of the PCM question
// to the first voiced speaker block. A missing answer must not improve p95.
export function playbackLatency(questions) {
  const values = questions.filter(q => q.name !== 'aside').map(q => q.speakerMs);
  if (!values.length || !values.every(ms => Number.isSafeInteger(ms) && ms >= 0)) return null;
  const ordered = values.toSorted((a, b) => a - b);
  const n = ordered.length;
  return {
    count: n,
    minMs: ordered[0],
    medianMs: (ordered[Math.floor((n - 1) / 2)] + ordered[Math.floor(n / 2)]) / 2,
    p95Ms: ordered[Math.ceil(n * 0.95) - 1],
    maxMs: ordered[n - 1],
    slowestReply: values.indexOf(ordered[n - 1]) + 1,
  };
}

export function checkBill(rows, {held, frames, model, tariff, route}) {
  const [row] = rows;
  if (rows.length !== 1 || held !== 0 || !(row.delta < 0)) throw Error('Unsettled phone account');
  const bill = JSON.parse(row.detail);
  if (
    bill.status !== 'complete' ||
    bill.tariff !== tariff ||
    bill.unconfirmed !== 0 ||
    !Number.isSafeInteger(bill.cost) ||
    bill.route !== route ||
    bill.cost * 2 !== -row.delta ||
    bill.usage.inputTicks !== frames * packet ||
    !(bill.usage.outputBytes > 0) ||
    (model === 'ultra' && (bill.usage.chatRequests !== bill.usage.receipts || !bill.usage.receipts))
  )
    throw Error('Inconsistent phone bill');
  return {
    unit: 'microcredits',
    rows: 1,
    held,
    cost: bill.cost,
    charged: -row.delta,
    qty: bill.qty,
    inputBytes: bill.usage.inputTicks,
    outputBytes: bill.usage.outputBytes,
    receipts: bill.usage.receipts,
  };
}
