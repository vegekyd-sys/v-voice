// One grammar for a named picture. Only its display name is speech, never its search query.
export function albumPicture(show) {
  const match = /^图集[：:]\s*加一张\s*(.{1,32}?)\s*[（(]搜\s*(.{1,40}?)[）)]$/u.exec(show);
  if (!match?.[1].trim() || !match[2].trim()) return null;
  return {h: match[1], img: match[2]};
}
