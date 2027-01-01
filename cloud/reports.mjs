import {models} from './catalog.mjs';

export function groupSummary(grouped) {
  const summary = [],
    totals = new Map();
  for (const {service, ...row} of grouped) {
    summary.push(row);
    const key = service ?? row.kind;
    if (!Object.hasOwn(models, key)) continue;
    const total = totals.get(key) ?? {
      kind: key,
      count: 0,
      cost: 0,
      delta: 0,
      correction: 0,
      shortfall: 0,
      review: 0,
    };
    if (service) total.correction += row.delta;
    else Object.assign(total, row);
    totals.set(key, total);
  }
  const serviceTotals = [...totals.values()].map((r) => ({...r, net: r.delta + r.correction}));
  return {summary, serviceTotals};
}
