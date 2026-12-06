// Tables from regression runs (each a directory with run.json and score.json from score.mjs): numbers only.
// One run: its totals per echo gain and per call. Two or more: an A/B table, one column per run, then each run's own.
//
//   node report.mjs <run dir>[+<run dir>] [<run dir>...]        (markdown on stdout)
import {readFile} from 'node:fs/promises';
import {join, basename} from 'node:path';
import {median, p90} from './score.mjs';

const dirs = process.argv.slice(2);
if (!dirs.length) throw Error('usage: report.mjs <run dir>...');
// `a+b`: one column from two runs of the same Candidate and model, b's calls replacing a's for the same scenario and echo
// (a few calls run again after a Gateway restart, or after a harness fix).
const runs = await Promise.all(dirs.map(async spec => {
  const parts = spec.split('+');
  const loaded = await Promise.all(parts.map(async dir => ({dir,
    meta: JSON.parse(await readFile(join(dir, 'run.json'), 'utf8').catch(() => '{}')),
    scores: JSON.parse(await readFile(join(dir, 'score.json'), 'utf8')).filter(s => !s.error)})));
  const calls = new Map();
  for (const part of loaded) for (const s of part.scores) calls.set(`${s.scenario}@${s.echo}`, s);
  return {dir: spec, name: parts.map(p => basename(p)).join(' + '), meta: loaded[0].meta, scores: [...calls.values()]};
}));

const sum = (scores, f) => scores.reduce((n, s) => n + (f(s) ?? 0), 0);
// A judged count is null when it was not judged: say so rather than 0.
const judgedSum = (scores, f) => scores.some(s => s.judged) ? String(sum(scores, f)) : '—';
const by = (scores, key) => { const o = {}; for (const s of scores) for (const [k, n] of Object.entries(key(s) ?? {})) o[k] = (o[k] ?? 0) + n; return Object.entries(o).map(([k, n]) => `${k} ${n}`).join(', ') || '0'; };
const CUT_NAMES = {echo: '回声', interjection: '嗯/碎片', bystander: '旁人', ack: '好的', caller: '真插话', nothing: '无人说话'};
const cutText = o => Object.entries(o ?? {}).map(([k, n]) => `${CUT_NAMES[k] ?? k} ${n}`).join('、') || '0';
const cutBy = scores => { const o = {}; for (const s of scores) for (const [k, n] of Object.entries(s.lessons?.cutBy ?? {})) o[k] = (o[k] ?? 0) + n; return cutText(o); };
const wrongBy = scores => { const o = {}; for (const s of scores) for (const [k, n] of Object.entries(s.cuts?.by ?? {})) if (!['caller', 'ack'].includes(k)) o[k] = (o[k] ?? 0) + n; return cutText(o); };
const latency = scores => { const v = scores.flatMap(s => s.firstAudioMs?.values ?? []); return v.length ? `${median(v)} / ${p90(v)}` : '—'; };

const METRICS = [
  ['通话数', s => String(s.length)],
  ['讲解播完 / 开始', s => `${sum(s, x => x.lessons.complete)} / ${sum(s, x => x.lessons.started)}`],
  ['讲解被打断（谁）', s => `${sum(s, x => x.lessons.cut)}（${cutBy(s)}）`],
  ['所有误打断（回声/嗯/旁人/无人）', s => `${sum(s, x => x.cuts.wrong)}（${wrongBy(s)}）`],
  ['重讲同一讲解（判定）', s => judgedSum(s, x => x.retold)],
  ['多余讲解调用', s => String(sum(s, x => x.lessons.extraCalls))],
  ['双重确认', s => String(sum(s, x => x.doubleAck))],
  ['来电者问题被吞（其中听到了）', s => `${sum(s, x => x.swallowed)}（${sum(s, x => x.swallowedHeard)}）`],
  ['"刚才那句我没接上"', s => String(sum(s, x => x.askedAgain))],
  ['旁人说话被接话 / 旁人句数', s => `${sum(s, x => x.bystander.replied)} / ${sum(s, x => x.bystander.lines)}`],
  ['后台未完成就报结果（判定）', s => judgedSum(s, x => x.premature)],
  ['结果复述（判定）', s => judgedSum(s, x => x.repeat)],
  ['作品失败后说做好（判定） / 失败数', s => `${judgedSum(s, x => x.madeAfterFail)} / ${sum(s, x => x.failures)}`],
  ['作品展示', s => String(sum(s, x => x.pictures))],
  ['无人提问时开口', s => String(sum(s, x => x.unprompted))],
  ['首字延迟 p50 / p90 ms', s => latency(s)],
  ['没说出的台词（触发超时）', s => String(sum(s, x => x.lines.skipped))],
];
const runLabel = r => `${r.meta.candidate ?? r.name} ${r.meta.commit?.slice(0, 8) ?? ''} ${r.meta.model ?? ''}`.trim();
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');

const out = [];
if (runs.length > 1) {
  out.push('### A/B（全部回声强度合计）', '', table(['指标', ...runs.map(runLabel)], METRICS.map(([name, f]) => [name, ...runs.map(r => f(r.scores))])), '');
  const echoes = [...new Set(runs.flatMap(r => r.scores.map(s => s.echo)))].sort((a, b) => a - b);
  for (const e of echoes)
    out.push(`### A/B 回声 ${e}`, '', table(['指标', ...runs.map(runLabel)], METRICS.map(([name, f]) => [name, ...runs.map(r => f(r.scores.filter(s => s.echo === e)))])), '');
}
for (const r of runs) {
  const echoes = [...new Set(r.scores.map(s => s.echo))].sort((a, b) => a - b);
  out.push(`### ${runLabel(r)}（${r.name}）`, '', table(['指标', ...echoes.map(e => `回声 ${e}`), '合计'], METRICS.map(([name, f]) => [name, ...echoes.map(e => f(r.scores.filter(s => s.echo === e))), f(r.scores)])), '');
  out.push(table(['场景', '回声', '讲解 播完/开始', '误打断', '吞', '双确认', '接旁人', '提前报', '复述', '失败说好', '首字 p50', '秒'],
    r.scores.map(s => [s.scenario, s.echo, `${s.lessons.complete}/${s.lessons.started}`, s.cuts.wrong, s.swallowed, s.doubleAck, s.bystander.replied,
      s.premature ?? '—', s.repeat ?? '—', s.madeAfterFail ?? '—', s.firstAudioMs.p50 ?? '—', s.seconds ?? '—'])), '');
}
console.log(out.join('\n'));
