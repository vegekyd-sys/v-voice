// 2026-12-31 tariff. Weekdays 09–12 and 14–18 Beijing time, excluding public
// holidays. Never extend the peak surcharge past a reviewed holiday calendar.
export function isReactionPeak(at) {
  const date = new Date(at + 8 * 3600_000),
    day = date.toISOString().slice(0, 10);
  if (day < '2026-12-31' || day > '2027-12-31' || [0, 6].includes(date.getUTCDay())) return false;
  if (/^2027-(?:01-0[1-3]|02-(?:0[5-9]|1[0-3])|04-0[3-5]|05-0[1-5]|06-09|09-15|10-0[1-7])$/.test(day))
    return false;
  const h = date.getUTCHours();
  return (h >= 9 && h < 12) || (h >= 14 && h < 18);
}

export function flashUnits(usage, at, prefix = 'flash') {
  const prompt = usage?.prompt_tokens,
    output = usage?.completion_tokens;
  const cached = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens;
  if (
    ![prompt, output, cached].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000) ||
    cached > prompt ||
    !prompt ||
    (usage?.prompt_cache_miss_tokens != null && usage.prompt_cache_miss_tokens !== prompt - cached)
  )
    return null;
  const key = prefix + (isReactionPeak(at) ? 'Peak' : '');
  return {[key + 'Input']: prompt - cached, [key + 'Cached']: cached, [key + 'Output']: output};
}
