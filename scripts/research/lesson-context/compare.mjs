#!/usr/bin/env node
// Puts several benchmark runs side by side (bench.mjs results): one column per arm of each run, named on the command
// line, overall and for the moments where the writer really answered in the call (`real`) apart from the others.
//
//   node compare.mjs base=run1j.private.json:base v1=run1j.private.json:shared v2=run2j.private.json:shared ...
import {readFileSync} from 'node:fs';

const columns = process.argv.slice(2).map(spec => {
  const [name, rest] = spec.split('='), [file, arm] = rest.split(':');
  const value = JSON.parse(readFileSync(file, 'utf8'));
  return {name, rows: (value.results ?? value).map(row => ({id: row.id, real: row.real, answers: row.arms?.[arm] ?? []}))};
});
const keys = ['overall', 'follows', 'new_value', 'repeats_heard', 'reraises_rejected', 'context_error'];
const stats = (rows, pick = () => true) => {
  const answers = rows.filter(pick).flatMap(row => row.answers), graded = answers.filter(a => a.grade);
  const mean = key => graded.length ? graded.reduce((n, a) => n + Number(a.grade[key] ?? 0), 0) / graded.length : NaN;
  const ms = answers.filter(a => a.ok).map(a => a.ms).sort((a, b) => a - b);
  return {n: graded.length, ...Object.fromEntries(keys.map(key => [key, mean(key)])), inputChars: answers.reduce((n, a) => n + (a.inputChars ?? 0), 0) / Math.max(1, answers.length),
    p50: ms[Math.floor(ms.length / 2)], p90: ms[Math.floor(ms.length * 0.9)]};
};
const table = (title, pick) => {
  const all = columns.map(column => ({name: column.name, ...stats(column.rows, pick)}));
  console.log(`\n${title}`);
  console.log(['', ...all.map(c => c.name)].join('\t'));
  for (const key of ['n', ...keys, 'inputChars', 'p50', 'p90']) console.log([key, ...all.map(c => Number.isFinite(c[key]) ? (Number.isInteger(c[key]) ? c[key] : c[key].toFixed(2)) : '-')].join('\t'));
};
table('All moments', () => true);
table('Moments where the writer really answered', row => row.real);
table('Moments chosen from the call (writer not called there)', row => !row.real);
// Per moment: the mean overall of each column, to see where they differ.
console.log('\nPer moment (mean overall)');
console.log(['id', ...columns.map(c => c.name)].join('\t'));
for (const row of columns[0].rows) console.log([row.id, ...columns.map(c => { const r = c.rows.find(x => x.id === row.id); const g = (r?.answers ?? []).filter(a => a.grade); return g.length ? (g.reduce((n, a) => n + a.grade.overall, 0) / g.length).toFixed(1) : '-'; })].join('\t'));
