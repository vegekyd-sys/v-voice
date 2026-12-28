// A shared Web Mercator viewport. Maps Static renders the base on the server.
// The board uses the same projection for tappable pins and the actual route.
// Coordinate pairs that straddle the date line must stay next to each other.
const width = 400, height = 240;
const radians = Math.PI / 180;
const world = ({lat, lng}) => ({
  x: (lng + 180) / 360,
  y: .5 - Math.asinh(Math.tan(Math.max(-85.051129, Math.min(85.051129, lat)) * radians)) / (2 * Math.PI),
});

export function googleViewport(block, focus = -1, previewLine = []) {
  const selected = block.spots[focus];
  const origin = world(selected ?? block.spots[0]).x;
  const points = [...block.spots, ...(block.here ? [block.here] : []),
    ...(block.route?.line ?? []).map(([lng, lat]) => ({lng, lat}))].map(world);
  for (const p of points) p.x -= Math.round(p.x - origin);
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  const zoom = selected ? 18 : Math.max(0, Math.min(17, Math.floor(Math.log2(Math.min(
    (width - 64) / (right - left), (height - 96) / (bottom - top)) / 256))));
  const scale = 256 * (2 ** zoom);
  const {x, y} = selected ? points[focus] : {x: (left + right) / 2, y: (top + bottom) / 2};
  const lat = Math.atan(Math.sinh((.5 - y) * 2 * Math.PI)) / radians;
  const lng = ((x * 360 + 360) % 360) - 180;
  // The overview image stays put when a different restaurant is selected.
  // Project that line with the image's existing scale, including across the date line.
  if (!block.route) for (const [lng, lat] of previewLine) {
    const point = world({lng, lat});
    point.x -= Math.round(point.x - origin);
    points.push(point);
  }
  const marks = points.map(p => ({x: width / 2 + (p.x - x) * scale, y: height / 2 + (p.y - y) * scale}));
  const n = block.spots.length;
  return {width, height, zoom, center: `${lat.toFixed(7)},${lng.toFixed(7)}`,
    pins: marks.slice(0, n), here: block.here ? marks[n] : null, line: marks.slice(n + (block.here ? 1 : 0))};
}

// Several shops may share a station or even the same building. Separate
// only the numbered buttons. A short leader stays on the exact shop, and
// the bottom strip belongs to Google's logo and map credits.
export function spreadPins({pins, here}) {
  const placed = [];
  for (const point of pins) {
    const usable = ({x, y}) => x >= 24 && x <= width - 24 && y >= 24 && y <= height - 48 &&
      (!here || Math.hypot(x - here.x, y - here.y) >= 36) &&
      placed.every(p => Math.hypot(x - p.x, y - p.y) >= 48);
    let chosen = point;
    if (!usable(point)) {
      const start = here ? Math.atan2(point.y - here.y, point.x - here.x) : -Math.PI / 2;
      search: for (let r = 6; r <= 144; r += 6) {
        for (let i = 0; i < 24; i++) {
          const a = start + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * Math.PI / 12;
          const next = {x: point.x + r * Math.cos(a), y: point.y + r * Math.sin(a)};
          if (usable(next)) { chosen = {...next, anchor: point}; break search; }
        }
      }
    }
    placed.push(chosen);
  }
  return placed;
}
