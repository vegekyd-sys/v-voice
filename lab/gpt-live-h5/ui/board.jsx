// The call board: V's sketchbook page beside the conversation. Blocks are
// pieces of paper; V's pen (the one strong colour) rings, underlines and ticks
// things as its voice reaches them, and items V has written but not yet said
// stay in pencil. Renders a scene from board-scene.mjs. Every string is plain
// text. Editable sections are checked data trees, never raw HTML.
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {BoardApp} from './board-app.jsx';
import {markupTargets, normalizeMarkup, paperProps} from '../board-markup.mjs';
import {modelStep} from '../board-model.mjs';
import {photoName, placeCards, scenePictures, edgeId, flowArrangement, flowGeometry, galleryLayout, heroPhoto, markedBlocks, scalePositions} from '../board-scene.mjs';
import {MARK_PATHS, arrow, fitPath, pointer, ring, tilt, underline} from '../board-sketch.mjs';
import {arcAnchor, arcPath, axesLayout, compileFormula, dotLayout, formulaPath, graphAnchor, seriesPoints, smoothPath} from '../board-plot.mjs';
import {comparisonBands, createZoomHold, fitZoom, galleryBudget, gridSpace, wideBoardScale} from '../board-fit.mjs';
import {Work} from './board-work.jsx';
import {Viewer, pagePictures} from './board-viewer.jsx';
import {googleViewport, spreadPins} from '../google-viewport.mjs';
import {callLink, distanceLabel, googleDetailLink, routeLink, sketchMap} from '../place-links.mjs';

// One pen stroke over its target. CSS sizes the box; the path is fitted to the
// box's real size once it is known, and `pathLength` lets CSS draw it on.
// (`box`: the element's size is known, {width, height}, and `d` is already in its pixels, not the 100 x 100 box.)
function Stroke({d, className, box = null, ...rest}) {
  const ref = useRef(null);
  const [size, setSize] = useState(null);
  useLayoutEffect(() => {
    const element = ref.current;
    const read = () => {
      const width = Math.round(element.clientWidth), height = Math.round(element.clientHeight);
      if (width && height) setSize(old => old && old.width === width && old.height === height ? old : {width, height});
    };
    read();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <svg ref={ref} className={className} {...rest} viewBox={box ? `0 0 ${box.width} ${box.height}` : size ? `0 0 ${size.width} ${size.height}` : '0 0 100 100'} aria-hidden="true">
      {box ? <path d={d} pathLength="1" /> : size && <path d={fitPath(d, size.width, size.height)} pathLength="1" />}
    </svg>
  );
}
const Mark = ({kind, seed}) => MARK_PATHS[kind] ? <Stroke className={`board-mark board-mark-${kind}`} d={MARK_PATHS[kind](seed)} /> : null;
const wraps = kind => kind === 'ring' || kind === 'underline';
const leads = kind => kind === 'check' || kind === 'cross' || kind === 'star';

// What every focusable item shares: pencil until V's voice reaches it, and the
// pen pointing at the one V is on now. (A plain function, safe inside loops.)
function itemState(view, block, item) {
  const id = `${block.id}/${item.id}`;
  return {id, now: view.focus === id, props: {'data-ink': String(!view.ahead.has(id)), 'data-now': view.focus === id || undefined, 'data-reveal': view.reveal?.id === id && !view.reveal.cell || undefined, 'data-direct': view.guide?.id === id && !view.guide.cell && view.guide.pin == null || undefined, 'data-anchored': item.q ? 'true' : undefined}};
}
// A few words V wants to stand out are written between two asterisks; the page
// goes over them with the highlighter. A stray asterisk is not shown.
function em(value) {
  const text = String(value ?? '');
  if (!text.includes('*')) return text;
  return text.split(/\*\*(.+?)\*\*/u).map((part, index) => index % 2 ? <mark key={index} className="board-em">{part}</mark> : part.replaceAll('*', ''));
}
const Pen = ({seed}) => <Stroke className="board-pen" d={pointer(seed)} />;
// The words that carry an item, with the marker swipe behind them while V is
// on it and any mark the director asked for.
function Key({item, seed, children}) {
  return (
    <strong className="board-key">
      <span className="board-swipe" aria-hidden="true" />
      <span className="board-key-text">{children}</span>
      {wraps(item.mark) && <Mark kind={item.mark} seed={seed} />}
    </strong>
  );
}
// A picture on the page opens large when tapped or clicked (view.enlarge):
// pictures in a crowded page can be small. Its name is the item's words.
const plain = value => String(value ?? '').replaceAll('*', '');
// (`query`: what was searched for, for a photograph the board found: how the call's shelf knows it.)
function opener(enlarge, src, name, {query = ''} = {}) {
  if (!enlarge || !src) return {};
  const open = event => enlarge(event.currentTarget);
  return {role: 'button', tabIndex: 0, 'aria-label': `放大：${plain(name)}`, 'data-enlarge': 'true', 'data-name': plain(name), ...(query ? {'data-query': query} : {}), onClick: open,
    onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(event); } }};
}
// The picture of the thing an item is about, fetched through the Voice
// service like a photo block. Nothing is shown when none is found.
// A hand-drawn ring round a box: a little wobbly, overshooting where it began.
function handRing(cx, cy, rx, ry, seed) {
  let random = 0;
  for (const char of seed) random = (random * 31 + char.charCodeAt(0)) % 997;
  const wob = index => Math.sin(random + index * 1.7) * .05, start = -2.3, points = [];
  for (let step = 0; step <= 26; step++) {
    const t = step / 26, angle = start + t * Math.PI * 2.12, grow = 1 + wob(step) + t * .04;
    points.push(`${Math.round(cx + Math.cos(angle) * rx * grow)} ${Math.round(cy + Math.sin(angle) * ry * grow)}`);
  }
  return 'M' + points.join(' L');
}
// The places pinned on a picture (scene.pins; the canvas), laid over it: the one V is on is ringed and
// named, and marked for the page's pointer ([data-aim], see Sheet); the others are not shown, so the
// picture never fills with old circles. `ratio` is the picture's own shape: it is shown whole inside its
// frame, and a place is a part of the picture, not of the frame. Nothing is drawn on a picture too
// small to point at.
// The viewer reuses the checked React artwork of this placement. The same
// asset printed elsewhere can have different annotations. No DOM parsing.
const inkByPlane=new WeakMap();
function Pins({pins, ratio, view, artwork}) {
  const ref = useRef(null);
  const [size, setSize] = useState(null);
  useLayoutEffect(() => {
    const element = ref.current;
    const read = () => { const width = Math.round(element.clientWidth), height = Math.round(element.clientHeight); if (width && height) setSize(old => old && old.width === width && old.height === height ? old : {width, height}); };
    read();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  let drawn = null;
  if (size && (artwork || size.width >= 100 || size.width >= 24 && view.guide && pins.includes(view.pin))) {
    const w = Math.min(size.width, size.height * ratio), h = w / ratio, x = (size.width - w) / 2, y = (size.height - h) / 2;
    const box = pin => ({x1: x + pin.box[0] / 1000 * w, y1: y + pin.box[1] / 1000 * h, x2: x + pin.box[2] / 1000 * w, y2: y + pin.box[3] / 1000 * h});
    const on = pins.includes(view.pin) ? view.pin : null, at = on && box(on);
    drawn = (
      <>
        {artwork && <span className="paper-ink-plane" ref={el=>{if(el)inkByPlane.set(el,artwork);}} style={{left:x,top:y,width:w,height:h}}>{artwork}</span>}
        <svg viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden="true">
          {pins.filter(pin => pin.kind === 'ring').map((pin, index) => { const b = box(pin); return <path key={index} className="board-pin-ring" pathLength="1" data-on={pin === on || undefined} d={handRing((b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2, Math.max(12, (b.x2 - b.x1) / 2 + 5), Math.max(12, (b.y2 - b.y1) / 2 + 5), pin.q)} />; })}
        </svg>
        {size.width >= 100 && pins.filter(pin => pin.h).map((pin, index) => { const b = box(pin), above = b.y1 > 44; return <span key={index} className="board-pin-tag" data-on={pin === on || undefined} data-below={!above || undefined} style={{left: Math.min(size.width - 40, Math.max(40, (b.x1 + b.x2) / 2)), top: above ? b.y1 - 12 : b.y2 + 12}}>{pin.h}</span>; })}
        {at && <i className="board-pin-aim" data-aim="true" style={on.kind === 'point' ? {left: (at.x1 + at.x2) / 2, top: (at.y1 + at.y2) / 2} : {left: (at.x1 + at.x2) / 2 + (at.x2 - at.x1) * .36 + 4, top: (at.y1 + at.y2) / 2 + (at.y2 - at.y1) * .36 + 4}} />}
      </>
    );
  }
  return <span className="board-pins" ref={ref}>{drawn}</span>;
}
// (`open`: shown large, where it is; `onOpen`: a tap on the small picture opens it there instead of over the page.)
function Thumb({query, name, view, seed, artwork, onGone, onShape, open = false, onOpen = null}) {
  const [src, setSrc] = useState(null);
  const [gone, setGone] = useState(false);
  const [ratio, setRatio] = useState(0);
  // (`version`: the service replaced this picture, it was not the thing: the new one is asked for.)
  const version = view.loadPhoto?.version?.(query) ?? 0;
  useEffect(() => {
    let live = true;
    setSrc(null); setGone(false); setRatio(0);
    const lost = () => { if (live) { setGone(true); onGone?.(); } };
    Promise.resolve(view.loadPhoto?.(query)).then(url => { if (live) { if (url) setSrc(url); else lost(); } }, lost);
    return () => { live = false; };
  }, [query, version]);
  if (gone || view.photos?.get?.(query)?.wrong) return null;
  // (Picked by the caller: the one V takes "this one" to be.)
  const picked = Boolean(view.picked) && view.photos?.get?.(query)?.id === view.picked;
  // The same source can be printed several times. A directed landmark
  // must create only one aim and one ring, on the addressed instance.
  const owner=seed.replace(/:side\d+$/u,'');
  const pins = (view.pins ?? []).filter(pin => pin.img === query &&
    (!view.guide || pin!==view.pin || view.guide.id===owner));
  const act = onOpen && !open && src ? {role: 'button', tabIndex: 0, 'aria-label': `放大：${plain(name ?? photoName(query))}`, 'data-enlarge': 'true', onClick: onOpen, onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(); } }} : opener(view.enlarge, src, name ?? photoName(query), {query});
  return (
    <span className="board-thumb" data-ready={String(Boolean(src))} data-open={open || undefined} data-picked={picked || undefined} data-pinned={pins.length ? 'true' : undefined} data-guided={view.guide && pins.includes(view.pin) || undefined} style={{'--tilt': open ? '0deg' : tilt(seed + ':img', 3) + 'deg', ...(ratio ? {'--shape': Math.min(2.2, Math.max(.6, ratio))} : {})}} {...act}>
      {src && <img src={src} alt={photoName(query)} decoding="async" onLoad={event => { const {naturalWidth: width, naturalHeight: height} = event.currentTarget; if (width && height) { setRatio(width / height); onShape?.(width / height); } }} />}
      {src && ratio > 0 && (pins.length > 0 || artwork) && <Pins pins={pins} ratio={ratio} view={view} artwork={artwork} />}
    </span>
  );
}
// The narrow layout replaces the board with chat history. Keep its pictures
// accessible here with the same loader and full-screen viewer as the board.
export function ConversationPhotos({scene,canvas,loadPhoto,works}) {
  const [viewer,setViewer] = useState(null);
  const strip = useRef(null);
  const queries = new Set(scenePictures(scene));
  for (const zone of canvas?.zones ?? []) for (const query of scenePictures(zone)) queries.add(query);
  const enlarge = element => {
    const items = pagePictures(strip.current);
    const start = items.findIndex(item => item.element === element);
    if (start >= 0) setViewer({items,start});
  };
  if (!queries.size) return null;
  return <><div className="conversation-photos" aria-label="通话图片" ref={strip}>
    {[...queries].map(query => <Thumb key={query} query={query} name={query} view={{loadPhoto,enlarge}} seed={query} />)}
  </div>{viewer && <Viewer {...viewer} works={works} onClose={() => setViewer(null)} />}</>;
}

// The canvas: of a list's pictures, one is shown large, where it is in the list - the one V is on, or
// was last on; once V has stopped, any the caller taps. One is always large (the first, before V has
// got to any), so the page keeps its height while V goes from one to the next. Returns the id of
// that item, a way to pick another, and a ref for the list: what moves when the large one changes
// is carried there from where it was (the picture grows out of its small self, the others slide).
function useOpenPicture(block, view) {
  const pictured = view.canvas ? block.items.filter(item => item.img) : [];
  const led = pictured.find(item => view.focus === `${block.id}/${item.id}`)?.id ?? null;
  const [held, setHeld] = useState(null), [picked, setPicked] = useState(null);
  useEffect(() => { if (led) { setHeld(led); setPicked(null); } }, [led]);
  const open = pictured.find(item => item.id === (picked ?? led ?? held))?.id ?? pictured[0]?.id ?? null;
  const ref = useRef(null), before = useRef(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host || !pictured.length) return;
    const rects = new Map([...host.children].map(row => { const r = row.getBoundingClientRect(), t = row.querySelector(':scope > .board-thumb')?.getBoundingClientRect(); return [row, {x: r.left, y: r.top, t: t ? {x: t.left - r.left, y: t.top - r.top, w: t.width, h: t.height} : null}]; }));
    const old = before.current;
    before.current = {open, rects};
    if (!old || old.open === open || typeof host.animate !== 'function' || typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const zoom = Number(host.closest('.board-body')?.style.zoom) || 1, timing = {duration: 520, easing: 'cubic-bezier(.2, .9, .25, 1)'};
    for (const [row, next] of rects) {
      const was = old.rects.get(row);
      if (!was) continue;
      const dx = (was.x - next.x) / zoom, dy = (was.y - next.y) / zoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) row.animate([{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}], timing);
      const thumb = row.querySelector(':scope > .board-thumb');
      if (thumb && was.t && next.t && next.t.w && next.t.h && Math.abs(was.t.w - next.t.w) > 2) thumb.animate([{transformOrigin: '0 0', transform: `translate(${(was.t.x - next.t.x) / zoom}px, ${(was.t.y - next.t.y) / zoom}px) scale(${was.t.w / next.t.w}, ${was.t.h / next.t.h})`}, {transformOrigin: '0 0', transform: 'none'}], timing);
    }
  });
  return {open, pick: setPicked, ref};
}
// A number that is counted up to as it appears (whole numbers only; anything else is shown as written).
function Figure({value, on}) {
  const whole = /^\d{1,7}$/u.test(String(value)), goal = whole ? Number(value) : 0;
  const [shown, setShown] = useState(whole && on ? goal : 0);
  useEffect(() => {
    if (!whole || !on) return;
    if (typeof requestAnimationFrame !== 'function') { setShown(goal); return; }
    let frame, start = null;
    const step = time => { start ??= time; const part = Math.min(1, (time - start) / 650); setShown(Math.round(goal * (1 - (1 - part) ** 3))); if (part < 1) frame = requestAnimationFrame(step); };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [whole, on, goal]);
  return whole ? shown : em(value);
}
const sameTitle = (a, b) => Boolean(a && b && String(a).replace(/\s/gu, '') === String(b).replace(/\s/gu, ''));
// A side question can retitle the *same* scene, even without a new serial.
// Keep the original lesson heading when embedded, or the program's own
// title when it was the first thing on a blank sheet.
const sheetHeading = (scene, app) => app ? (!app.fromBlank && app.page?.title) || app.title : scene.title;
const Heading = ({block}) => block.h ? <h3 className="board-h"><span>{block.h}</span></h3> : null;

function List({block, view, ordered}) {
  if (block.look === 'gallery' && !ordered) return <Gallery block={block} view={view} />;
  const Tag = ordered ? 'ol' : 'ul';
  const picture = useOpenPicture(block, view);
  return (
    <>
      <Heading block={block} />
      <Tag className={ordered ? 'board-steps' : 'board-list'} ref={picture.ref} data-many={block.items.length > 6 && !picture.open || undefined} style={{'--half': Math.ceil(block.items.length / 2)}}>
        {block.items.map((item, index) => {
          const state = itemState(view, block, item);
          return (
            <li key={item.id} {...state.props} data-open={item.id === picture.open || undefined}>
              <span className="board-lead" aria-hidden={!ordered || undefined}>
                {ordered ? <><Stroke className="board-badge-ring" d={ring(state.id + ':n')} /><b>{index + 1}</b></>
                  : leads(item.mark) ? <Mark kind={item.mark} seed={state.id} />
                  : item.icon ? <span className="board-icon">{item.icon}</span> : <i className="board-dash" />}
              </span>
              <div className="board-item">
                <Key item={item} seed={state.id}>{ordered && item.icon ? item.icon + ' ' : ''}{em(item.h)}</Key>
                {item.d && <span>{em(item.d)}</span>}
              </div>
              {item.img && <Thumb query={item.img} name={item.h} view={view} seed={state.id} open={item.id === picture.open} onOpen={picture.open ? () => picture.pick(item.id) : null} />}
            </li>
          );
        })}
      </Tag>
    </>
  );
}

// The pictures the caller asked to see, large and whole: each keeps its own
// shape, set in rows of one height that fill the width (galleryLayout), each
// named under it. A row break is an empty item, so a picture whose row
// changes keeps its place in the list and is not loaded again.
const GALLERY_GAP = 14;
const shapeOf = ratio => Math.min(2.4, Math.max(.5, ratio || 4 / 3));
// Read every gallery together while useFit has the page at zoom 1. Reading
// the fitted width instead made three pictures change from one row to two
// when enlarged, which shrank the page and put them back on one row.
function measureGalleries(page, room, galleries) {
  if (!galleries.size) return;
  const style = getComputedStyle(page), gap = parseFloat(style.rowGap) || 0;
  // Count neighbours on the same grid row just once. A gallery spans the
  // page unless explicitly grouped with other blocks in a .board-row.
  const rows = new Set();
  for (const list of galleries.keys()) rows.add(list.closest('.board-row') ?? list.closest('.board-block'));
  const pieces = Array.from(page.children).filter(child => !rows.has(child) && !child.classList.contains('board-pointer') && child.offsetHeight);
  const budget = galleryBudget({
    room: room - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    gap, rows: rows.size,
    pieces: pieces.map(child => [child.offsetTop, child.offsetTop + child.offsetHeight]),
  });
  for (const [list, read] of galleries) read(list.clientWidth, budget - list.offsetTop);
}

function useGalleryRoom(galleries, searches) {
  const ref = useRef(null);
  const [room, setRoom] = useState({width: 0, budget: Infinity, label: 0});
  useLayoutEffect(() => {
    const list = ref.current;
    galleries.set(list, (width, budget) => {
      // Keep the tallest label for these pictures at this width: line wrapping
      // must not feed back into the row height (11/21).
      let label = 0;
      for (const item of list.querySelectorAll(':scope > li:not(.board-gallery-break)')) {
        label = Math.max(label, item.offsetHeight - (item.querySelector('.board-thumb')?.offsetHeight ?? 0) + (parseFloat(getComputedStyle(item).marginBottom) || 0));
      }
      const measured = Math.round(label);
      setRoom(old => {
        const label = old.searches === searches && old.width === width ? Math.max(old.label, measured) : measured;
        return old.searches === searches && old.width === width && old.budget === budget && old.label === label
          ? old : {searches, width, budget, label};
      });
    });
    return () => galleries.delete(list);
  }, [galleries, searches]);
  return [ref, room];
}
function Gallery({block, view}) {
  // A picture that could not be found takes its name with it: no empty frame in the grid.
  // Kept by what was searched for, not by the item's id: the director redraws a gallery
  // ("show me more") and reuses ids, and a new picture under an old id that had failed was
  // hidden although it was found (11/20). When the gallery is drawn again with other
  // searches, the ones that failed are tried again; those the service has said have no
  // picture (loadPhoto.missing) are left out at once, with no frame appearing first.
  const searches = block.items.map(item => item.img ?? '').join('\n');
  const [missing, setMissing] = useState(() => ({searches, failed: new Set()}));
  const failed = missing.searches === searches ? missing.failed : new Set();
  const gone = item => failed.has(item.img) || Boolean(view.loadPhoto?.missing?.(item.img));
  // Each picture's shape once it has loaded; until then it is held as 4:3.
  const [shapes, setShapes] = useState({});
  const [ref, room] = useGalleryRoom(view.galleries, searches);
  const shown = block.items.filter(item => item.img && !gone(item));
  const roomy = room.width >= 560;
  const {rows, height} = galleryLayout(shown.map(item => shapeOf(shapes[item.id])), room.width,
    {height: roomy ? 380 : 260, floor: roomy ? 150 : 110, gap: GALLERY_GAP, budget: room.budget, label: room.label || (roomy ? 56 : 44)});
  const breaks = new Set(rows.slice(0, -1).map(row => row.at(-1)));
  return (
    <>
      <Heading block={block} />
      <ul className="board-gallery" ref={ref} style={{'--gap': GALLERY_GAP + 'px', '--cap': height + 'px'}}>
        {shown.flatMap((item, index) => {
          const state = itemState(view, block, item);
          const picture = (
            <li key={item.id} {...state.props} style={{'--shape': shapeOf(shapes[item.id])}}>
              <Thumb query={item.img} name={item.h} view={view} seed={state.id}
                onGone={() => setMissing(old => ({searches, failed: new Set(old.searches === searches ? old.failed : []).add(item.img)}))}
                onShape={ratio => setShapes(old => old[item.id] === ratio ? old : {...old, [item.id]: ratio})} />
              <div className="board-item">
                <Key item={item} seed={state.id}>{em(item.h)}</Key>
                {item.d && <span>{em(item.d)}</span>}
              </div>
            </li>
          );
          return breaks.has(index) ? [picture, <li key={`${item.id}:break`} className="board-gallery-break" aria-hidden="true" />] : [picture];
        })}
      </ul>
    </>
  );
}

const CARD_TONES = ['lilac', 'butter', 'sky', 'peach'];
function cellTargets(view, block, row, column) {
  const at = g => g?.cell && g.id.split('/')[0] === block.id && g.cell[0] === row && g.cell[1] === column || undefined;
  return {'data-direct':at(view.guide), 'data-reveal':at(view.reveal)};
}

function Compare({block, view}) {
  return (
    <>
      <Heading block={block} />
      <div className="board-compare" data-cols={block.cols.length}>
        {block.cols.map((col, index) => {
          const state = itemState(view, block, col);
          return (
            <section key={col.id} {...state.props} data-tone={CARD_TONES[index % CARD_TONES.length]} style={{'--tilt': tilt(state.id, 1.4) + 'deg'}}>
              {col.img && <Thumb query={col.img} name={col.h} view={view} seed={state.id} />}
              <header>
                {leads(col.mark) && <span className="board-lead"><Mark kind={col.mark} seed={state.id} /></span>}
                <Key item={col} seed={state.id}>{col.icon ? col.icon + ' ' : ''}{em(col.h)}</Key>
                {col.tag && <em style={{'--tilt': tilt(state.id + ':tag', 5) - 4 + 'deg'}}>{col.tag}</em>}
              </header>
              <ul>{col.points.map((point, at) => <li key={at} {...cellTargets(view,block,index,at)}>{em(point)}</li>)}</ul>
            </section>
          );
        })}
      </div>
    </>
  );
}

function Stats({block, view}) {
  return (
    <dl className="board-stats">
      {block.items.map(item => {
        const state = itemState(view, block, item);
        return (
          <div key={item.id} {...state.props}>
            <dd>
              <span className="board-figure"><b><Figure value={item.value} on={!view.ahead.has(state.id)} /></b>{wraps(item.mark) && <Mark kind={item.mark} seed={state.id} />}{leads(item.mark) && <span className="board-lead"><Mark kind={item.mark} seed={state.id} /></span>}</span>
              {item.unit && <i>{item.unit}</i>}
            </dd>
            <dt>{item.icon ? item.icon + ' ' : ''}{em(item.label)}</dt>
            {item.note && <small>{em(item.note)}</small>}
          </div>
        );
      })}
    </dl>
  );
}

function Bars({block, view}) {
  const top = Math.max(...block.items.map(item => item.value), 0) || 1;
  return (
    <>
      <Heading block={block} />
      <ul className="board-bars">
        {block.items.map(item => {
          const state = itemState(view, block, item);
          return (
            <li key={item.id} {...state.props} data-top={item.value === top || undefined}>
              <span className="board-bar-label">{em(item.label)}</span>
              <span className="board-bar-track"><i style={{width: Math.max(3, item.value / top * 100) + '%', '--tilt': tilt(state.id, .8) + 'deg'}} /></span>
              <span className="board-bar-value">{item.value}{block.unit ?? ''}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Table({block, view}) {
  return (
    <>
      <Heading block={block} />
      <div className="board-table-scroll" data-preferred={gridSpace(block).preferred}>
        <table className="board-table">
          <thead><tr>{block.cols.map((col, index) => <th key={index} {...cellTargets(view,block,-1,index)} scope="col"><span>{col}</span></th>)}</tr></thead>
          <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, index) => index ? <td key={index} {...cellTargets(view,block,at,index)}><span>{cell}</span></td> : <th key={index} {...cellTargets(view,block,at,index)} scope="row"><span>{cell}</span></th>)}</tr>)}</tbody>
        </table>
      </div>
    </>
  );
}

// How wide an element is on screen, so a diagram can be laid out in real pixels.
function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current, read = () => setWidth(Math.round(element.clientWidth));
    read();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}
// Each node's box as laid out (before its tilt), so the arrows can end outside it.
function useNodeSizes(ref, key) {
  const [sizes, setSizes] = useState({});
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const read = () => {
      const next = {};
      for (const node of box.querySelectorAll(':scope > .board-node')) if (node.offsetWidth) next[node.dataset.node] = {w: node.offsetWidth, h: node.offsetHeight};
      setSizes(old => Object.keys(next).length === Object.keys(old).length && Object.entries(next).every(([id, {w, h}]) => old[id]?.w === w && old[id]?.h === h) ? old : next);
    };
    read();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(read);
    for (const node of box.querySelectorAll(':scope > .board-node')) observer.observe(node);
    return () => observer.disconnect();
  }, [key]);
  return sizes;
}
function Flow({block, view}) {
  const [ref, width] = useWidth();
  const pictured = block.nodes.some(node => node.img);
  const {shape, layers, position} = flowArrangement(block.nodes, block.edges, width);
  // The nodes are measured once drawn; the arrows run between their edges, and the block is
  // tall enough to leave every arrow a length one can see (flowGeometry).
  const sizes = useNodeSizes(ref, `${width}:${shape}:${block.nodes.map(node => node.id).join()}`);
  const {height, at, arrows} = flowGeometry({shape, layers, position, edges: block.edges, width, sizes, pictured});
  return (
    <>
      <Heading block={block} />
      <div className="board-flow" data-shape={shape} data-pictured={pictured || undefined} ref={ref} style={{height}}>
        {width > 0 && arrows.map(({from, to, label, start, end, mid}, index) => {
          const ink = !view.ahead.has(edgeId(block, from, to));
          // Keyed on its state, so the arrow is drawn afresh when V gets to it.
          return (
            <React.Fragment key={`${index}:${ink}`}>
              <Stroke className="board-arrow" box={{width, height}} data-ink={String(ink)} d={arrow(`${block.id}:${from}:${to}`, [start.x, start.y], [end.x, end.y], 12)} />
              {label && <span className="board-flow-label" data-ink={String(ink)} style={{left: mid.x, top: mid.y}}>{label}</span>}
            </React.Fragment>
          );
        })}
        {width > 0 && block.nodes.map(node => {
          const state = itemState(view, block, node), point = at(node.id);
          return (
            <div key={node.id} className="board-node" data-node={node.id} {...state.props}
              style={{left: point.x, top: point.y, maxWidth: shape === 'layers' ? `calc(${100 / layers[position[node.id].layer].length}% - 10px)` : shape === 'row' ? `calc(${100 / layers.length}% - 18px)` : '38%', '--tilt': tilt(state.id, 1.6) + 'deg'}}>
              {node.img && <Thumb query={node.img} name={node.label} view={view} seed={state.id} />}
              <strong>{node.icon && !node.img ? node.icon + ' ' : ''}{em(node.label)}</strong>{node.sub && <span>{em(node.sub)}</span>}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---------- the diagram kit: shapes an explanation is built from ----------
// Every piece of a kit block is a `.board-piece`: pencil until V reaches it
// (unseen in a lesson), like the items of a list.
const pieceTone = (item, index) => item.tone ?? CARD_TONES[index % CARD_TONES.length];
const Label = ({item, state}) => <Key item={item} seed={state.id}>{item.icon && !item.img ? item.icon + ' ' : ''}{em(item.h)}</Key>;

// Countable things in rows. Remounted when V reaches the group, so the tiles
// are set down one after another at that moment.
function Tiles({block, view}) {
  return (
    <>
      <Heading block={block} />
      <div className="board-tiles">
        {block.items.map(item => {
          const state = itemState(view, block, item), shown = !view.ahead.has(state.id);
          return (
            <figure key={item.id} className="board-piece" {...state.props} data-tone={item.tone ?? 'sky'} style={{'--tilt': tilt(state.id, 1.6) + 'deg'}}>
              <div key={String(shown)} className="board-tile-grid" data-glyph={item.icon ? 'true' : undefined} style={{'--per': item.per}}>
                {Array.from({length: item.n}, (_, index) => <i key={index} data-lit={String(item.lit === undefined || index < item.lit)} style={{'--i': index}}>{item.icon ?? ''}</i>)}
              </div>
              {item.h && <figcaption><Key item={item} seed={state.id}>{em(item.h)}</Key></figcaption>}
            </figure>
          );
        })}
      </div>
    </>
  );
}

const OPERATOR = /^[=+\-−×÷*/<>≤≥≈≠→←↔()（）·:：]+$/u;
function Formula({block, view}) {
  return (
    <>
      <Heading block={block} />
      <div className="board-formula">
        {block.items.map(item => {
          const state = itemState(view, block, item);
          return (
            <span key={item.id} className="board-piece board-term" {...state.props} data-tone={item.tone} data-op={OPERATOR.test(item.h) || undefined}>
              <Key item={item} seed={state.id}>{em(item.h)}</Key>
              {item.d && <small>{em(item.d)}</small>}
            </span>
          );
        })}
      </div>
    </>
  );
}

function Timeline({block, view}) {
  const [ref, width] = useWidth();
  // A short history reads left to right when there is room; otherwise down a rail.
  // (A long one goes across in two rows: ten years down one rail is a strip nobody can read.)
  const shortSequence = view.lesson && block.items.length <= 3 &&
    block.items.every(item => !item.d && (item.when ?? '').length <= 6 && (item.h ?? '').length <= 7);
  const across = width >= 560 && block.items.length <= 5 || shortSequence && width >= block.items.length * 84;
  const wrap = width >= 560 && block.items.length > 5;
  return (
    <>
      <Heading block={block} />
      <ol className="board-timeline" data-dir={across || wrap ? 'row' : 'col'} data-wrap={wrap || undefined} ref={ref} style={{'--n': block.items.length, '--per': Math.ceil(block.items.length / 2)}}>
        {block.items.map(item => {
          const state = itemState(view, block, item);
          return (
            <li key={item.id} className="board-piece" {...state.props}>
              <span className="board-when">{item.when ?? ''}</span>
              <span className="board-dot" aria-hidden="true"><Stroke className="board-badge-ring" d={ring(state.id + ':dot')} /></span>
              <div className="board-moment">
                {item.img && <Thumb query={item.img} name={item.h} view={view} seed={state.id} />}
                <Label item={item} state={state} />
                {item.d && <span>{em(item.d)}</span>}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function Versus({block, view}) {
  const count = block.sides.length, [ref, width] = useWidth();
  const space = gridSpace(block), pair = count === 2;
  const bands = comparisonBands(count, space, width);
  const side = (value, index) => (
    <div key={index} className="board-vs-side" {...cellTargets(view,block,-1,index)} data-tone={CARD_TONES[index % CARD_TONES.length]} style={{'--tilt': tilt(block.id + ':side' + index, 1.4) + 'deg'}}>
      {value.img && <Thumb query={value.img} name={value.h} view={view} seed={block.id + ':side' + index} />}
      <strong>{value.icon && !value.img ? value.icon + ' ' : ''}{em(value.h)}</strong>
    </div>
  );
  const cell = (row, index) => (
    <span key={index} className="board-vs-cell" {...cellTargets(view,block,block.items.indexOf(row),index)} data-win={row.win === index || undefined} data-lose={row.win !== undefined && row.win !== index || undefined}>
      <span>{em(row.cells[index])}</span>
      {row.win === index && <Mark kind="check" seed={`${block.id}/${row.id}:win`} />}
    </span>
  );
  return (
    <>
      <Heading block={block} />
      <div ref={ref} className={pair ? 'board-versus' : 'board-versus board-matrix'} data-sides={count}
        data-preferred={pair ? undefined : space.preferred} style={pair ? undefined : {'--key-width':space.label + 'px'}}>
        {bands.map((indices, band) => {
          const content = <>
            <header>
              {pair ? <>{side(block.sides[0], 0)}<em>vs</em>{side(block.sides[1], 1)}</> :
                <><span />{indices.map(i => side(block.sides[i], i))}</>}
            </header>
            {block.items.map(row => {
              const state = itemState(view, block, row);
              if (state.now && view.guide?.cell && !indices.includes(view.guide.cell[1])) state.props['data-now'] = undefined;
              const key = <b className="board-vs-key"><Key item={row} seed={state.id}>{row.icon ? row.icon + ' ' : ''}{em(row.h)}</Key></b>;
              return (
                <div key={row.id} className="board-piece board-vs-row" {...state.props} data-direct={band ? undefined : state.props['data-direct']}>
                  {pair ? <>{cell(row, 0)}{key}{cell(row, 1)}</> : <>{key}{indices.map(i => cell(row, i))}</>}
                </div>
              );
            })}
          </>;
          return pair ? <React.Fragment key={band}>{content}</React.Fragment> :
            <div className="board-vs-band" key={band} style={{'--sides':indices.length}}>{content}</div>;
        })}
      </div>
    </>
  );
}

function Overlap({block, view}) {
  return (
    <>
      <Heading block={block} />
      <div className="board-overlap">
        {block.items.map(item => {
          const state = itemState(view, block, item);
          return (
            <div key={item.id} className="board-piece" data-part={item.id} {...state.props}>
              {item.img && <Thumb query={item.img} name={item.h} view={view} seed={state.id} />}
              {(item.h || item.id === 'both') && <Key item={item} seed={state.id}>{item.icon && !item.img ? item.icon + ' ' : ''}{em(item.h ?? '都有')}</Key>}
              <ul>{item.points.map((point, at) => <li key={at}>{em(point)}</li>)}</ul>
            </div>
          );
        })}
      </div>
    </>
  );
}

function Stack({block, view}) {
  const count = block.items.length;
  return (
    <>
      <Heading block={block} />
      <div className="board-stack" data-shape={block.shape}>
        {block.items.map((item, index) => {
          const state = itemState(view, block, item);
          return (
            <div key={item.id} className="board-piece board-layer" {...state.props} data-tone={pieceTone(item, index)}
              style={{'--tilt': tilt(state.id, .9) + 'deg', '--wide': block.shape === 'pyramid' ? 46 + 54 * (index + 1) / count + '%' : '100%'}}>
              {item.img && <Thumb query={item.img} name={item.h} view={view} seed={state.id} />}
              <div><Label item={item} state={state} />{item.d && <span>{em(item.d)}</span>}</div>
            </div>
          );
        })}
      </div>
    </>
  );
}

// Marks kept at least `gap` apart along a 0-100 line, moved as little as possible.
function spread(positions, gap) {
  const order = positions.map((at, index) => ({at, index})).sort((a, b) => a.at - b.at);
  for (let index = 1; index < order.length; index++) order[index].at = Math.max(order[index].at, order[index - 1].at + gap);
  const over = Math.max(0, order.at(-1).at - 100);
  for (let index = order.length - 1; index >= 0; index--) order[index].at = Math.min(order[index].at - over, index === order.length - 1 ? 100 : order[index + 1].at - gap);
  const placed = [];
  for (const item of order) placed[item.index] = Math.max(0, item.at);
  return placed;
}
const figure = value => Math.abs(value) >= 10000 ? value.toLocaleString('en-US') : String(value);
function Scale({block, view}) {
  const [ref, width] = useWidth();
  const upright = block.dir === 'up' || block.items.length > 4 || width > 0 && width < 520;
  const places = spread(scalePositions(block.items), upright ? Math.min(22, 100 / Math.max(1, block.items.length - 1)) : 24);
  return (
    <>
      <Heading block={block} />
      <div className="board-scale" data-dir={upright ? 'up' : 'across'} ref={ref} style={upright ? {height: 70 + block.items.length * 62} : undefined}>
        <Stroke className="board-axis" d={underline(block.id + ':axis')} />
        {block.items.map((item, index) => {
          const state = itemState(view, block, item);
          return (
            <div key={item.id} className="board-piece board-notch" {...state.props} data-side={index % 2 ? 'b' : 'a'}
              style={upright ? {bottom: `calc(${places[index]}% * .86 + 4%)`} : {left: `calc(${places[index]}% * .84 + 8%)`}}>
              <b>{figure(item.at)}{block.unit && <i>{block.unit}</i>}</b>
              <span className="board-tick" aria-hidden="true" />
              <div className="board-notch-label">
                {item.img && <Thumb query={item.img} name={item.h} view={view} seed={state.id} />}
                <div><Label item={item} state={state} />{item.d && <span>{em(item.d)}</span>}</div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

// A sketch on a 100 x 60 sheet: each shape is drawn when V gets to it. Lines
// that bend (a curve, an arc, a graph) are drawn on with the pen as they come.
// A plot is drawn on the axes before it; plots without a colour of their own
// take the next of a few, so two curves on one pair of axes never look alike.
const PLOT_TONES = [undefined, 'sky', 'lilac', 'butter'];
// Words on a sketch are placed by the writer's shapes, and two shapes close together put their
// words on top of each other. Words that would cover words already placed move up or down a
// line (or two) to the nearest free place; where none is free they stay where they were asked.
function settleWords([x, y, anchor], words, boxes) {
  const width = [...String(words)].reduce((sum, glyph) => sum + (/[\u2E80-\uFFFF]/u.test(glyph) ? 4.3 : 2.4), 0), height = 4.6;
  const box = top => { const left = anchor === 'end' ? x - width : anchor === 'start' ? x : x - width / 2; return {left, right: left + width, top, bottom: top + height}; };
  const clear = candidate => boxes.every(other => candidate.right <= other.left || candidate.left >= other.right || candidate.bottom <= other.top || candidate.top >= other.bottom);
  for (const shift of [0, -4.8, 4.8, -9.6, 9.6]) {
    const top = y - 3.6 + shift;
    if (top < -2 || top + height > 63) continue;
    const candidate = box(top);
    if (clear(candidate)) { boxes.push(candidate); return [x, y + shift, anchor]; }
  }
  boxes.push(box(y - 3.6));
  return [x, y, anchor];
}
// A line the pen draws on when V gets to it. Its dashes are measured on screen
// (the sheet's strokes keep one thickness at any size), so its length is read
// from the page, and the stroke is drawn once, from start to end.
function Trace({d, ink}) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const path = ref.current;
    if (!ink || !path?.animate || !path.getTotalLength) return undefined;
    let length = 0;
    try { length = path.getTotalLength() * (path.getScreenCTM()?.a || 1); } catch {}
    if (!(length > 0)) return undefined;
    const run = path.animate([{strokeDasharray: `${length} ${length}`, strokeDashoffset: length}, {strokeDasharray: `${length} ${length}`, strokeDashoffset: 0}],
      {duration: Math.min(1400, 500 + length * 2), easing: 'ease-in-out'});
    return () => run.cancel();
  }, [ink, d]);
  return <path ref={ref} className="board-draw-line board-draw-trace" d={d} />;
}
function Draw({block, view}) {
  const number = value => Math.round(value * 100) / 100;
  const outline = (item, axes) => {
    const p = item.p;
    const ink = !view.ahead.has(`${block.id}/${item.id}`);
    const trace = d => item.dash ? <path className="board-draw-line" d={d} /> : <Trace d={d} ink={ink} />;
    if (item.k === 'rect') return <rect x={p[0]} y={p[1]} width={Math.max(.5, p[2])} height={Math.max(.5, p[3])} rx=".8" />;
    if (item.k === 'circle') return <circle cx={p[0]} cy={p[1]} r={Math.max(.8, p[2])} />;
    if (item.k === 'ellipse') return <ellipse cx={p[0]} cy={p[1]} rx={Math.max(.8, p[2])} ry={Math.max(.8, p[3])} />;
    if (item.k === 'poly') return <polygon points={p.join(' ')} />;
    if (item.k === 'curve') return trace(smoothPath(p));
    if (item.k === 'arc') return trace(arcPath(p));
    if (item.k === 'sector') return <path d={arcPath(p, true)} />;
    if (item.k === 'text') return null;
    if (item.k === 'dot') {
      const dot = axes ? dotLayout(p, axes) : {spot: p, guides: ''};
      return <>{item.dash && dot.guides && <path className="board-draw-line board-draw-guide" d={dot.guides} />}<circle className="board-draw-dot" cx={dot.spot[0]} cy={dot.spot[1]} r="1.4" /></>;
    }
    if (item.k === 'axes') {
      const layout = axesLayout(item);
      return (
        <>
          <path className="board-draw-line board-draw-axis" d={layout.lines + ' ' + layout.ticks} />
          {layout.labels.map((tick, index) => <text key={index} className="board-draw-tick" x={tick.x} y={tick.y} style={{textAnchor: tick.anchor}}>{tick.label}</text>)}
          {layout.names.map((name, index) => <text key={'n' + index} className="board-draw-name" x={name.x} y={name.y} style={{textAnchor: name.anchor}}>{name.label}</text>)}
        </>
      );
    }
    if (item.k === 'plot') {
      if (!axes) return null;
      if (item.f) { const fn = compileFormula(item.f); return fn ? trace(formulaPath(fn, axes)) : null; }
      const points = seriesPoints(p, axes);
      return <>{trace('M' + points.map(point => point.join(' ')).join(' L'))}{points.map((point, index) => <circle key={index} className="board-draw-dot" cx={point[0]} cy={point[1]} r=".9" />)}</>;
    }
    const dx = p[2] - p[0], dy = p[3] - p[1], length = Math.hypot(dx, dy) || 1, ux = dx / length, uy = dy / length;
    if (item.k === 'wave') {
      const turns = Math.max(1.5, Math.round(length / 7) + .5), points = [];
      for (let step = 0; step <= 40; step++) { const t = step / 40, swing = Math.sin(t * Math.PI * 2 * turns) * 1.5; points.push(`${number(p[0] + dx * t - uy * swing)} ${number(p[1] + dy * t + ux * swing)}`); }
      return <path className="board-draw-line" d={'M' + points.join(' L')} />;
    }
    const head = item.k === 'arrow' ? ` M${number(p[2] - ux * 3 - uy * 1.6)} ${number(p[3] - uy * 3 + ux * 1.6)} L${p[2]} ${p[3]} L${number(p[2] - ux * 3 + uy * 1.6)} ${number(p[3] - uy * 3 - ux * 1.6)}` : '';
    return <path className="board-draw-line" d={`M${p[0]} ${p[1]} L${p[2]} ${p[3]}${head}`} />;
  };
  // Where a shape's words go: inside a shape with room, above a small one, beside a line, by a curve's point.
  const words = (item, axes) => {
    const p = item.p;
    if (item.k === 'rect') return p[2] >= 9 && p[3] >= 6 ? [p[0] + p[2] / 2, p[1] + p[3] / 2 + 1.2] : [p[0] + p[2] / 2, p[1] - 1.6];
    if (item.k === 'circle') return p[2] >= 7 ? [p[0], p[1] + 1.2] : [p[0], p[1] + p[2] + 4.2];
    if (item.k === 'ellipse') return p[3] >= 6 ? [p[0], p[1] + 1.2] : [p[0], p[1] + p[3] + 4.2];
    if (item.k === 'poly') { let x = 0, y = 0; for (let at = 0; at < p.length; at += 2) { x += p[at]; y += p[at + 1]; } return [x / (p.length / 2), y / (p.length / 2) + 1.2]; }
    // A curve is named at its end, as a graph is (the middle is where its peak and its marks go).
    if (item.k === 'curve') { const x = p.at(-2), y = p.at(-1), rising = y <= p.at(-3); return x > 85 ? [x - 1.5, y + (rising ? 4.6 : -2.4), 'end'] : [x + 1.5, y + 1.2, 'start']; }
    if (item.k === 'arc' || item.k === 'sector') return arcAnchor(p, item.k === 'sector');
    if (item.k === 'text') return [p[0], p[1]];
    if (item.k === 'axes') return null;
    // A dot is named on its right, or on its left near the right edge.
    if (item.k === 'dot') { const spot = axes ? dotLayout(p, axes).spot : p; return spot[0] > 78 ? [spot[0] - 2, spot[1] - 2, 'end'] : [spot[0] + 2, spot[1] - 2, 'start']; }
    if (item.k === 'plot') { const anchor = axes && graphAnchor(item, axes); return anchor ? anchor.steep ? [anchor.spot[0] - 2.2, anchor.spot[1] + 1.2, 'end'] : [anchor.spot[0], anchor.spot[1] - 2.4] : null; }
    return [(p[0] + p[2]) / 2, (p[1] + p[3]) / 2 - 2.4];
  };
  // Each piece's axes, and its words where they do not sit on words placed before them.
  let axes = null;
  const axesOf = new Map(), placed = new Map(), boxes = [];
  for (const item of block.items) {
    if (item.k === 'axes') axes = item;
    axesOf.set(item.id, axes);
    const at = item.h ? words(item, axes) : null;
    if (at) placed.set(item.id, settleWords(at, item.h, boxes));
  }
  let plotted = 0;
  return (
    <>
      <Heading block={block} />
      <svg className="board-draw" viewBox="-2 -3 104 66" role="img" aria-label={block.h ?? '示意图'}>
        {block.items.map(item => {
          const axes = axesOf.get(item.id);
          if (item.k === 'axes') plotted = 0;
          const tone = item.tone ?? (item.k === 'plot' ? PLOT_TONES[plotted++ % PLOT_TONES.length] : undefined);
          const state = itemState(view, block, item), at = placed.get(item.id) ?? null;
          const spot = item.k === 'plot' && axes ? graphAnchor(item, axes) : null;
          return (
            <g key={item.id} className="board-draw-piece" data-k={item.k} data-tone={tone} data-dash={item.dash || undefined} {...state.props}>
              {outline(item, axes)}
              {spot?.dot && <circle className="board-draw-dot" cx={spot.spot[0]} cy={spot.spot[1]} r="1.1" />}
              {at && <text x={number(Math.max(4, Math.min(96, at[0])))} y={number(Math.max(2, Math.min(60, at[1])))} style={at[2] ? {textAnchor: at[2]} : undefined}>{item.h}</text>}
            </g>
          );
        })}
      </svg>
    </>
  );
}

const Tape = () => <i className="board-tape" aria-hidden="true" />;
const Sticky = ({block}) => <><Tape /><p className="board-sticky-text">{em(block.text)}</p></>;

// Amap's JS API, loaded once per page by the phone itself, straight from Amap (in China, near the caller): its
// tiles never pass through V and never share the call's own connection to V. The key is a browser key made to be
// in a page (board-places.mjs). Given up on after 8 s; the sketch is drawn instead.
let amapLoading = null;
function loadAmap({key, code}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.reject(Error('no page'));
  if (window.AMap?.Map) return Promise.resolve(window.AMap);
  amapLoading ??= new Promise((resolve, reject) => {
    window._AMapSecurityConfig = {securityJsCode: code};
    const script = document.createElement('script'), timer = setTimeout(() => reject(Error('amap timed out')), 8000);
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(key)}`;
    script.async = true;
    script.onload = () => { clearTimeout(timer); window.AMap?.Map ? resolve(window.AMap) : reject(Error('amap missing')); };
    script.onerror = () => { clearTimeout(timer); reject(Error('amap failed')); };
    document.head.appendChild(script);
  }).catch(error => { amapLoading = null; throw error; });
  return amapLoading;
}
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/gu, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);

// Which spot or card is "on" for the map and the cards of a page: the one the caller last tapped or swiped to,
// for a while after (view.place), else the one V is talking about.
const HOLD_MS = 8000;
const placeOn = view => view.place?.id || view.focus;
// The id a spot is lit by: its card on the page (a card with the same id), else its own.
const spotKey = (block, spot, view) => view.cards?.get(spot.id) ?? `${block.id}/${spot.id}`;
// Not yet named by V: in pencil (a spot follows its card when it has one), unless the caller has picked it.
const spotInked = (view, block, spot) => !view.ahead.has(spotKey(block, spot, view)) || view.place?.id === spotKey(block, spot, view);

// The way to a place, asked of Amap by the phone itself (the JS API's own route service; nothing through V):
// on foot up to 3 km, else by car. One answer per spot is kept for the page's life.
const routes = new Map();
function findRoute(AMap, from, to, metres) {
  const key = `${from.lng},${from.lat}>${to.lng},${to.lat}`;
  if (routes.has(key)) return routes.get(key);
  const walking = !(metres > 3000);
  const asked = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('route timed out')), 6000);
    AMap.plugin([walking ? 'AMap.Walking' : 'AMap.Driving'], () => {
      const service = walking ? new AMap.Walking({hideMarkers: true}) : new AMap.Driving({hideMarkers: true});
      service.search(new AMap.LngLat(from.lng, from.lat), new AMap.LngLat(to.lng, to.lat), (status, result) => {
        clearTimeout(timer);
        const route = status === 'complete' ? result?.routes?.[0] : null;
        const path = (route?.steps ?? []).flatMap(step => (step.path ?? []).map(point => [point.lng ?? point[0], point.lat ?? point[1]]));
        path.length >= 2 ? resolve({walking, metres: route.distance, seconds: route.time, path}) : reject(Error(`route ${status}`));
      });
    });
  }).catch(error => { routes.delete(key); throw error; });
  routes.set(key, asked);
  while (routes.size > 40) routes.delete(routes.keys().next().value);
  return asked;
}
const minutes = seconds => seconds >= 3600 ? `${Math.floor(seconds / 3600)} 小时${Math.round(seconds % 3600 / 60) ? ` ${Math.round(seconds % 3600 / 60)} 分钟` : ''}` : `${Math.max(1, Math.round(seconds / 60))} 分钟`;
const MODE_WORDS = {walking: '步行', transit: '公交地铁', driving: '开车', bicycling: '骑车'};
const routeLabel = route => `${MODE_WORDS[route.mode] ?? (route.walking ? '步行' : '开车')} ${minutes(route.seconds)} · ${distanceLabel(route.metres).split(' · ')[0]}`
  + (route.also ?? []).map(other => ` · ${MODE_WORDS[other.mode]} ${minutes(other.seconds)}`).join('');
// The way V's map tool found (block.route, places-call.mjs showRoute), for the spot it goes to: drawn as it is, not asked again.
const givenRoute = (block, spot) => block.route && spot?.id === block.route.spot && block.route.line.length >= 2
  ? Promise.resolve({mode: block.route.mode, metres: block.route.metres, seconds: block.route.seconds, also: block.route.also, path: block.route.line}) : null;
// The spot that is on: the one tapped or spoken of, else the one a route goes to.
const focusedSpot = (block, view) => { const on = placeOn(view), at = block.spots.findIndex(spot => spotKey(block, spot, view) === on); return at >= 0 ? at : block.route ? block.spots.findIndex(spot => spot.id === block.route.spot) : -1; };
const meLabel = here => here.h || (here.from === 'here' ? '你' : '这里');

// The real map: a numbered pin for each spot and a dot for the caller (or the place they named), all in view.
// The spot that is on is enlarged with its name over it, its real way from the dot drawn (a dashed straight line
// until it comes, or if it cannot), and kept in view. Spots V has not named yet are in pencil. The caller can
// drag and zoom it, and tap a pin.
function AmapPlaces({block, view, onFail}) {
  const box = useRef(null), drawn = useRef(null), updater = useRef(null);
  const spots = block.spots, here = block.here ?? null;
  const [way, setWay] = useState(null);
  const shape = spots.map(spot => `${spot.id}:${spot.lat},${spot.lng}`).join('|') + (here ? `|${here.lat},${here.lng}` : '');
  const pinHtml = (index, state) => `<span class="board-amap-pin" data-ink="${state.ink}"${state.at ? ' data-at="true"' : ''}>${index + 1}</span>`;
  useEffect(() => {
    let live = true, map = null;
    loadAmap(block.map).then(AMap => {
      if (!live || !box.current) return;
      map = new AMap.Map(box.current, {zoom: 15, center: here ? [here.lng, here.lat] : [spots[0].lng, spots[0].lat], resizeEnable: true, jogEnable: false, pitchEnable: false, rotateEnable: false, showIndoorMap: false});
      const pins = spots.map((spot, index) => {
        const pin = new AMap.Marker({position: [spot.lng, spot.lat], content: pinHtml(index, {ink: 'false'}), anchor: 'center', zIndex: 120 + spots.length - index, title: spot.h});
        pin.on('click', () => view.place?.choose(spotKey(block, spot, view)));
        return pin;
      });
      const me = here ? new AMap.Marker({position: [here.lng, here.lat], content: `<span class="board-amap-me"><i></i><b>${escapeHtml(meLabel(here))}</b></span>`, anchor: 'center', zIndex: 110}) : null;
      const line = here ? new AMap.Polyline({path: [[here.lng, here.lat], [here.lng, here.lat]], strokeColor: '#c0506f', strokeWeight: 3, strokeStyle: 'dashed', strokeDasharray: [8, 6], strokeOpacity: .9, zIndex: 100}) : null;
      const road = here ? new AMap.Polyline({path: [[here.lng, here.lat], [here.lng, here.lat]], strokeColor: '#c0506f', strokeWeight: 6, strokeOpacity: .95, lineJoin: 'round', lineCap: 'round', showDir: true, zIndex: 101}) : null;
      map.add([...pins, ...(me ? [me] : []), ...(line ? [line, road] : [])]);
      // Everything in view, and again whenever the map's size changes until the caller moves it themselves: a map
      // made before the board had its size was fitted to nothing, and the pins and the dot were off it (12-07).
      const host = box.current, fit = () => map.setFitView([...pins, ...(me ? [me] : [])], true, [52, 40, 40, 40], 18);
      let size = '', moved = false;
      const refit = () => {
        const now = `${host.clientWidth}x${host.clientHeight}`;
        if (now === size || host.clientWidth < 40 || host.clientHeight < 40) return;
        size = now; map.resize?.();
        if (!moved) fit();
      };
      host.addEventListener('pointerdown', () => { moved = true; }, {once: true});
      const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(refit) : null;
      watch?.observe(host);
      refit();
      drawn.current = {map, pins, line, road, AMap, focus: -1, frame: 0, watch};
      updater.current?.();
    }, () => { if (live) onFail(); });
    return () => { live = false; if (drawn.current?.frame) cancelAnimationFrame(drawn.current.frame); drawn.current?.watch?.disconnect(); drawn.current = null; try { map?.destroy(); } catch {} };
  }, [shape, block.map?.key]);
  const focused = focusedSpot(block, view);
  const inked = spots.map(spot => spotInked(view, block, spot)).join('');
  useEffect(() => {
    const update = () => {
      const state = drawn.current;
      if (!state) return;
      state.pins.forEach((pin, index) => {
        const at = index === focused;
        pin.setContent(pinHtml(index, {ink: String(spotInked(view, block, spots[index])), at}));
        pin.setzIndex(at ? 200 : 120 + spots.length - index);
        pin.setLabel({content: at ? `<span class="board-amap-name">${escapeHtml(spots[index].h)}</span>` : '', direction: 'top', offset: new state.AMap.Pixel(0, -4)});
      });
      if (focused !== state.focus) {
        state.focus = focused;
        const spot = spots[focused];
        // (The pin that is on is brought into view only when it is off the map: the caller may have moved it.)
        const bounds = spot && state.map.getBounds?.();
        if (bounds && !bounds.contains?.([spot.lng, spot.lat])) state.map.panTo([spot.lng, spot.lat]);
        if (state.frame) cancelAnimationFrame(state.frame);
        setWay(null);
        if (!here || !state.line) return;
        const rest = [[here.lng, here.lat], [here.lng, here.lat]];
        state.road.setPath(rest);
        state.line.setPath(spot ? [[here.lng, here.lat], [spot.lng, spot.lat]] : rest);
        if (!spot) return;
        const straight = state.AMap.GeometryUtil?.distance?.([here.lng, here.lat], [spot.lng, spot.lat]);
        (givenRoute(block, spot) ?? findRoute(state.AMap, here, spot, straight)).then(route => {
          if (drawn.current !== state || state.focus !== focused) return;
          // The way runs out from the dot to the pin over half a second.
          const started = performance.now(), path = route.path, grow = time => {
            const part = Math.min(1, (time - started) / 600), end = Math.max(2, Math.ceil(path.length * part));
            state.road.setPath(path.slice(0, end));
            if (part < 1) state.frame = requestAnimationFrame(grow); else state.frame = 0;
          };
          state.line.setPath(rest);
          state.frame = requestAnimationFrame(grow);
          setWay({spot: spot.id, label: routeLabel(route), metres: route.metres});
        }, () => {});
      }
    };
    updater.current = update;
    update();
  }, [focused, inked]);
  const spot = focused >= 0 ? spots[focused] : null;
  return (
    <div className="board-place-amap-frame">
      <div className="board-place-amap" ref={box} role="img" aria-label={`地图：${spots.map(item => item.h).join('、')}`} />
      {/* (Under the map, not over it: over it, it hid the place's name or the caller's dot.) */}
      {here && <div className="board-place-way-row">{spot && way?.spot === spot.id && <>
        <span>{way.label}</span>
        <a className="board-place-way-go" href={block.route?.spot === spot.id && block.route.open || routeLink(spot, {datum: block.datum, metres: way.metres})} target="_blank" rel="noopener noreferrer"><GoIcon />导航</a>
      </>}</div>}
    </div>
  );
}

// Google Maps Static underneath the tappable marks. The key never reaches
// this page. Don't replace a missing Google map with another provider's map.
function GooglePlaces({block, view}) {
  const {spots, route: given, mapRef} = block;
  const active = Math.max(0, focusedSpot(block, view));
  const [zoom, setZoom] = useState(-1), [image, setImage] = useState({});
  const focus = zoom === active ? zoom : -1;
  useEffect(() => { setZoom(-1); }, [active]);
  const query = focus < 0 ? mapRef : mapRef + ':' + (focus + 1);
  useEffect(() => {
    let live = true;
    Promise.resolve(query && view.loadPhoto?.(query)).catch(() => null).then(src => {
      if (live) setImage({query, src: src || null});
    });
    return () => { live = false; };
  }, [query, view.loadPhoto]);
  const [preview, setPreview] = useState({});
  const request = !given && block.here && mapRef && view.loadPhoto?.route ? mapRef + ':' + (active + 1) : '';
  const loadRoute = view.loadPhoto?.route;
  useEffect(() => {
    if (!request) return;
    let live = true;
    const timer = setTimeout(async () => {
      const way = await loadRoute(request).catch(() => null);
      if (live) setPreview({request, way});
    }, 150);
    return () => { live = false; clearTimeout(timer); };
  }, [request, loadRoute]);
  const route = given ?? (request && preview.request === request && preview.way?.spot === spots[active].id ? preview.way : null);
  const frame = googleViewport(block, focus, route?.line);
  const points = frame.line.map(p => `${p.x},${p.y}`).join(' ');
  const pins = focus < 0 ? spreadPins(frame) : frame.pins;
  const position = point => ({left: `${100 * point.x / frame.width}%`, top: `${100 * point.y / frame.height}%`});
  const spot = spots[active], src = image.query === query ? image.src : undefined;
  const choose = i => { setZoom(-1); view.place?.choose(spotKey(block, spots[i], view)); };
  const providers = [...new Set(spots.flatMap(p => p.attributions ?? []))];
  return (
    <div className="board-place-google">
      {src === null ? <div className="board-google-unavailable">地图暂时加载不了，可直接打开 Google Maps</div> :
        <div className="board-google-base" aria-busy={!src}>
          {src ? <>
            <img src={src} alt={`Google Maps 地图，${focus >= 0 ? spot.h : spots.map(s => s.h).join('、')}`} onError={() => setImage({query, src: null})} />
            {(frame.line.length >= 2 || pins.some(p => p.anchor)) && <svg className="board-google-route" viewBox={`0 0 ${frame.width} ${frame.height}`} aria-hidden="true">
              {frame.line.length >= 2 && <g key={request || mapRef}>
                <polyline className="board-google-outline" points={points} />
                <polyline points={points} />
              </g>}
              {pins.map((p, i) => p.anchor && <g key={i}>
                <line x1={p.anchor.x} y1={p.anchor.y} x2={p.x} y2={p.y} />
                <circle cx={p.anchor.x} cy={p.anchor.y} r="4" />
              </g>)}
            </svg>}
            {frame.here && focus < 0 && <span style={position(frame.here)} className="board-amap-me board-google-origin" role="img" aria-label={meLabel(block.here)}><i /></span>}
            {pins.map((point, i) => (focus < 0 || focus === i) && <button type="button" key={spots[i].id} style={position(point)}
              className="board-amap-pin board-google-pin" data-at={i === active || undefined} data-ink={String(i === active || spotInked(view, block, spots[i]))}
              aria-pressed={i === active} aria-label={`${i + 1} · ${spots[i].h}`} onClick={() => choose(i)}>{i + 1}</button>)}
          </> : <span>正在加载 Google Maps…</span>}
        </div>}
      <div className="board-google-key">
        {spots.length > 1 && <button type="button" aria-label="下一个地点" className="board-google-next" onClick={() => choose((active + 1) % spots.length)}>{active + 1} / {spots.length}</button>}
        <a href={googleDetailLink(spot)} target="_blank" rel="noopener noreferrer">{spot.h} ↗</a>
        {!given && (src || focus >= 0) && <button type="button" className="board-google-zoom" onClick={() => setZoom(focus < 0 ? active : -1)}>{focus < 0 ? '放大' : '看全部'}</button>}
      </div>
      {request && !route && <div className="board-place-way-row">
        <span>{preview.request === request ? '暂未查到路线' : '正在规划路线…'}</span>
        <a className="board-place-way-go" href={routeLink(spot, {datum: block.datum})} target="_blank" rel="noopener noreferrer"><GoIcon />导航</a>
      </div>}
      {route && <div className="board-place-way-row">
        <span>{route.linkOnly ? '请在 Google Maps 查看' : routeLabel(route)}</span>
        {route.alternateOpen && <a className="board-place-go" href={route.alternateOpen} target="_blank" rel="noopener noreferrer">公交换乘</a>}
        {route.open && <a className="board-place-way-go" href={route.open} target="_blank" rel="noopener noreferrer"><GoIcon />{route.linkOnly ? MODE_WORDS[route.mode] : '导航'}</a>}
      </div>}
      {route?.alternateOpen && <small className="board-place-credit">暂未查到公交换乘，图中为{route.mode === 'driving' ? '驾车' : MODE_WORDS[route.mode]}路线。</small>}
      {route && !route.linkOnly && frame.line.length < 2 && <small className="board-place-credit">暂时没有路线图，请点导航查看。</small>}
      {route && !route.linkOnly && ['walking', 'bicycling'].includes(route.mode) && <small className="board-place-credit">Google Maps 步行和骑行路线仍在测试，可能遗漏人行道或自行车道。请以现场为准。</small>}
      {providers.length > 0 && <small className="board-place-credit">{providers.join(' · ')}</small>}
    </div>
  );
}

function PlaceMap({block, view}) {
  const here = block.here ?? null, spots = block.spots;
  const [mapFailed, setMapFailed] = useState(false);
  if (block.datum === 'wgs84') return <><Heading block={block} /><GooglePlaces key={block.mapRef} block={block} view={view} /></>;
  if (block.map && block.datum === 'gcj02' && !mapFailed) return <><Heading block={block} /><AmapPlaces block={block} view={view} onFail={() => setMapFailed(true)} /></>;
  const {spots: marks, scale} = sketchMap([...(here ? [here] : []), ...spots]);
  const pins = here ? marks.slice(1) : marks, me = here ? marks[0] : null;
  const focused = focusedSpot(block, view);
  return (
    <>
      <Heading block={block} />
      <svg className="board-place-map" viewBox="0 0 100 56" role="img" aria-label={`地图：${spots.map(spot => spot.h).join('、')}`}>
        <defs><pattern id="board-place-dots" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".35" /></pattern></defs>
        <rect className="board-place-ground" width="100" height="56" rx="3" />
        <rect width="100" height="56" rx="3" fill="url(#board-place-dots)" />
        {me && focused >= 0 && <line className="board-place-way" x1={me.x} y1={me.y} x2={pins[focused].x} y2={pins[focused].y} />}
        {me && <g className="board-place-me"><circle cx={me.x} cy={me.y} r="2.2" /><text x={me.x} y={me.y + 6.4}>{meLabel(here)}</text></g>}
        {pins.map((mark, index) => {
          const spot = spots[index], at = index === focused;
          return (
            // (data-at, not data-now: the board brings the first [data-now] into view, and that is a card.)
            <g key={spot.id} className="board-place-pin" data-ink={String(spotInked(view, block, spot))} data-at={at || undefined} onClick={() => view.place?.choose(spotKey(block, spot, view))}>
              <circle cx={mark.x} cy={mark.y} r={at ? 4.4 : 3.4} />
              <text x={mark.x} y={mark.y + .2}>{index + 1}</text>
            </g>
          );
        })}
        {scale && <g className="board-place-scale"><line x1={96 - scale.length} y1="52" x2="96" y2="52" /><text x={96 - scale.length / 2} y="50">{scale.label}</text></g>}
      </svg>
      {/* A route V's map tool found: how long and how far, and its navigation, under the sketch as under the real map. */}
      {block.route && <div className="board-place-way-row">
        <span>{routeLabel(block.route)}</span>
        {block.route.open && <a className="board-place-way-go" href={block.route.open} target="_blank" rel="noopener noreferrer"><GoIcon />导航</a>}
      </div>}
    </>
  );
}

// The cards of places found in the call (board-places.mjs): a strip the caller swipes through, a card for each.
// The card V names slides into view (unless the caller has just swiped); the card swiped to, or tapped, is the one
// the map lights and draws the way to. Its action is a call to the place (a round icon, when its number is known);
// the way there in the map app is a quiet link under the words.
const GoIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 3.5 3.8 10.4c-.8.3-.7 1.4.1 1.6l6.6 1.5 1.5 6.6c.2.8 1.3.9 1.6.1z" /></svg>;
const CallIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 3.2 8.9 3c.5 0 .9.3 1 .7l1 3.6c.1.4 0 .8-.3 1.1L9 9.8a12.5 12.5 0 0 0 5.2 5.2l1.4-1.6c.3-.3.7-.4 1.1-.3l3.6 1c.4.1.7.5.7 1l-.2 2.3c-.1 1.4-1.3 2.5-2.7 2.4C10.4 19.3 4.7 13.6 4.2 5.9c-.1-1.4 1-2.6 2.4-2.7z" /></svg>;
function Places({block, view}) {
  const items = block.items, strip = useRef(null), touched = useRef(0), settle = useRef(0);
  const [noPicture, setNoPicture] = useState(() => new Set());
  const on = placeOn(view), index = items.findIndex(item => `${block.id}/${item.id}` === on);
  // The card that is on is slid to the middle of the strip; never while the caller's finger is on it. The slide is
  // drawn frame by frame, not scrollTo's smooth: WebKit drops a smooth sideways scroll when the board scrolls up or
  // down at the same moment, which it does when V's words reach a card (12-08, a call in the App: the card V named
  // lit up off the screen). The strip's snapping is off while it slides, or each step would snap back.
  useEffect(() => {
    const host = strip.current, card = index >= 0 ? host?.children[index] : null;
    if (!host || !card || Date.now() - touched.current < 1200) return;
    const from = host.scrollLeft, to = Math.max(0, Math.min(host.scrollWidth - host.clientWidth, card.offsetLeft - (host.clientWidth - card.offsetWidth) / 2));
    if (Math.abs(from - to) <= 4 || typeof requestAnimationFrame !== 'function') return;
    let frame = 0, start = 0;
    const done = () => { host.style.scrollSnapType = ''; };
    const step = time => {
      if (Date.now() - touched.current < 1200) return done();
      start ||= time;
      const t = Math.min(1, (time - start) / 380);
      host.scrollLeft = from + (to - from) * (1 - (1 - t) ** 3);
      if (t < 1) frame = requestAnimationFrame(step); else done();
    };
    host.style.scrollSnapType = 'none';
    frame = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(frame); done(); };
  }, [index, items.length]);
  // Where the caller's swipe comes to rest, that card is on.
  const rested = () => {
    clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      const host = strip.current;
      if (!host || Date.now() - touched.current > 1500) return;
      const middle = host.scrollLeft + host.clientWidth / 2;
      let best = -1, gap = Infinity;
      Array.from(host.children).forEach((card, at) => { const d = Math.abs(card.offsetLeft + card.offsetWidth / 2 - middle); if (d < gap) { gap = d; best = at; } });
      if (best >= 0 && best !== index) view.place?.choose(`${block.id}/${items[best].id}`);
    }, 160);
  };
  const touch = () => { touched.current = Date.now(); };
  const sources = [...new Set(items.map(item => item.rating?.source).filter(Boolean))];
  const providers = [...new Set(items.flatMap(p => p.attributions ?? []))];
  const google = items.some(p => googleDetailLink(p));
  return (
    <>
      <Heading block={block} />
      <ol className="board-place-cards" ref={strip} onScroll={rested} onPointerDown={touch} onTouchStart={touch} onTouchMove={touch} onWheel={touch}>
        {items.map((item, at) => {
          const state = itemState(view, block, item), tel = callLink(item), detail = googleDetailLink(item);
          const facts = [item.rating ? `★${item.rating.value}${item.rating.count ? `（${item.rating.count}）` : ''}` : '', item.price ?? '', distanceLabel(item.metres, item)].filter(Boolean);
          // (A card without a picture has none: its number stands by the name. A blank square took room, 12-07.)
          const picture = Boolean(item.img && !noPicture.has(item.img));
          return (
            // (A card the caller picks is shown in ink even before V names it.)
            <li key={item.id} className="board-piece board-place" {...state.props} {...(view.place?.id === state.id ? {'data-ink': 'true'} : {})} data-on={at === index || undefined} data-pic={String(picture)}
              onClick={event => { if (!event.target.closest?.('a,button')) { touch(); view.place?.choose(state.id); } }}>
              <span className="board-place-n" aria-hidden="true">{at + 1}</span>
              {picture && <Thumb query={item.img} name={item.h} view={view} seed={state.id} onGone={() => setNoPicture(old => new Set(old).add(item.img))} />}
              <div className="board-place-text">
                <Label item={item} state={state} />
                {facts.length > 0 && <span className="board-place-facts">{facts.join(' · ')}</span>}
                {item.hours && <span className="board-place-hours" data-open={item.hours.open === undefined ? undefined : String(item.hours.open)}>{['营业中','现在不营业','暂停营业'].includes(item.hours.span) ? item.hours.span : (item.hours.open === false ? '现在没开 · ' : '') + '今天 ' + item.hours.span}</span>}
                {detail && item.address && <span className="board-place-address" title={item.address}>{item.address}</span>}
                {item.d && <span className="board-place-why">{em(item.d)}</span>}
              </div>
              {/* The card's foot, under a dashed line: the way there a quiet link, the call an icon on the right
                  (Tianyi 12-08: the call leads, the way there steps back; design D). */}
              <span className="board-place-acts">
                {detail && <a className="board-place-go board-place-detail" href={detail} target="_blank" rel="noopener noreferrer" aria-label={`在 Google Maps 查看${item.h}详情`}>地点详情 ↗</a>}
                <a className="board-place-go" href={routeLink(item, {datum: block.datum})} target="_blank" rel="noopener noreferrer"><GoIcon />导航</a>
                {tel && <a className="board-place-call" href={tel} aria-label={`打电话给${item.h}`} title="打电话"><CallIcon /></a>}
              </span>
            </li>
          );
        })}
      </ol>
      {providers.length > 0 && <small className="board-place-credit">{providers.join(' · ')}</small>}
      {/* The dots and where the ratings are from share one line. */}
      {(google || items.length > 1 || sources.length > 0) && <div className="board-place-foot">
        {items.length > 1 && <span className="board-place-dots" aria-hidden="true">{items.map((item, at) => <i key={item.id} data-on={at === index || undefined} />)}</span>}
        {google ? <small className="board-place-source board-place-google-source">Google Maps</small> : sources.length > 0 && <small className="board-place-source">评分：{sources.join('、')}</small>}
      </div>}
    </>
  );
}
// A real photograph, fetched through the Voice service. Until it arrives the
// print is still developing; if nothing is found the print is taken away.
function Photo({block, loadPhoto, onMissing, enlarge, view = null}) {
  const [src, setSrc] = useState(null);
  const [ratio, setRatio] = useState(0);
  const pins = (view?.pins ?? []).filter(pin => pin.img === block.query &&
    (!view.guide || pin!==view.pin || view.guide.id===block.id));
  // (`version`: the service replaced this picture, it was not the thing. The old one stays until the new one is in;
  // with none, the print is taken away.)
  const version = loadPhoto?.version?.(block.query) ?? 0;
  const caption = block.caption ?? photoName(block.query);
  useEffect(() => {
    let live = true;
    Promise.resolve(loadPhoto?.(block.query)).then(url => { if (!live) return; if (url) { setSrc(url); setRatio(0); } else onMissing(); }, () => { if (live) onMissing(); });
    return () => { live = false; };
  }, [block.query, version]);
  return (
    <>
      <Tape />
      <div className="board-print" data-ready={String(Boolean(src))} style={ratio ? {'--shape': Math.min(2, Math.max(.7, ratio))} : undefined} {...opener(enlarge, src, caption, {query: block.query})}>
        {src && <img src={src} alt={caption} decoding="async" onLoad={event => { const {naturalWidth: width, naturalHeight: height} = event.currentTarget; if (width && height) setRatio(width / height); }} />}
        {src && ratio > 0 && view && pins.length > 0 && <Pins pins={pins} ratio={ratio} view={view} />}
      </div>
      <figcaption>{caption}</figcaption>
    </>
  );
}

const Cursor = () => <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 2l15 9-6.5 1.6L8.6 19z" /></svg>;
// A pitch with names placed where they stand (stage; VOICE_BOARD_CANVAS), each appearing when V
// gets to it. Coordinates are the model's: 0-1000 across and down the pitch.
const PITCH = {x: 70, y: 30, w: 860, h: 940};
function Stage({block, view}) {
  const height = 1000, chips = block.items;
  const place = chip => ({x: PITCH.x + chip.at[0] / 1000 * PITCH.w, y: PITCH.y + chip.at[1] / 1000 * PITCH.h});
  const pct = (value, of) => `${(value / of * 100).toFixed(2)}%`;
  const arrows = block.edges.map(([from, to, label]) => {
    const ends = [from, to].map(end => chips.find(chip => chip.id === end));
    if (!ends[0] || !ends[1]) return null;
    const a = place(ends[0]), b = place(ends[1]), dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy) || 1, gap = Math.min(60, length * .3);
    const p0 = {x: a.x + dx / length * gap, y: a.y + dy / length * gap}, p2 = {x: b.x - dx / length * gap, y: b.y - dy / length * gap}, angle = Math.atan2(dy, dx);
    const head = side => `${Math.round(p2.x - 22 * Math.cos(angle + side))} ${Math.round(p2.y - 22 * Math.sin(angle + side))}`;
    return {key: `${from}>${to}`, ahead: view.ahead.has(edgeId(block, from, to)), label, mid: {x: (p0.x + p2.x) / 2, y: (p0.y + p2.y) / 2},
      d: `M${Math.round(p0.x)} ${Math.round(p0.y)} L${Math.round(p2.x)} ${Math.round(p2.y)} M${head(-.45)} L${Math.round(p2.x)} ${Math.round(p2.y)} L${head(.45)}`};
  }).filter(Boolean);
  return (
    <>
      <Heading block={block} />
      <div className="board-stage-sheet" style={{aspectRatio: `1000 / ${height}`, '--sheet-h': height}}>
        <svg className="board-stage-pitch" viewBox={`0 0 1000 ${height}`} aria-hidden="true">
          <rect x={PITCH.x} y={PITCH.y} width={PITCH.w} height={PITCH.h} rx="10" />
          <line x1={PITCH.x} y1={PITCH.y + PITCH.h / 2} x2={PITCH.x + PITCH.w} y2={PITCH.y + PITCH.h / 2} />
          <circle cx={PITCH.x + PITCH.w / 2} cy={PITCH.y + PITCH.h / 2} r="80" />
          <rect x={PITCH.x + PITCH.w * .22} y={PITCH.y} width={PITCH.w * .56} height="140" />
          <rect x={PITCH.x + PITCH.w * .22} y={PITCH.y + PITCH.h - 140} width={PITCH.w * .56} height="140" />
          {arrows.map(item => <path key={item.key} className="board-stage-arrow" data-ink={String(!item.ahead)} d={item.d} />)}
        </svg>
        {arrows.filter(item => item.label).map(item => (
          <span key={item.key} className="board-stage-say" data-ink={String(!item.ahead)} style={{left: pct(item.mid.x, 1000), top: pct(item.mid.y, height)}}>{item.label}</span>
        ))}
        {chips.map(chip => {
          const at = place(chip), state = itemState(view, block, chip);
          return <span key={chip.id} className="board-stage-chip" {...state.props} style={{left: pct(at.x, 1000), top: pct(at.y, height)}}><b className="board-key-text">{chip.h}</b>{chip.d && <small>{chip.d}</small>}</span>;
        })}
      </div>
    </>
  );
}

// ---------- a 3D model (board-model.mjs), drawn by board-three.js ----------
// The renderer and Three.js are fetched the first time a model is on the board, as a script of their own
// (the page's other code never waits for them). Where WebGL is missing or lost, the steps are shown as a list.
let threeLoading = null;
function loadThree() {
  if (globalThis.VBoardThree) return Promise.resolve(globalThis.VBoardThree);
  threeLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script'), address = new URL('board-three.js', document.baseURI);
    // (Asked for by its hash where it comes from the service, which then lets the browser keep it.)
    if (/^https?:$/u.test(address.protocol) && typeof __BOARD_THREE_REV__ === 'string') address.searchParams.set('v', __BOARD_THREE_REV__);
    script.src = address.href; script.async = true;
    script.onload = () => globalThis.VBoardThree ? resolve(globalThis.VBoardThree) : reject(new Error('3D renderer missing'));
    script.onerror = () => reject(new Error('3D renderer not loaded'));
    document.head.append(script);
  }).catch(error => { threeLoading = null; throw error; });
  return threeLoading;
}
function Model({block, view}) {
  const host = useRef(null), stage = useRef(null);
  const [failed, setFailed] = useState(() => typeof document === 'undefined');
  // The step V's voice has reached; the caller may look back at an earlier one until V moves on.
  const directed = view.guide ? block.items.findIndex(item => view.guide.id === block.id + '/' + item.id) : -1;
  const reached = directed >= 0 ? directed : modelStep(block, view.ahead);
  const [picked, setPicked] = useState(null);
  useEffect(() => setPicked(null), [reached]);
  const step = picked ?? reached;
  // Downloading Three can take several spoken steps on a cold phone.
  const latest = useRef(null);
  useLayoutEffect(() => { latest.current = {block, step}; }, [block, step]);
  // Mounted while the model is near the screen, and let go a while after it leaves (a phone keeps few WebGL contexts).
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (!element || typeof IntersectionObserver !== 'function') { setNear(true); return; }
    let timer = 0;
    const watch = new IntersectionObserver(([entry]) => {
      clearTimeout(timer);
      if (entry.isIntersecting) setNear(true); else timer = setTimeout(() => setNear(false), 8000);
    }, {rootMargin: '200px'});
    watch.observe(element);
    return () => { clearTimeout(timer); watch.disconnect(); };
  }, []);
  useEffect(() => {
    if (!near || failed) return;
    let gone = false;
    loadThree().then(three => {
      if (gone || !host.current) return;
      if (!three.supported()) { setFailed(true); return; }
      stage.current = three.mount(host.current, {onFail: () => { stage.current = null; setFailed(true); }});
      stage.current.show(latest.current.block, latest.current.step, {instant: true});
    }).catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; stage.current?.destroy(); stage.current = null; };
  }, [near, failed]);
  useEffect(() => { stage.current?.show(block, step); }, [block, step]);
  const steps = block.items;
  if (failed) return <List block={{...block, items: steps.filter(item => item.h)}} view={view} ordered />;
  const now = steps[step];
  return (
    <>
      <Heading block={block} />
      <div className="board-model-stage" ref={host} data-sky={block.bg ?? 'none'} />
      {steps.length > 0 && (
        <div className="board-model-steps">
          <p className="board-model-say" aria-live="polite">{now?.h ? <span data-direct={directed >= 0 && directed === step || undefined}><b>{step + 1}</b>{now.h}</span> : ' '}</p>
          <div className="board-model-dots" role="group" aria-label="步骤">
            {steps.map((item, index) => {
              const state = itemState(view, block, item), ink = !view.ahead.has(state.id);
              return <button key={item.id} type="button" disabled={!ink} aria-current={index === step || undefined} aria-label={`第 ${index + 1} 步${item.h ? '：' + item.h : ''}`}
                data-ink={String(ink)} onClick={() => setPicked(index === reached ? null : index)} />;
            })}
          </div>
        </div>
      )}
    </>
  );
}

// The editor can compose a section from scratch. Only its checked tree is
// mounted. Images use the board's authenticated shelf, gestures and pin layer.
function PaperImage({item, view, seed, artwork}) {
  const [lost,setLost]=useState(false);
  return lost || view.photos?.get?.(item.img)?.wrong
    ? <small className="paper-missing">{item.h} · 图片暂未显示</small>
    : <Thumb query={item.img} name={item.h} view={view} seed={seed} artwork={artwork} onGone={()=>setLost(true)}/>;
}

// Wrap a long comparison into balanced bands, repeating its key column.
// Spanning headers are kept intact. Each cell remains a pen target in
// document coordinates irrespective of the actual viewport.
function PaperTable({node,paint,state}) {
  const [ref,width]=useWidth();
  const [,attrs,...body]=node;
  const rows=body.flatMap(n=>['tbody','thead','tfoot'].includes(n[0])?n.slice(2):[n]).filter(n=>n[0]==='tr');
  const count=(rows[0]?.length ?? 2)-2;
  const split=count>3 && rows.every(r=>r.length===count+2 && r.slice(2).every(c=>!c[1]?.colspan && !c[1]?.rowspan));
  const bands=split ? comparisonBands(count-1,{minimum:94,label:80},width) : [null];
  const subset=(n,indices)=>{
    if (n[0]==='tr') return [...n.slice(0,3),...indices.map(i=>n[i+3])];
    if (['tbody','thead','tfoot'].includes(n[0])) return [...n.slice(0,2),...n.slice(2).map(r=>subset(r,indices))];
    return n;
  };
  const props=paperProps(attrs);
  return <div ref={ref} className="paper-tables" {...state}>{bands.map((indices,index)=>{
    // Use the width of this band, even if the board also has other
    // columns. Keep units and medium-length names legible on one line.
    const columns=indices ? indices.length+1 : count;
    const size=width && columns ? Math.min(17,Math.max(13,width/columns/7)) : 17;
    return <table key={index} {...props} style={{...props.style,'--band-text':size+'px'}}>
      {body.map((n,i)=>paint(indices ? subset(n,indices) : n,i))}
    </table>;
  })}</div>;
}

// The eye positions the visible drawing. Ignore empty margins around an
// authored shape. Full-frame overlays keep their original coordinate system.
function PositionedInk({children,...props}) {
  const ref=useRef(null);
  useLayoutEffect(()=>{
    const svg=ref.current;
    if (!svg?.getBBox) return;
    const {x,y,width,height}=svg.getBBox();
    if (!(width>0 && height>0)) return;
    const pad=.045*Math.max(width,height);
    svg.setAttribute('viewBox',[x-pad,y-pad,width+2*pad,height+2*pad].join(' '));
  },[children]);
  return <svg {...props} ref={ref} preserveAspectRatio="none">{children}</svg>;
}

function DocumentSection({block,view}) {
  const [ref,width]=useWidth();
  const checked=normalizeMarkup(block);
  useLayoutEffect(()=>{
    // Compensate locally for a writer's desktop-only widths, without a
    // request to the model on resize. The author sees the resulting fit.
    const host=ref.current;
    if (!host || !width) return;
    host.removeAttribute('data-reflow');
    if (host.scrollWidth>host.clientWidth+4) host.setAttribute('data-reflow','true');
  },[width,block]);
  if (!checked) return null;
  const groups=new Map(markupTargets(block).map(item=>[item.id,itemState(view,block,item).props]));
  const paint=(node,key,svg=false,artwork)=>{
    if (Number.isInteger(node)) {
      const item=checked.items[node], state=itemState(view,block,item);
      return svg ? <tspan key={key} {...state.props}>{item.h}</tspan> :
        <span key={key} className="paper-word" {...state.props}>{em(item.h)}</span>;
    }
    const [tag,attrs,...children]=node;
    const state=groups.get(attrs.id);
    if (tag==='table') return <PaperTable key={key} node={node} paint={paint} state={state}/>;
    const props={...paperProps(attrs),...state};
    if (tag==='img') {
      const item=checked.items[children[0]], state=itemState(view,block,item);
      return <span key={key} {...props} {...state.props} className={'paper-image '+(props.className || '')}>
        <PaperImage key={item.img+':'+(view.loadPhoto?.version?.(item.img) ?? 0)} item={item} view={view} seed={state.id} artwork={artwork}/>
      </span>;
    }
    if (tag==='svg') props.className='paper-vector '+(props.className ?? '');
    if (!svg && children.filter(c=>c?.[0]==='img').length===1) {
      const layers=children.filter(c=>c?.[0]==='svg' &&
        (c[1]['data-box'] || c[1].class?.split(/\s+/u).includes('overlay')));
      if (layers.length) {
        const art=layers.map((c,i)=>paint(c,'layer'+i));
        return React.createElement(tag,{...props,key},children.map((c,i)=>
          layers.includes(c) ? null : paint(c,i,false,c?.[0]==='img' ? art : undefined)));
      }
    }
    if (tag==='svg' && attrs['data-box'])
      return <PositionedInk key={key} {...props}>{children.map((child,i)=>paint(child,i,true))}</PositionedInk>;
    if (tag==='br' || tag==='hr') return React.createElement(tag,{...props,key});
    return React.createElement(tag,{...props,key},children.map((child,i)=>paint(child,i,svg || tag==='svg')));
  };
  return <div ref={ref} className="board-document">{checked.tree.map((node,i)=>paint(node,i))}</div>;
}

const RENDER = {html: DocumentSection, note: Sticky, sticky: Sticky, list: props => <List {...props} />, steps: props => <List {...props} ordered />, compare: Compare, stats: Stats, bars: Bars, table: Table, flow: Flow,
  draw: Draw, tiles: Tiles, formula: Formula, timeline: Timeline, versus: Versus, overlap: Overlap, stack: Stack, scale: Scale, stage: Stage,
  places: Places, map: PlaceMap,
  // A 3D model, a step at a time (board-model.mjs).
  model: Model,
  // A thing V made in this call (board-work.jsx).
  work: Work};
const SMALL = new Set(['note', 'sticky', 'photo']);
const PAPER = {note: 'butter', sticky: 'butter'};

// The whole page in one view: when it is taller than the panel it is first
// set in two columns (on a wide panel) and then drawn smaller, down to a
// limit; below that the page scrolls as before. Pieces V has not reached yet
// keep their place, so the layout does not move while V speaks.
function useFit(scroller, page, key, galleries) {
  const [dense, setDense] = useState({key: null, on: false});
  useLayoutEffect(() => {
    const outer = scroller.current, inner = page.current;
    if (!outer || !inner) return;
    // Measuring at zoom 1 and fitting again forces layout. Remember the fitted
    // geometry so the observer notification from our own resize does not refit it.
    let fitted, galleryPanel, provisional;
    const hold = createZoomHold();
    const geometry = () => [outer.clientWidth, outer.clientHeight,
      ...Array.from(inner.children, child => child.offsetWidth + 'x' + child.offsetHeight)].join('/');
    const fit = () => {
      if (fitted === geometry()) return;
      const wide = outer.clientWidth >= 640, least = inner.dataset.widget ? 1 : inner.querySelector('.board-document') ? .85 : wide ? .62 : .78, edge = getComputedStyle(outer), room = outer.clientHeight - (parseFloat(edge.paddingTop) || 0) - (parseFloat(edge.paddingBottom) || 0);
      // How a page with a canvas is laid out, by the panel's own shape (not the window's: on a desktop the
      // panel is half the window): lying on its side, the canvas on the left and the written blocks beside it;
      // wide but upright, the canvas on top and the blocks two abreast under it; narrow, one under another.
      const lay = outer.clientWidth >= 760 && outer.clientWidth >= outer.clientHeight ? 'side' : outer.clientWidth >= 640 ? 'top' : '';
      if (lay) inner.dataset.lay = lay; else delete inner.dataset.lay;
      const cinema = edge.getPropertyValue('--wide-board').trim() === '1' && outer.clientWidth >= 760 && room >= 330;
      inner.toggleAttribute('data-cinema', cinema);
      // The page is at least as tall as the panel, at any zoom. (In px: a length is drawn at the
      // page's zoom, while a percentage is of the panel as it is; `100% / zoom` made a page drawn
      // smaller taller than the panel, so its content sat low and the bottom was cut off.)
      inner.style.setProperty('--room', room + 'px');
      inner.style.setProperty('--zoom', '1'); inner.style.zoom = '1';
      // The first fit at a new size still sees the previous rows. Once
      // React has drawn the newly measured rows, let the page grow back.
      if (provisional) hold.reset();
      const panel = outer.clientWidth + 'x' + room;
      provisional = galleries.size > 0 && galleryPanel !== panel;
      galleryPanel = panel;
      // Let the table take the page width if a side note would force
      // short headings or related values onto separate lines. Measure
      // the natural columns again on a resize or an in-place edit.
      if (inner.hasAttribute('data-full-grid')) inner.removeAttribute('data-full-grid');
      if (inner.hasAttribute('data-side') && !inner.dataset.lead && !inner.dataset.widget &&
          !inner.querySelector(':scope > [data-type="stage"]') &&
          [...inner.querySelectorAll(':scope > .board-block > [data-preferred]')].some(grid =>
            grid.clientWidth < Number(grid.dataset.preferred))) inner.toggleAttribute('data-full-grid', true);
      measureGalleries(inner, room, galleries);
      // Three main blocks in one column leave half a wide panel empty: they go two abreast from the start.
      if (wide && !(dense.key === key && dense.on) && inner.querySelectorAll(':scope > .board-block[data-size="wide"]').length >= 3) { setDense({key, on: true}); return; }
      // Two columns before small print.
      const full = inner.getBoundingClientRect().height;
      if (wide && full > room * 1.25 && !(dense.key === key && dense.on) && inner.querySelectorAll(':scope > .board-block[data-size="wide"]').length >= 2) { setDense({key, on: true}); return; }
      const draw = zoom => { inner.style.zoom = String(zoom); inner.style.setProperty('--zoom', String(zoom)); };
      // A panel that stands in for a whole screen (the classroom, the lesson preview) asks for a bigger page:
      // drawn for a phone-sized panel, a lesson on a classroom screen is small print in an empty room.
      const grow = outer.closest('[data-board-grow]'), start = grow ? Math.max(1, Math.min(Number(grow.dataset.boardGrow) || 1.6, outer.clientWidth / 680)) : 1;
      const target = cinema ? wideBoardScale(outer.clientWidth, room) : start;
      const asked = fitZoom({room, least, start: target, passes: cinema ? 7 : start > 1 ? 6 : 4, measure: zoom => { if (zoom !== 1) draw(zoom); return zoom === 1 ? full : inner.getBoundingClientRect().height; }});
      // (Held: a flow that stands up when drawn full size made the page flip between two sizes, see board-fit.mjs.)
      // A growing panel is not held: fitted first before its pictures arrive (taller, so smaller), it stayed small
      // for good. Its fit settles by itself: the zoom it ends on is one at which the page was measured to fit.
      // (A flow lays itself out a frame later than the zoom changes, so a bigger try can wrongly read as too tall all the
      // way down: a page that fitted at full size is never drawn smaller than full size on a growing panel.)
      draw(grow ? (asked < 1 && full <= room + 1 ? 1 : asked) : hold.settle(`${outer.clientWidth}x${room}`, asked));
      fitted = geometry();
    };
    fit();
    if (typeof ResizeObserver !== 'function') return;
    // Also when a piece changes size by itself (a gallery picture loads and takes its own shape).
    // Fitted in the next frame: fitting resizes the pieces being watched, which inside the
    // observer's own callback is a resize loop (WebKit reports it as a page error).
    let frame = 0;
    const later = () => { if (frame) return; frame = requestAnimationFrame(() => { frame = 0; fit(); }); };
    const observer = new ResizeObserver(later);
    observer.observe(outer);
    for (const child of inner.children) observer.observe(child);
    // An incremental board can add or replace pieces while the call is running.
    // Keep listening to those pieces without reinstalling on every speech update.
    let pieces;
    if (typeof MutationObserver === 'function') {
      pieces = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.removedNodes) if (node.nodeType === 1) observer.unobserve(node);
          for (const node of record.addedNodes) if (node.nodeType === 1) observer.observe(node);
        }
        fitted = null; hold.reset();
        later();
      });
      pieces.observe(inner, {childList:true});
    }
    return () => { pieces?.disconnect(); observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [scroller, page, key, galleries, dense.key, dense.on]);
  return dense.key === key && dense.on;
}

// One page of the canvas: its blocks, fitted to the panel.
function Sheet({scene, app, visible, spoken, loadPhoto, enlarge, caption = '', works = null}) {
  const box = useRef(null), sheet = useRef(null);
  const [missing, setMissing] = useState(() => new Set());
  const galleries = useRef(new Map()).current;
  const dense = useFit(box, sheet, scene.serial, galleries);
  // While V speaks the mark follows the voice; otherwise it stays where the director put it.
  // (`works`: the call's shelf of made things: what each id is, the one the caller has picked, and how to pick, report and act.)
  // (`pin`: the place on a picture V is on, when it is on one; the mark is then on what the picture belongs to.)
  // The place the caller last tapped or swiped to (a map's pin, a place card), held for a while (see placeOn).
  const [chosen, setChosen] = useState({id: '', at: 0, serial: scene.serial});
  // The caller can ask for a point without a spoken explanation. Hold it
  // through a short acknowledgment, then give control back to the speech.
  const [expired, expire] = useState(0);
  const guide = scene.guide?.rev === scene.rev && expired !== scene.rev ? scene.guide : null;
  useEffect(() => {
    if (!guide) return;
    const timer = setTimeout(() => expire(scene.rev), 8000);
    return () => clearTimeout(timer);
  }, [guide?.rev]);
  const reveal = !guide && scene.reveal?.rev === scene.rev ? scene.reveal : null;
  const focus = guide?.id || spoken?.focus || scene.focus;
  // A silent board should not jump back to the first card while the caller
  // is inspecting or zooming into a place. Resume following a new spoken cue.
  const inspecting = chosen.focus === focus && scene.blocks.some(b => b.datum === 'wgs84');
  const choice = chosen.serial === scene.serial && (inspecting || Date.now() - chosen.at < HOLD_MS) ? chosen.id : '';
  useEffect(() => { if (!choice || inspecting) return; const timer = setTimeout(() => setChosen(old => ({...old, focus: null})), HOLD_MS - (Date.now() - chosen.at) + 20); return () => clearTimeout(timer); }, [choice, chosen.at, inspecting]);
  const pins = scene.canvas || guide ? scene.pins ?? [] : [];
  const shownPins = guide?.pin == null ? pins : pins.map((pin, i) => i === guide.pin ? {...pin, kind:guide.ring ? 'ring' : 'point'} : pin);
  const view = {galleries, lesson: scene.lesson, guide, reveal, focus, ahead: new Set(spoken?.ahead ?? []), loadPhoto, enlarge, place: {id: choice, choose: id => setChosen({id, focus, at: Date.now(), serial: scene.serial})}, cards: placeCards(scene),
    assets: works?.assets ?? null, photos: works?.photos ?? null, picked: works?.picked ?? '', pick: works?.pick, shown: works?.shown, act: works?.act, autoSound: works?.autoSound, film: works?.film, inline: works?.inline, title: scene.title,
    canvas: scene.canvas === true, pins:shownPins, pin:shownPins[guide ? guide.pin : spoken?.pin] ?? null};
  if (guide) { view.ahead.delete(guide.id); view.ahead.delete(guide.id.split('/')[0]); }
  // A lone print can lead the canvas, but never reserve a column for a missing image.
  // Keep a live report in place as illustrations arrive. The print can still carry pins.
  const modelled = scene.blocks.some(block => block.t === 'model');
  const print = scene.canvas && !modelled ? heroPhoto(scene) : null;
  const unavailable = query => missing.has(query) || works?.photos?.get?.(query)?.wrong;
  const hero = print && !unavailable(print.query) && !app?.renderDocument ? print : null;
  // Reveal a committed edit on its current page, even for a silent
  // correction. This is one scroll after layout, with no new pointer,
  // speech cue or persistent focus. Tapping or scrolling takes precedence.
  const revealed = useRef(null);
  useEffect(() => {
    const host=box.current;
    if (!host || !visible || !reveal || app || revealed.current===reveal.rev) return;
    const controller=new AbortController();
    const cancel=()=>{ revealed.current=reveal.rev; controller.abort(); };
    for (const type of ['pointerdown','wheel','touchstart','keydown'])
      host.addEventListener(type,cancel,{signal:controller.signal,passive:true});
    const frame=requestAnimationFrame(()=>{
      if (controller.signal.aborted) return;
      cancel();
      if (host.closest('.board[data-tv-board]:focus-within')) return;
      const target=host.querySelector('[data-reveal]') ?? host.querySelector('[data-reveal-root]');
      if (!target) return;
      const at=target.getBoundingClientRect(), area=host.getBoundingClientRect();
      const table=target.closest('.board-table-scroll');
      if (table) {
        const bounds=table.getBoundingClientRect();
        if (at.left<bounds.left || at.right>bounds.right) table.scrollLeft+=at.left-bounds.left-(bounds.width-at.width)/2;
      }
      // Show the surrounding group when it fits, otherwise lead with
      // the actual edited item. A new column may sit in a lower band.
      const group=target.closest('.board-vs-band, .board-block')?.getBoundingClientRect();
      const spot=group && group.height<=area.height-24 ? group : at;
      if (spot.top>=area.top+12 && spot.bottom<=area.bottom) return;
      const offset=Math.max(12,(area.height-spot.height)*0.35);
      host.scrollTo?.({top:host.scrollTop+spot.top-area.top-offset,behavior:'smooth'});
    });
    return ()=>{ cancelAnimationFrame(frame); controller.abort(); };
  },[visible,reveal?.rev,Boolean(app)]);
  // Late image dimensions, page fitting and a new table band can all move
  // a target after the first scroll. Correct only an actual miss, while the
  // same cue owns the page. The first manual gesture always wins.
  useEffect(()=>{
    const host=box.current, body=sheet.current;
    if (!visible || app || !host || !body || !(guide || reveal) ||
        host.closest('.board[data-tv-board]:focus-within')) return;
    const controller=new AbortController();
    let settle,limit,observer;
    const check=()=>{
      const target=guide ? host.querySelector('[data-direct],[data-aim],[data-guided]') :
        host.querySelector('[data-reveal]') ?? host.querySelector('[data-reveal-root]');
      if (!target || controller.signal.aborted) return;
      const a=target.getBoundingClientRect(),b=host.getBoundingClientRect();
      if (!a.height || !b.height || a.top>=b.top+6 && (a.bottom<=b.bottom-6 || a.height>b.height-24)) return;
      host.scrollTo?.({top:host.scrollTop+a.top-b.top-Math.max(12,(b.height-a.height)*.32),behavior:'smooth'});
    };
    const queue=()=>{clearTimeout(settle);settle=setTimeout(check,405);};
    const stop=()=>{controller.abort();clearTimeout(settle);clearTimeout(limit);observer?.disconnect();};
    for (const type of ['pointerdown','wheel','touchstart','keydown'])
      host.addEventListener(type,stop,{signal:controller.signal,passive:true});
    host.addEventListener('load',queue,{capture:true,signal:controller.signal});
    if (typeof ResizeObserver==='function') {
      observer=new ResizeObserver(queue); observer.observe(body);observer.observe(host);
    }
    queue();
    limit=setTimeout(stop,6500);
    return stop;
  },[visible,guide?.rev,reveal?.rev,Boolean(app)]);
  // Only the page V is on follows the voice, and only up and down inside the page: scrollIntoView
  // also scrolled the strip of pages sideways, to whichever page last had a focus, while the board
  // brought the view back to V's page; on a phone the view swung between two pages (11/14).
  useEffect(() => {
    // An interactive sheet is under the caller's hand. Keep highlighting
    // spoken notes, but never scroll the controls away to follow a line.
    if (app) return;
    const host = box.current, target = guide ? host?.querySelector('[data-direct],[data-aim],[data-guided]') ?? host?.querySelector('[data-now]') : spoken && view.focus ? host?.querySelector('[data-now]') : null;
    if (!host || !target || host.closest('.board[data-tv-board]:focus-within')) return;
    const at = target.getBoundingClientRect(), frame = host.getBoundingClientRect();
    const table = guide && target.closest('.board-table-scroll');
    if (table) {
      const area = table.getBoundingClientRect();
      if (at.left < area.left || at.right > area.right) table.scrollLeft += at.left - area.left - (area.width - at.width) / 2;
    }
    const margin=guide?.pin!=null ? Math.min(48,Math.max(12,(frame.height-at.height)/2)) : 12;
    if (at.top >= frame.top + margin && at.bottom <= frame.bottom - margin) return;
    const top = host.scrollTop + (at.top < frame.top + margin ? at.top - frame.top - margin : at.bottom - frame.bottom + margin);
    host.scrollTo?.({top, behavior: 'smooth'});
  }, [view.focus, scene.rev, Boolean(spoken), Boolean(app)]);
  // The canvas's pointer (scene.canvas): one on the page, where V's voice is - at the place on a
  // photograph the stage marks for it ([data-aim]), else on the written item V is on. It is placed by
  // looking at where that is on the page as laid out (a photograph may arrive, the page may be refitted),
  // and goes away when V stops speaking.
  const pointer = useRef(null), ring = useRef(null);
  useEffect(() => {
    const body = sheet.current, hand = pointer.current;
    if (!body || !hand) return;
    if (!spoken && !guide) { hand.removeAttribute('data-on'); return; }
    const place = () => {
      const aim = body.querySelector('[data-aim]'), item = aim ? null : body.querySelector(guide ? '[data-direct]' : '[data-now]');
      const heading = guide && !guide.cell && item?.querySelector(':scope > .board-h > span');
      const target = aim ?? (heading && heading.textContent === guide.label ? heading :
        guide?.cell ? item?.querySelector(':scope > span, :scope > strong') ?? item : item?.querySelector('.board-key-text') ?? item);
      const frame = body.getBoundingClientRect(), at = target?.getBoundingClientRect();
      if (!at || !frame.width || !frame.height || !aim && !at.width) { hand.removeAttribute('data-on'); return; }
      if (ring.current) {
        ring.current.setAttribute('viewBox', [0,0,frame.width,frame.height].join(' '));
        ring.current.firstElementChild.setAttribute('d', handRing(at.left - frame.left + at.width / 2, at.top - frame.top + at.height / 2, at.width / 2 + 6, at.height / 2 + 4, guide.id));
      }
      const x = aim ? at.left : at.left + (guide ? at.width * .82 : Math.min(at.width * .5, 46)), y = aim ? at.top : at.top + at.height * (guide ? .95 : .72);
      hand.style.left = `${((x - frame.left) / frame.width * 100).toFixed(2)}%`;
      hand.style.top = `${((y - frame.top) / frame.height * 100).toFixed(2)}%`;
      hand.setAttribute('data-on', 'true');
    };
    place();
    const timer = setInterval(place, 300);
    // A new comparison band can move a target before the next pointer tick.
    const target = guide?.cell && body.querySelector('[data-direct]');
    const observer = target && typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    observer?.observe(body);
    observer?.observe(target);
    return () => { clearInterval(timer); observer?.disconnect(); };
  }, [view.focus, scene.rev, Boolean(spoken), Boolean(scene.canvas), guide?.rev]);
  // Pen marks V has reached are on their items; the others are still to come.
  const blocks = markedBlocks(scene, view.ahead).filter(block => !(block.t === 'photo' && unavailable(block.query)));
  const diagrams = blocks.filter(b => !SMALL.has(b.t));
  const spread = blocks.length === 3 && !hero && diagrams.every(b =>
    !b.w && ['versus', 'timeline', 'compare', 'flow'].includes(b.t))
    ? diagrams.length === 1 ? 'aside' : diagrams.length === 2 && blocks.some(b => b.t === 'sticky') ? 'pair' : null
    : null;
  // Neighbours that each ask for part of the width (`w`) stand side by side.
  const rows = [];
  for (const block of blocks) {
    const last = rows.at(-1);
    // (When the page would not fit, its main blocks pair up as if each had asked for half.)
    // (A gallery keeps the whole width: its pictures are what the caller asked to see. So do a map and its cards:
    // paired, the cards were a narrow strip beside the map with the neighbouring card cut off, 12-08.)
    // (A canvas is never paired: on a wide panel it has the left column to itself, see styles.css.)
    const halves = piece => dense && piece.t !== 'html' && piece.t !== 'table' && !(piece.t === 'versus' && piece.sides.length > 2) && !SMALL.has(piece.t) && piece.look !== 'gallery' && piece.t !== 'stage' && piece.t !== 'map' && piece.t !== 'places' && piece !== hero;
    const width = block.t === 'stage' ? undefined : block.w ?? (halves(block) ? 'half' : undefined), ahead = last?.[0].t === 'stage' ? undefined : last?.[0].w ?? (last && halves(last[0]) ? 'half' : undefined);
    if (width && ahead && last.length < (ahead === 'third' ? 3 : 2)) last.push(block); else rows.push([block]);
  }
  return (
    <div className="board-scroll" ref={box} role="region" aria-live="polite" aria-label="画面内容" tabIndex={0}
      onScroll={event => { const host=event.currentTarget; host.toggleAttribute('data-scrolled',host.scrollTop>0); }}
      // A tap on the page itself, not on a picture or a control, lets go of the picked thing ("这张" was stuck once picked).
      onClick={event => { if (view.picked && view.pick && !event.target.closest?.('button,a,input,label,[role=button],[data-enlarge],.board-thumb,.board-work-acts')) view.pick(''); }}>
      <div className="board-body" ref={sheet} data-spread={spread}
        data-widget={app ? (blocks.length ? 'with-notes' : 'solo') : undefined}
        data-side={blocks.some(block => SMALL.has(block.t) && block !== hero) && blocks.some(block => !SMALL.has(block.t) || block === hero) || undefined} data-lead={hero || modelled ? 'true' : undefined} data-cue={scene.cue || undefined}>
        {/* Nothing drawn yet: V's words, so the page is not empty while the picture is on its way. */}
        {/* (Not where the picture follows cues the model wrote: there it decides what shows first.) */}
        {app && <BoardGuard retry={app.serial}><BoardApp app={app} visible={visible} titled={!sameTitle(sheetHeading(scene, app), app.title)} /></BoardGuard>}
        {app && blocks.length > 1 && <div className="board-widget-history">讲解记录</div>}
        {!app && !blocks.length && caption && !scene.cue && <p className="board-caption">{caption}</p>}
        {rows.map(row => row.length > 1
          ? <div key={`${scene.serial}:row:${row[0].id}`} className="board-row" data-n={Math.min(3, row.length)} data-w={row[0].w ?? 'half'}>{row.map(piece)}</div>
          : piece(row[0]))}
        {guide?.ring && guide.pin == null && <svg className="board-direct-ring" ref={ring} key={scene.rev} aria-hidden="true"><path className="board-pin-ring" data-on="true" pathLength="1" /></svg>}
        {(scene.canvas || guide) && <i className="board-pointer" ref={pointer} aria-hidden="true"><Cursor /></i>}
      </div>
    </div>
  );
  // (`scene.edits`: pieces of a lesson page rewritten while it is up, {id: 'new' | 'changed'}: drawn being rewritten.
  // A rewritten piece gets a fresh key so its drawing-on plays again.)
  function piece(block) {
    const key = `${scene.serial}:${block.id}${scene.edits?.[block.id] ? ':' + scene.rev : ''}`, small = SMALL.has(block.t);
    const paper = block.tone ?? PAPER[block.t];
    const updated = reveal?.id.split('/')[0] === block.id || undefined;
    const direct = guide?.id === block.id && !guide.cell && guide.pin == null || undefined;
    if (block.t === 'photo') return (
      <figure key={key} data-region={block.id} className="board-block board-photo" data-guided={guide?.id===block.id && view.pin?.img === block.query || undefined} data-direct={direct} data-reveal-root={updated} data-type="photo" data-edit={scene.edits?.[block.id]} data-size={block === hero ? 'wide' : 'small'} data-hero={block === hero || undefined} data-ink={String(!view.ahead.has(block.id))} style={{'--tilt': block === hero ? '0deg' : tilt(key, 3) + 'deg'}}>
        <Photo block={block} loadPhoto={loadPhoto} enlarge={enlarge} view={guide ? guide.id===block.id && view.pin?.img===block.query ? view : null : block===print ? view : null} onMissing={() => setMissing(old => new Set(old).add(block.query))} />
      </figure>
    );
    const View = RENDER[block.t];
    if (!View) return null;
    return (
      <div key={key} data-region={block.id} className="board-block" data-direct={direct} data-reveal-root={updated} data-type={block.t} data-edit={scene.edits?.[block.id]} data-look={block.look} data-size={small ? 'small' : 'wide'} data-paper={paper} data-ink={view.ahead.has(block.id) ? 'false' : undefined}
        data-repeat={app && (sameTitle(block.h, scene.title) || sameTitle(block.h, app.title)) || undefined}
        data-held={view.focus.split('/')[0] === block.id || undefined} style={{'--tilt': tilt(key, small ? 2.6 : paper ? .6 : 0) + 'deg'}}>
        <BoardGuard retry={`${key}:${scene.rev}`}><View block={block} view={view} /></BoardGuard>
      </div>
    );
  }
}

// A piece of the board that fails to draw takes only itself away: the call page, its
// conversation and controls stay (11/21: a gallery's render loop blanked the whole page).
// It is tried again when the page changes (`retry`).
class BoardGuard extends React.Component {
  constructor(props) { super(props); this.state = {failed: false, retry: props.retry}; }
  static getDerivedStateFromError() { return {failed: true}; }
  static getDerivedStateFromProps(props, state) { return props.retry !== state.retry ? {failed: false, retry: props.retry} : null; }
  componentDidCatch(error) { try { console.error('[board] a piece could not be drawn', error); } catch {} }
  render() { return this.state.failed ? (this.props.fallback ?? null) : this.props.children; }
}

/**
 * The canvas. Every page drawn in the call stays on it, side by side; the
 * panel looks at one of them. The view slides to the page V is drawing on.
 * To look back the caller swipes (or scrolls sideways): the pages are a
 * snapping strip, with nothing on screen to operate. V drawing again brings
 * the view back to where V is.
 */
export function Board(props) {
  return <BoardGuard retry={`${props.scene?.serial}:${props.scene?.rev}`}><Canvas {...props} /></BoardGuard>;
}
// A broadcast that has ended stays on the board as its recording, framed like any made video.
function Recorded({clip, save, tv}) {
  const [saved, setSaved] = useState('');
  return <div className="board-scroll" tabIndex={tv ? 0 : undefined} role="region" aria-label="画面内容"><div className="board-body board-live-media"><figure className="board-work improv-stage" data-kind="live" data-state="ready">
    <div className="board-work-frame" style={{'--shape': clip.shape || 16 / 9}}>
      {clip.recording ? <video className="board-work-print" data-loaded="true" src={clip.recording} poster={clip.poster} playsInline controls preload="metadata" aria-label="直播录像" />
        : clip.poster ? <img className="board-work-print" data-loaded="true" src={clip.poster} alt="直播停下时的画面" />
        : <div className="board-work-failed"><p>本场没有画面</p></div>}
    </div>
    <figcaption>
      {clip.name && <span className="board-work-name">{clip.name}</span>}
      <small>{clip.recording ? '直播录像' : clip.done ? '本场没有可保存的录像' : '正在整理录像…'}</small>
      {clip.recording && <button type="button" className="improv-end" onClick={async () => setSaved(await save({src: clip.recording, kind: 'video', name: clip.name ? clip.name + ' 直播' : '直播录像'}))}>{saved || '保存录像'}</button>}
    </figcaption>
    {clip.caption && <p className="improv-cue">{clip.caption}</p>}
  </figure></div></div>;
}
function Canvas({scene, app, hidden, tv, recordings = [], liveMedia, liveId, liveFocus, canvas, spoken, caption = '', loadPhoto, onClose, onReport = null, works = null}) {
  const pages = canvas?.zones?.length ? canvas.zones.map(zone => zone.serial === scene.serial ? scene : zone) : [scene];
  if (liveId || recordings.length) {
    if (pages.length === 1 && !scene.title && !scene.blocks.length) pages.pop();
    for(const clip of recordings)if(clip.id!==liveId)pages.push({serial:clip.id,title:"直播录像",blocks:[],clip});
    if(liveId)pages.push({serial: liveId, title: "直播中", blocks: []});
  }
  // A live component belongs to one ordinary sheet. Keep its original
  // sheet if a new scene replaces it, never a second copy in the page strip.
  const appPage = app && (pages.find(item => item.serial === app.page?.serial) || app.page || scene);
  if (appPage && !pages.includes(appPage)) pages.unshift(appPage);
  const appIndex = pages.indexOf(appPage);
  const active = Math.max(0, pages.findIndex(page => page.serial === scene.serial));
  const track = useRef(null);
  const [inView, setInView] = useState(active);
  // The picture being looked at large, with the others of its page to turn to (board-viewer.jsx).
  const [viewing, setViewing] = useState(null);
  const look = element => {
    const pictures = pagePictures(element?.closest?.('.board-page')), start = pictures.findIndex(item => item.element === element);
    if (start >= 0) setViewing({items: pictures.map(({element: from, ...item}) =>
      ({...item,artwork:inkByPlane.get(from.querySelector('.paper-ink-plane'))})), start});
  };
  const go = index => {
    const strip = track.current;
    const destination = strip?.children[index];
    if (!destination) return;
    const focused = strip.ownerDocument.activeElement;
    if (strip.contains(focused) && !destination.contains(focused)) {
      // A focused control on the old sheet would stay offscreen after the turn.
      destination.querySelector('.board-scroll')?.focus({preventScroll: true});
    } else if (focused?.matches('.board-dots [aria-current="page"]') && strip.parentElement.contains(focused)) {
      strip.parentElement.querySelector('.board-dots')?.children[index]?.focus({preventScroll: true});
    }
    strip.scrollTo?.({left: strip.clientWidth * index, behavior: 'instant'});
    setInView(index);
  };
  const selectPage = index => {
    go(index);
    if (tv) track.current?.children[index]?.querySelector('.board-scroll')?.focus({preventScroll: true});
  };
  // The remote's OK enters the visible pictures/actions. Android may dispatch
  // either Enter or click(), depending on whether its WebView owns key focus.
  const enterContent = event => {
    const region = event.target;
    if (!tv || !region.matches('.board-scroll')) return;
    const frame = region.getBoundingClientRect();
    const first = [...region.querySelectorAll('button:enabled, [tabindex="0"]')].find(item => {
      const rect = item.getBoundingClientRect();
      return rect.width && rect.height && rect.bottom > frame.top && rect.top < frame.bottom;
    });
    if (first) { event.preventDefault(); first.focus({preventScroll: true}); }
  };
  const lastLive = useRef(null);
  const lastScene = useRef(`${scene.serial}:${scene.rev}`);
  useLayoutEffect(() => {
    if (liveId) {
      if (lastLive.current !== liveId || liveFocus) go(pages.length - 1);
    } else if(lastLive.current && pages.some(p=>p.serial===lastLive.current))go(pages.findIndex(p=>p.serial===lastLive.current));
    else go(active);
    lastLive.current = liveId;
  }, [liveId, liveFocus]);
  // V drawing anything on its page brings the view there, from a recording too.
  // During a broadcast the live page keeps the view; V's page waits one swipe away.
  // Revisions on the same sheet preserve its component and its live state.
  const selection = useRef({});
  useLayoutEffect(() => {
    const key = `${scene.serial}:${scene.rev}`, changed = lastScene.current !== key;
    lastScene.current = key;
    const last = selection.current;
    // The director can start the next page while the code is still being
    // written. Keep the working sheet visible until its replacement arrives.
    const requested = app && (last.id !== app.id || app.draft && last.draft !== app.draft);
    if (app && !hidden && (requested || last.selected && (app.draft || last.serial === scene.serial))) {
      if (requested || last.hidden || last.count !== pages.length || last.index !== appIndex) go(appIndex);
    } else if (liveId) {
      if (track.current && inView >= pages.length - 1) go(pages.length - 1);
    } else if (changed || inView >= pages.length) go(active);
  }, [active, pages.length, scene.serial, scene.rev, app?.id, app?.draft, appIndex, hidden]);
  const onScroll = () => { const strip = track.current; if (strip?.clientWidth) setInView(Math.max(0, Math.min(pages.length - 1, Math.round(strip.scrollLeft / strip.clientWidth)))); };
  const page = pages[Math.min(inView, pages.length - 1)];
  useLayoutEffect(() => {
    selection.current = {id:app?.id, draft:app?.draft, index:appIndex, selected:page === appPage, count:pages.length, serial:scene.serial, hidden};
  });
  useEffect(() => {
    const current=track.current?.querySelector('.board-page[data-current]');
    if(!current || page.clip || page.serial===liveId || !works?.visible)return;
    const report=()=>{
      const ids=[];
      for(const pic of pagePictures(current)){
        const id=pic.asset || works.photos?.get(pic.query)?.id;
        const img=pic.element.querySelector('img.board-work-print,img');
        if(pic.kind==='image' && id && img?.naturalWidth && !ids.includes(id)){
          ids.push(id);works.shown?.(id,img.naturalWidth/img.naturalHeight);
        }
      }
      // Alongside the existing visible-photo IDs, report a manual page
      // change once. Following the voice sends no per-word or per-frame traffic.
      const board=current.querySelector('.board-scroll');
      const area=board?.getBoundingClientRect();
      const inFrame=element=>{
        const box=element.getBoundingClientRect();
        return box.width>1 && box.height>1 && box.top<area.bottom-4 && box.bottom>area.top+4 &&
          box.left<area.right && box.right>area.left && !element.closest('[data-ink="false"]');
      };
      const images=[...current.querySelectorAll('.board-thumb img,.board-print img')].filter(img=>img.naturalWidth && img.getClientRects().length);
      const regions=[...current.querySelectorAll('.board-block[data-region]')];
      const layout=area?.width && area.height ? {
        serial:page.serial,version:page.rev,width:board.clientWidth,height:board.clientHeight,
        blocks:regions.length,images:images.length,onScreen:images.filter(inFrame).length,
        visible:regions.reduce((mask,element)=>{
          const index=page.blocks?.findIndex(b=>b.id===element.dataset.region) ?? -1;
          return index<0 || !inFrame(element) ? mask : mask | (1 << index);
        },0),
        overflow:Math.max(0,board.scrollWidth-board.clientWidth),scroll:Math.round(Math.max(0,board.scrollTop)),content:board.scrollHeight,
      } : undefined;
      works.visible(ids,page.serial === scene.serial ? 0 : page.serial,layout);
    };
    let timer;
    const schedule=()=>{clearTimeout(timer);timer=setTimeout(report,130);};
    schedule();const observer=new MutationObserver(schedule);
    observer.observe(current,{subtree:true,childList:true,attributes:true,attributeFilter:['src','data-asset','data-ink']});
    current.addEventListener('load',schedule,true);
    current.addEventListener('scrollend',schedule,true);
    const resize=typeof ResizeObserver==='function' ? new ResizeObserver(schedule) : null;
    resize?.observe(current);
    return ()=>{clearTimeout(timer);resize?.disconnect();observer.disconnect();current.removeEventListener('load',schedule,true);
      current.removeEventListener('scrollend',schedule,true);};
  },[page.serial,scene.serial,scene.rev,works?.photos,works?.assets,works?.visible,liveId]);
  // A page that goes further into something on an earlier page is titled with where it came from.
  const parent = page.from ? pages.find(item => `z${item.serial}` === page.from) : null;
  const title = sheetHeading(page, page === appPage ? app : null);
  return (
    <section className="board" style={hidden ? {display:"none"} : undefined} data-tv-board={tv || undefined} data-pages={pages.length} aria-label={title ? `画面：${title}` : '画面'}>
      <header className="board-top">
        {title ? <h2 key={page.serial} className="board-title">{parent?.title && <small>{parent.title} ›</small>}<span>{title}</span><Stroke className="board-title-line" d={underline(title)} /></h2> : <span />}
        {/* (A made thing's own card in the conversation is not a report to open: the thing is here on the page.) */}
        {onReport && (page !== appPage || page.blocks.length > 0) && !page.clip && page.serial !== liveId && !page.blocks.some(block => block.t === 'work') && <button type="button" className="board-report" onClick={onReport}>完整报告</button>}
        <button type="button" className="board-close" aria-label="收起画面" onClick={onClose}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </header>
      <div className="board-track" ref={track} onScroll={onScroll} onClick={tv ? enterContent : undefined}
        onKeyDown={tv ? event => { if (event.key === 'Enter') enterContent(event); } : undefined}>
        {pages.map((item, index) => (
          <div key={item === appPage && app.fromBlank ? "live-first" : item.serial} className="board-page" data-lesson={item.lesson || undefined} data-current={index === inView || undefined} aria-hidden={index !== inView || undefined}>
            <BoardGuard retry={`${item.serial}:${item.rev}`}>
              {item.serial === liveId ? <div className="board-scroll" tabIndex={tv ? 0 : undefined} role="region" aria-label="画面内容"><div className="board-body board-live-media">{liveMedia}</div></div> : item.clip ? <Recorded tv={tv} clip={item.clip} save={works?.save}/> : <Sheet scene={item} app={item === appPage ? app : null} visible={index === inView && !hidden} spoken={index === active ? spoken : null} caption={index === active ? caption : ''} loadPhoto={loadPhoto} enlarge={look} works={works} />}
            </BoardGuard>
          </div>
        ))}
      </div>
      {pages.length > 1 && <nav className="board-dots" aria-label="画面分页">{pages.map((item, index) => <button key={item.serial} type="button" aria-label={item.serial === liveId ? "查看直播画面" : item.clip ? "查看直播回放" : "查看第" + (index + 1) + "页"} aria-current={index === inView ? "page" : undefined} onClick={() => selectPage(index)}><b data-current={index === inView || undefined}/></button>)}</nav>}
      {viewing && <Viewer items={viewing.items} start={viewing.start} works={works} onClose={() => setViewing(null)} />}
    </section>
  );
}
