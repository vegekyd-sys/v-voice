// Reading Poki's answers. Poki answers every look and do with facts as text (docs/ios-core.md §2):
// a header `app: <front app>   read: <time> (<ms> ms)`, notes, and numbered elements such as
// `  12 Button "Search" [x,y,w,h]`. Only the header and the element count are read structurally;
// what the screen means is left to the model that reads it.

export function pokiText(result) {
  return (result?.content ?? []).filter(item => item?.type === 'text').map(item => item.text).join('\n');
}

export function readScreen(result) {
  const text = pokiText(result);
  const lines = text.split('\n');
  const headerLine = lines.find(line => /^app: /u.test(line)) ?? '';
  const header = /^app: (.+?) {3}read: \S+ \((\d+) ms\)/u.exec(headerLine);
  const elements = lines.filter(line => /^[ +~]\s*\d+ \S+/u.test(line)).length;
  return {
    text,
    app: header?.[1] ?? null,
    readMs: header ? Number(header[2]) : null,
    locked: /(^|\n)screen: locked/u.test(text),
    elements,
    isError: result?.isError === true,
    // Poki's screenshot (one pixel per screen point), kept for the model only: never logged.
    picture: pictureOf(result),
  };
}

function pictureOf(result) {
  const item = (result?.content ?? []).find(entry => entry?.type === 'image' && typeof entry.data === 'string' && entry.data);
  return item ? {mimeType: /^image\/(png|jpeg)$/u.test(item.mimeType ?? '') ? item.mimeType : 'image/jpeg', data: item.data} : null;
}

/** Bytes of the screenshot as sent (base64 decoded size), for the timing record. */
export const pictureBytes = screen => screen?.picture ? Math.floor(screen.picture.data.length * 3 / 4) : 0;

/** The screen's text as the operator model reads it beside the screenshot, long answers cut. */
export function screenForModel(screen, limit = 6000) {
  const text = screen.text.length > limit ? screen.text.slice(0, limit) + '\n…(cut)' : screen.text;
  return text;
}

/** The screen as the voice model gets it: element labels without frames, for answering questions. */
export function screenForVoice(screen, limit = 2500) {
  const labels = [];
  for (const line of screen.text.split('\n')) {
    const match = /^[ +~]\s*\d+ (\S+) "([^"]*)"/u.exec(line);
    if (match && match[2].trim()) labels.push(match[2].trim());
  }
  let out = '';
  for (const label of labels) {
    if (out.length + label.length + 1 > limit) { out += '\n…'; break; }
    out += (out ? '\n' : '') + label;
  }
  return out;
}
