// How a page of the board is drawn smaller to fit its panel (ui/board.jsx useFit),
// kept apart from the page itself so that it can be tested without a browser.

/**
 * The zoom at which a page fits a panel `room` high: tried at `start` (full size
 * unless the panel asks for a bigger page, as the classroom does), then
 * smaller, never below `least`. `measure(zoom)` draws the page at that zoom and
 * returns its height. The zoom of the last pass is returned without being drawn.
 */
export function fitZoom({measure, room, least, passes = 4, start = 1}) {
  let zoom = start, over = null, fits = false;
  for (let pass = 0; pass < passes; pass++) {
    const height = measure(zoom);
    if (height <= room + 1) { fits = true; break; }
    over = zoom;
    if (zoom <= least) break;
    zoom = Math.max(least, zoom * Math.max(.72, Math.sqrt(room / height) * .99));
  }
  // A page asked to be drawn bigger than full size can lay itself out differently when bigger (a flow
  // stands its nodes up when it has less room): shrinking by its height overshoots, so the zoom that
  // fitted is raised again, halving the gap to the last one that did not, while it still fits.
  if (start > 1 && fits && over && over > zoom) {
    let low = zoom, high = over;
    for (let pass = 0; pass < 5 && high - low > .03; pass++) {
      const mid = (low + high) / 2;
      if (measure(mid) <= room + 1) low = mid; else high = mid;
    }
    zoom = low;
  }
  return zoom;
}

/**
 * Within one panel and one set of pieces, a page's zoom only goes down.
 * Some pieces lay themselves out by their own width (a flow stands its nodes in
 * a row when there is room, else one under another): drawn smaller, the page
 * gives them more room. At the edge of such a layout the page fitted at full
 * size only while it was drawn smaller; drawn full size, the flow stood up, the
 * page no longer fitted and was drawn smaller again, and so on: the whole page
 * flipped between two sizes about twice a second (call of 12-11, a flow on a
 * page that a list had just made too tall). Held at the smaller size it stays.
 * A new panel size or a piece put on or taken off the page fits it afresh.
 */
export function createZoomHold() {
  let panel = null, low = 1;
  return {
    /** The zoom to draw at, given what the page asks for now (`zoom`) in `panel` (any key for the panel's size). */
    settle(next, zoom) {
      if (next !== panel) { panel = next; low = zoom; return zoom; }
      low = Math.min(low, zoom);
      return low;
    },
    /** The page's pieces changed: the next fit starts afresh. */
    reset() { panel = null; low = 1; },
  };
}

// Galleries must not subtract each other's rendered heights: they can all
// switch to fewer rows, see the space freed by their neighbours and switch
// straight back. Share the remaining height between their grid rows instead.
export function galleryBudget({room, gap, rows, pieces}) {
  let reach = -Infinity;
  for (const [top, bottom] of [...pieces].sort((a, b) => a[0] - b[0])) {
    if (top >= reach) room -= bottom - top + gap;
    else if (bottom > reach) room -= bottom - reach;
    reach = Math.max(reach, bottom);
  }
  return Math.floor((room - gap * (rows - 1)) / rows);
}

// Design in board pixels, not screen pixels: during an ordinary call the
// conversation shares the width; in class the captions take some height.
export function wideBoardScale(width, height) {
  if (width < 760 || height < 330) return 1;
  return Math.max(1, Math.min(width / 820, height / 445, 4));
}

// Estimate how much room the headings and values want before laying the
// page out. CJK glyphs occupy about an em, Latin letters and digits less.
// Bound the influence of one long sentence: it can wrap. No text measurement
// or synchronous browser layout on speech/pointer updates.
function textWidth(value) {
  let width = 0;
  for (const ch of String(value).replaceAll('*','')) width += /[\x00-\x7f]/u.test(ch) ? .56 : 1;
  return width;
}

export function gridSpace(block) {
  const vs = block.t === 'versus';
  const labels = vs ? block.items.map(row => (row.icon || '') + row.h) : block.rows.map(row => row[0]).concat(block.cols[0]);
  const columns = vs ? block.sides.map((s,i) => [(s.icon || '') + s.h, ...block.items.map(r => r.cells[i])])
    : block.cols.slice(1).map((h,i) => [h, ...block.rows.map(r => r[i + 1])]);
  const label = Math.ceil(Math.min(7, Math.max(3.5, ...labels.map(s => textWidth(s) + 1))) * 15);
  const wants = columns.map(([head, ...values]) =>
    Math.min(12, Math.max(4, textWidth(head) * 1.12, ...values.map(textWidth))));
  const preferred = label + Math.ceil(wants.reduce((sum, w) => sum + w + 1.45, 0) * 16);
  // A comparison can split into horizontal bands on a narrow page.
  // Keep about half the widest cell plus its gutter on each line.
  const minimum = Math.ceil(Math.max(4.2, Math.max(...wants) / 2 + 1.3) * 15);
  return {preferred, label, minimum};
}

// Keep the original column indices for the pointer. Balance bands to
// avoid a final option by itself, even for odd numbers of columns.
export function comparisonBands(count, space, width) {
  const fit = width ? Math.max(2, Math.floor((width - space.label) / space.minimum)) : count;
  const rows = Math.max(1, Math.min(Math.floor(count / 2), Math.ceil(count / fit)));
  const bands = [];
  let index = 0;
  for (let r = 0; r < rows; r++) {
    const length = Math.ceil((count - index) / (rows - r));
    bands.push(Array.from({length}, () => index++));
  }
  return bands;
}
