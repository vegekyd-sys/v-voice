// The renderer of a board's 3D model (board-model.mjs), with Three.js. Built on
// its own into board-three.js (scripts/build-ui.mjs) and loaded by the page only
// when a model is on the board, so calls without one never fetch it. Exposes
// globalThis.VBoardThree = {supported, mount}.
// It draws data only: the parts and steps the service has already validated.
// Phone first: few polygons, a capped pixel ratio, no shadows, and no frames
// drawn while nothing moves or while the model is off screen.
import {
  AdditiveBlending, BoxGeometry, BufferGeometry, CatmullRomCurve3, Color, ConeGeometry, CylinderGeometry, DirectionalLight,
  DoubleSide, ExtrudeGeometry, Float32BufferAttribute, Group, HemisphereLight, Line, LineDashedMaterial, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, Points, PointsMaterial, PerspectiveCamera, Quaternion, Raycaster, Scene, Shape, SphereGeometry, TorusGeometry, Vector3,
  WebGLRenderer, Euler, Box3, MathUtils,
} from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {lineage, modelState, pathPoint} from './board-model.mjs';

const LOOKS = {
  white: {color: 0xf2f2ee, roughness: .5, metalness: .05}, black: {color: 0x22252b, roughness: .55}, grey: {color: 0x8b9098, roughness: .6},
  steel: {color: 0xb9c0c9, roughness: .32, metalness: .6}, gold: {color: 0xd8a33e, roughness: .3, metalness: .7}, red: {color: 0xd8433b},
  orange: {color: 0xf08a24}, yellow: {color: 0xf2c230}, green: {color: 0x4aa866}, blue: {color: 0x3b78d6}, purple: {color: 0x8a5cd6},
  brown: {color: 0x7a5230, roughness: .8}, glass: {color: 0xbfe6ff, roughness: .1, opacity: .35}, water: {color: 0x1f6aa8, roughness: .18, metalness: .1},
  ground: {color: 0x6f8a52, roughness: .95}, concrete: {color: 0x9c9b95, roughness: .9}, earth: {color: 0x2f6cb4, roughness: .7},
};
// (No sky, `none`: the canvas is see-through and the model stands on the page.)
const SKIES = {day: 0x9fd3ff, dusk: 0xf0a878, night: 0x0d1530, space: 0x02030a};
const STARS = {day: 0, dusk: .15, night: .75, space: 1};
const GLOW = new Color(0xffa733);
const ease = t => t < .5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const pop = t => { const c = 1.4; return t >= 1 ? 1 : 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; };

export function supported() {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(globalThis.WebGLRenderingContext && (canvas.getContext('webgl2') || canvas.getContext('webgl')));
  } catch { return false; }
}

function material(part) {
  const name = part.mat || (part.k === 'floor' ? 'ground' : part.k === 'arrow' ? 'yellow' : 'white');
  if (name === 'glow' || part.k === 'arrow' && !part.mat) return new MeshBasicMaterial({color: name === 'glow' ? 0xffc25a : LOOKS[name].color});
  if (name.startsWith('#')) return new MeshStandardMaterial({color: new Color(name), roughness: .55, metalness: .1});
  const look = LOOKS[name] ?? LOOKS.white;
  return new MeshStandardMaterial({color: look.color, roughness: look.roughness ?? .55, metalness: look.metalness ?? .08,
    ...(look.opacity ? {transparent: true, opacity: look.opacity, depthWrite: false} : {}), ...(part.k === 'fin' || part.k === 'grid' ? {side: DoubleSide} : {})});
}

// What a part looks like, standing on its pivot (y up), in its own units.
function body(part) {
  const k = part.k;
  if (k === 'box') { const [w, h, d] = part.size; return new BoxGeometry(w, h, d).translate(0, h / 2, 0); }
  if (k === 'cyl') return new CylinderGeometry(part.r2 ?? part.r, part.r, part.len, 24).translate(0, part.len / 2, 0);
  if (k === 'cone') return new ConeGeometry(part.r, part.len, 24).translate(0, part.len / 2, 0);
  if (k === 'sphere') return new SphereGeometry(part.r, 24, 16);
  if (k === 'ring') return new TorusGeometry(part.r, part.tube ?? part.r * .06, 8, 48).rotateX(Math.PI / 2);
  if (k === 'floor') { const [w, d] = part.size, h = Math.max(.01, Math.min(w, d) * .01); return new BoxGeometry(w, h, d).translate(0, -h / 2, 0); }
  if (k === 'fin') {
    const [w, h] = part.size, depth = part.size[2] ?? Math.max(.01, Math.min(w, h) * .06), shape = new Shape();
    shape.moveTo(0, 0); shape.lineTo(w, 0); shape.lineTo(w, h * .35); shape.lineTo(0, h); shape.closePath();
    return new ExtrudeGeometry(shape, {depth, bevelEnabled: false}).translate(0, 0, -depth / 2);
  }
  if (k === 'grid') {
    // A lattice panel: a frame and a few bars each way, sticking out from its pivot along +x.
    const [w, h] = part.size, bar = Math.min(w, h) * .07, deep = part.size[2] ?? Math.min(w, h) * .22, bars = [];
    for (const x of [bar / 2, w / 3, w * 2 / 3, w - bar / 2]) bars.push(new BoxGeometry(bar, h, deep).translate(x, h / 2, 0));
    for (const y of [bar / 2, h / 3, h * 2 / 3, h - bar / 2]) bars.push(new BoxGeometry(w, bar, deep).translate(w / 2, y, 0));
    return mergeGeometries(bars);
  }
  if (k === 'leg') {
    const len = part.len, strut = new CylinderGeometry(len * .03, len * .045, len, 8).translate(0, len / 2, 0);
    return mergeGeometries([strut, new CylinderGeometry(len * .08, len * .08, len * .02, 12).translate(0, len, 0)]);
  }
  if (k === 'arrow') {
    const len = part.len;
    return mergeGeometries([new CylinderGeometry(len * .03, len * .03, len * .75, 10).translate(0, len * .375, 0), new ConeGeometry(len * .085, len * .25, 16).translate(0, len * .875, 0)]);
  }
  return null;
}

function flame(part) {
  const group = new Group(), make = (r, len, color, opacity) => {
    const mesh = new Mesh(new ConeGeometry(r, len, 20, 1, true).rotateX(Math.PI).translate(0, -len / 2, 0),
      new MeshBasicMaterial({color, transparent: true, opacity, blending: AdditiveBlending, depthWrite: false, side: DoubleSide}));
    mesh.userData.flame = true;
    group.add(mesh);
    return mesh;
  };
  make(part.r, part.len, part.mat && LOOKS[part.mat] ? LOOKS[part.mat].color : 0xff7a1f, .75);
  make(part.r * .55, part.len * .55, 0xfff0b8, .9);
  return group;
}

function pathLine(part) {
  const points = [];
  for (let index = 0; index + 2 < part.p.length; index += 3) points.push(new Vector3(part.p[index], part.p[index + 1], part.p[index + 2]));
  const curve = new CatmullRomCurve3(points, false, 'catmullrom', .5), samples = curve.getPoints(96);
  const geometry = new BufferGeometry().setFromPoints(samples);
  const size = new Box3().setFromPoints(samples).getSize(new Vector3()).length();
  const line = new Line(geometry, new LineDashedMaterial({color: part.mat && LOOKS[part.mat] ? LOOKS[part.mat].color : part.mat?.startsWith('#') ? new Color(part.mat) : 0xffd166, dashSize: size / 40, gapSize: size / 70}));
  line.computeLineDistances();
  line.userData.count = samples.length;
  return line;
}

function stars() {
  const values = [];
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let index = 0; index < 600; index++) {
    const u = random() * 2 - 1, a = random() * Math.PI * 2, s = Math.sqrt(1 - u * u);
    values.push(s * Math.cos(a) * 900, u * 900, s * Math.sin(a) * 900);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(values, 3));
  return new Points(geometry, new PointsMaterial({color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0, depthWrite: false}));
}

/**
 * Draw models into `host` (an element the page sizes). Returns {show(model, step), destroy()}.
 * `onFail` is called when WebGL is lost; the page then draws the steps without the model.
 */
export function mount(host, {onFail = () => {}, onTurn = () => {}} = {}) {
  const phone = Math.min(screen?.width ?? 1000, screen?.height ?? 1000) < 600;
  const ratio = Math.min(globalThis.devicePixelRatio || 1, phone ? 1.75 : 2);
  const renderer = new WebGLRenderer({antialias: ratio < 2, alpha: true, powerPreference: 'low-power'});
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(ratio);
  const canvas = renderer.domElement;
  canvas.className = 'board-model-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const labels = document.createElement('div');
  labels.className = 'board-model-labels';
  host.append(canvas, labels);
  const scene = new Scene(), camera = new PerspectiveCamera(40, 1, .05, 6000);
  const skyColor = new Color(SKIES.day);
  scene.add(new HemisphereLight(0xffffff, 0x445566, 1.6));
  const sun = new DirectionalLight(0xffffff, 2.2);
  sun.position.set(5, 10, 7);
  scene.add(sun);
  const sky = stars();
  scene.add(sky);
  let world = null, built = '', model = null, state = null, parts = new Map(), started = 0, duration = 1, lastStep = null, spinFrom = 0, dead = false;
  const cam = {target: new Vector3(), turn: 30, tilt: 15, dist: 10, ready: false};
  // The caller's own view (`held`): taken from the camera when they touch the model, turned, tilted and pinched as they
  // like, and kept while V goes on, so a step does not snap it back. Left alone, it glides back to the step's view:
  // after HOLD_MS, or sooner once a new step has come while it was held. Twice tapped, at once.
  let held = null, fling = {turn: 0, tilt: 0};

  function clear() {
    if (!world) return;
    world.traverse(object => { object.geometry?.dispose(); object.material?.dispose?.(); });
    scene.remove(world);
    for (const entry of parts.values()) entry.label?.remove();
    world = null; parts = new Map();
  }
  function build(next) {
    // (A model written again, a draft followed by the whole of it, keeps where each part it already had stands.)
    const kept = new Map([...parts].map(([id, entry]) => [id, {spec: JSON.stringify(entry.part), now: entry.now}]));
    clear();
    world = new Group();
    scene.add(world);
    for (const part of next.parts) {
      const holder = new Group(), pivots = [];
      const count = part.n ?? 1;
      for (let index = 0; index < count; index++) {
        const turn = new Group();
        turn.rotation.y = index * Math.PI * 2 / count;
        const pivot = new Group();
        turn.add(pivot); holder.add(turn); pivots.push(pivot);
        if (part.k === 'flame') pivot.add(flame(part));
        else if (part.k === 'path') pivot.add(pathLine(part));
        else { const geometry = body(part); if (geometry) { const mesh = new Mesh(geometry, material(part)); mesh.userData.part = part.id; pivot.add(mesh); } }
      }
      const parent = part.of ? parts.get(part.of)?.pivots[0] : world;
      (parent ?? world).add(holder);
      let label = null;
      if (part.h) { label = document.createElement('span'); label.className = 'board-model-label'; label.textContent = part.h; labels.append(label); }
      const at = new Vector3(...(part.at ?? [0, 0, 0])), quat = new Quaternion().setFromEuler(euler(part.rot));
      const was = kept.get(part.id)?.spec === JSON.stringify(part) ? kept.get(part.id).now : null;
      const now = was ? {...was, at: was.at.clone(), quat: was.quat.clone()} : {at: at.clone(), quat: quat.clone(), rot: part.rot ?? [0, 0, 0], s: 0, draw: 0};
      parts.set(part.id, {part, holder, pivots, label, from: {...now, at: now.at.clone(), quat: now.quat.clone()}, to: {at, quat, s: now.s, draw: now.draw}, now, along: null});
    }
    built = JSON.stringify([next.parts, next.bg]);
  }
  const euler = rot => new Euler(...(rot ?? [0, 0, 0]).map(value => MathUtils.degToRad(value)), 'XYZ');
  // Where a point of a path is, in the frame of the part moving along it, and which way the path heads there.
  const UP = new Vector3(0, 1, 0);
  function alongPath(entry, pathId, t) {
    const path = parts.get(pathId), parent = entry.holder.children[0];
    if (!path || !parent) return null;
    const point = pathPoint(path.part.p, t);
    path.pivots[0].updateWorldMatrix(true, false); parent.updateWorldMatrix(true, false);
    const at = parent.worldToLocal(path.pivots[0].localToWorld(new Vector3(...point.at)));
    const ahead = parent.worldToLocal(path.pivots[0].localToWorld(new Vector3(...point.at).add(new Vector3(...point.heading)))).sub(at).normalize();
    return {at, quat: new Quaternion().setFromUnitVectors(UP, ahead.lengthSq() > 0 ? ahead : UP)};
  }

  function show(next, step, {instant = false} = {}) {
    if (dead) return;
    // (Only the first model is put up at once; one written again glides from what was on screen.)
    if (JSON.stringify([next.parts, next.bg]) !== built) { if (!world) instant = true; build(next); }
    model = next;
    const jump = lastStep === null || step < lastStep || step > lastStep + 1;
    state = modelState(next, step);
    duration = instant ? 0 : jump ? .7 : state.dur;
    started = performance.now();
    if (step !== lastStep) { spinFrom = started; if (held) held.stepped = true; }
    lastStep = step;
    for (const [id, entry] of parts) {
      const target = state.parts.get(id), shown = target.shown;
      entry.from = {...entry.now, at: entry.now.at.clone(), quat: entry.now.quat.clone()};
      let at = new Vector3(...target.at), quat = new Quaternion().setFromEuler(euler(target.rot));
      // A part that went along a path ends where the path ends, heading along it.
      if (target.path) { const end = alongPath(entry, target.path, 1); if (end) { at = end.at; if (target.heading) quat = end.quat; } }
      entry.along = target.along && !instant && !jump ? target.path : null;
      entry.to = {at, quat, rot: target.heading ? null : target.rot, s: shown ? 1 : 0, draw: shown ? 1 : 0};
      if (instant) entry.now = {at: at.clone(), quat: quat.clone(), rot: entry.to.rot, s: entry.to.s, draw: entry.to.draw};
    }
    scene.background = SKIES[state.bg] === undefined ? null : skyColor.set(SKIES[state.bg]);
    host.dataset.sky = state.bg in SKIES ? state.bg : 'none';
    sky.material.opacity = STARS[state.bg] ?? 0;
    if (instant) cam.ready = false;
    wake();
  }

  // Which parts are seen: shown themselves and all they are fixed to.
  const seen = id => { const own = parts.get(id); return own && own.now.s > .02 && lineage(model, id).every(up => (parts.get(up)?.now.s ?? 0) > .02); };
  const box = new Box3(), scratch = new Box3();
  function bounds(id) {
    box.makeEmpty();
    // (Only what is drawn counts: a hidden part, and a flame, do not make the frame larger.)
    const take = entry => {
      entry.holder.updateWorldMatrix(true, true);
      entry.holder.traverseVisible(object => { if (object.isMesh && !object.userData.flame) { scratch.setFromObject(object); box.union(scratch); } });
    };
    // (What the step looks at is framed at its full size, even while it is still appearing.)
    if (id && parts.has(id)) {
      const entry = parts.get(id), was = entry.pivots.map(pivot => [pivot.scale.clone(), pivot.visible]);
      if (state.parts.get(id)?.shown) for (const pivot of entry.pivots) { pivot.scale.setScalar(1); pivot.visible = true; }
      take(entry);
      entry.pivots.forEach((pivot, index) => { pivot.scale.copy(was[index][0]); pivot.visible = was[index][1]; });
      entry.holder.updateWorldMatrix(true, true);
    }
    else for (const [key, entry] of parts) if (entry.part.k !== 'floor' && entry.part.k !== 'path' && !entry.part.of && seen(key)) take(entry);
    return box.isEmpty() ? null : box;
  }

  let frame = 0, visible = true, previous = 0;
  function wake() { if (!frame && visible && !dead) frame = requestAnimationFrame(tick); }
  function tick(time) {
    frame = 0;
    if (dead || !model || !state) return;
    const dt = Math.min(.1, previous ? (time - previous) / 1000 : 0); previous = time;
    const t = duration > 0 ? Math.max(0, Math.min(1, (time - started) / 1000 / duration)) : 1, e = ease(t);
    let moving = t < 1;
    for (const [, entry] of parts) {
      const {from, to} = entry;
      const s = to.s > from.s ? from.s + (to.s - from.s) * pop(t) : from.s + (to.s - from.s) * e;
      // A 360° orbit has identical endpoint quaternions. Interpolate the
      // specified degrees, keeping quaternion interpolation for path headings.
      const rot = from.rot && to.rot ? from.rot.map((d,i) => d + (to.rot[i] - d) * e) : null;
      let at = from.at.clone().lerp(to.at, e), quat = rot ? from.quat.clone().setFromEuler(euler(rot)) : from.quat.clone().slerp(to.quat, e);
      if (entry.along && t < 1) { const on = alongPath(entry, entry.along, e); if (on) { at = on.at; if (state.parts.get(entry.part.id)?.heading) quat = on.quat; } }
      entry.now = {at, quat, rot: t >= 1 ? to.rot : rot, s, draw: entry.part.k === 'path' ? from.draw + (to.draw - from.draw) * e : s};
      for (const pivot of entry.pivots) {
        pivot.position.copy(at); pivot.quaternion.copy(quat);
        const size = Math.max(1e-4, entry.part.k === 'path' ? (entry.now.draw > 0 ? 1 : 0) : s);
        pivot.scale.setScalar(entry.part.k === 'path' ? 1 : size);
        pivot.visible = entry.part.k === 'path' ? entry.now.draw > .001 : s > .001;
        const line = entry.part.k === 'path' ? pivot.children[0] : null;
        if (line) line.geometry.setDrawRange(0, Math.ceil(line.userData.count * entry.now.draw));
        if (entry.part.k === 'flame' && s > .001) { moving = true; pivot.scale.set(s * (1 + Math.sin(time / 37) * .03), s * (1 + Math.sin(time / 23) * .07 + Math.sin(time / 11) * .03), s * (1 + Math.cos(time / 41) * .03)); }
      }
      // What the step lights up glows, gently pulsing.
      const lit = state.lit.has(entry.part.id);
      entry.holder.traverse(object => {
        const look = object.material;
        if (!look?.emissive) return;
        if (lit) { look.emissive.copy(GLOW); look.emissiveIntensity = .35 + .25 * Math.sin(time / 180); moving = true; }
        else if (look.emissiveIntensity) { look.emissive.setRGB(0, 0, 0); look.emissiveIntensity = 0; }
      });
    }
    // The view: towards what the step looks at, from its turn and tilt, plus the spin and the caller's own turning.
    const wanted = state.view, focus = typeof wanted.look === 'string' ? bounds(wanted.look) ?? bounds('') : null;
    // (A point is looked at with the whole model in frame at zoom 1.)
    const whole = Array.isArray(wanted.look) ? bounds('') : null;
    const target = Array.isArray(wanted.look) ? new Vector3(...wanted.look) : focus ? focus.getCenter(new Vector3()) : new Vector3();
    // How far back the whole of it is in frame: by its height against the view's height and its breadth against
    // the view's width, with a margin. A step may zoom out as far as it likes, and in on a point, but what it looks
    // at stays whole (a close-up is a look at a smaller part); the caller's own pinch may still go closer.
    const extent = (whole ?? focus)?.getSize(new Vector3()) ?? new Vector3(8, 8, 8), breadth = Math.max(extent.x, extent.z, .3);
    const high = Math.tan(MathUtils.degToRad(camera.fov / 2)), wide = high * (camera.aspect || 1);
    // (A part is framed with more room around it than the whole model, so what it is fixed to still shows.)
    const room = focus && !whole && wanted.look ? 1.55 : 1.15;
    const need = Math.max(Math.max(extent.y, .3) / 2 / high, breadth / 2 / wide) * room + breadth / 2;
    if (held && !pointers.size) {
      // A fling goes on turning, slowing down; the view is let go once it has been left alone long enough.
      held.turn += fling.turn * dt; held.tilt = clampTilt(held.tilt + fling.tilt * dt);
      const slow = Math.exp(-dt * 4); fling.turn *= slow; fling.tilt *= slow;
      if (Math.abs(fling.turn) + Math.abs(fling.tilt) > 2) { held.at = time; moving = true; }
      else if (time - held.at > (held.stepped ? STEP_HOLD_MS : HOLD_MS)) release(time);
      else { moving = true; }
    }
    const spin = state.spin ? state.spin * (time - spinFrom) / 1000 : 0;
    const turn = held ? held.turn : wanted.turn + spin, tilt = held ? held.tilt : Math.max(-85, Math.min(85, wanted.tilt));
    const dist = held ? held.dist : need / Math.min(wanted.zoom, focus && !whole ? 1 : 6);
    if (held) target.copy(held.target);
    if (!cam.ready) { cam.target.copy(target); cam.turn = turn; cam.tilt = tilt; cam.dist = dist; cam.ready = true; }
    // (Under the caller's hand the camera keeps up at once; going back to the step's view it glides.)
    const follow = held ? 1 - Math.exp(-dt * 28) : 1 - Math.exp(-dt * 4.5 / Math.max(.4, returning > time ? .9 : duration || .4));
    let delta = ((turn - cam.turn) % 360 + 540) % 360 - 180;
    cam.turn += delta * follow; cam.tilt += (tilt - cam.tilt) * follow; cam.dist += (dist - cam.dist) * follow; cam.target.lerp(target, follow);
    if (Math.abs(delta) > .05 || Math.abs(tilt - cam.tilt) > .05 || Math.abs(dist - cam.dist) > cam.dist * .002 || cam.target.distanceTo(target) > cam.dist * .001 || state.spin) moving = true;
    const yaw = MathUtils.degToRad(cam.turn), pitch = MathUtils.degToRad(cam.tilt);
    camera.position.set(cam.target.x + cam.dist * Math.cos(pitch) * Math.sin(yaw), cam.target.y + cam.dist * Math.sin(pitch), cam.target.z + cam.dist * Math.cos(pitch) * Math.cos(yaw));
    camera.near = Math.max(.02, cam.dist / 200); camera.far = Math.max(2000, cam.dist * 40);
    camera.lookAt(cam.target); camera.updateProjectionMatrix();
    if (seeThrough(dt)) moving = true;
    renderer.render(scene, camera);
    place();
    if (moving) wake();
  }

  // What stands between the camera and what the step is about (the part it looks at, and those it brings in,
  // moves or lights: a satellite in its fairing, a piston in its cylinder, a row in front of the one being told
  // about) fades to see through while the step is on.
  const ray = new Raycaster(), toward = new Vector3();
  function seeThrough(dt) {
    const look = typeof state.view.look === 'string' && state.view.look && parts.has(state.view.look) ? state.view.look : null;
    const about = [...new Set([look, ...state.fresh, ...state.lit])].filter(id => id && parts.has(id) && parts.get(id).part.k !== 'group' && seen(id)).slice(0, 6);
    if (look && parts.get(look).part.k === 'group' && !about.includes(look)) about.unshift(look);
    const shut = new Set();
    if (about.length) scene.updateMatrixWorld();
    for (const id of about) {
      const area = bounds(id)?.clone();
      if (!area) continue;
      const center = area.getCenter(new Vector3());
      ray.set(camera.position, toward.copy(center).sub(camera.position).normalize());
      ray.far = camera.position.distanceTo(center);
      for (const hit of ray.intersectObject(world, true)) {
        const other = hit.object.userData.part;
        if (other && other !== id && seen(other) && !lineage(model, other).includes(id) && !area.containsPoint(hit.point)) shut.add(other);
      }
    }
    let fading = false;
    for (const [id, entry] of parts) entry.holder.traverse(object => {
      const look = object.material;
      if (!object.isMesh || object.userData.part !== id || !look) return;
      const base = look.userData.base ??= {opacity: look.opacity, transparent: look.transparent, depthWrite: look.depthWrite};
      const goal = shut.has(id) ? Math.min(base.opacity, .16) : base.opacity;
      if (Math.abs(look.opacity - goal) > .01) { look.opacity += (goal - look.opacity) * Math.min(1, Math.max(dt, .016) * 6); fading = true; } else look.opacity = goal;
      const clear = look.opacity < base.opacity - .01;
      // (A material that turns see-through, or back, is compiled again: an opaque one ignores its opacity.)
      if (look.transparent !== (clear || base.transparent)) { look.transparent = clear || base.transparent; look.needsUpdate = true; }
      look.depthWrite = !clear && base.depthWrite;
    });
    return fading;
  }

  // Names beside what the step brings in, moves or lights (and any label part that is up), at most four.
  const corner = new Vector3();
  function place() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    let count = 0;
    // (Names that would sit on one another are moved down one by one.)
    const taken = [], said = new Set();
    for (const [id, entry] of parts) {
      if (!entry.label) continue;
      // (Parts that share a name, four cylinders, are named once.)
      const named = (state.fresh.has(id) || state.lit.has(id) || entry.part.k === 'label') && seen(id) && count < 4 && !said.has(entry.part.h);
      let shown = false;
      if (named) {
        const area = entry.part.k === 'label' || entry.part.k === 'group' && !bounds(id) ? null : bounds(id);
        if (area) corner.set((area.min.x + area.max.x) / 2, area.max.y, (area.min.z + area.max.z) / 2); else entry.pivots[0].getWorldPosition(corner);
        corner.project(camera);
        if (corner.z < 1 && Math.abs(corner.x) < 1.1 && Math.abs(corner.y) < 1.1) {
          const x = Math.max(36, Math.min(width - 36, (corner.x + 1) / 2 * width));
          let y = Math.max(26, Math.min(height - 4, (1 - corner.y) / 2 * height - 8));
          const half = (entry.label.offsetWidth || 60) / 2 + 4;
          for (let tries = 0; tries < 5 && taken.some(other => Math.abs(other.x - x) < other.half + half && Math.abs(other.y - y) < 24); tries++) y = Math.min(height - 4, y + 26);
          taken.push({x, y, half});
          entry.label.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
          entry.label.dataset.lit = String(state.lit.has(id));
          shown = true; count++; said.add(entry.part.h);
        }
      }
      entry.label.dataset.on = String(shown);
    }
  }

  function resize() {
    const width = Math.max(1, host.clientWidth), height = Math.max(1, host.clientHeight);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    wake();
  }
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  sizes?.observe(host);
  resize();
  // Nothing is drawn while the model is off screen or the page is hidden.
  const sight = typeof IntersectionObserver === 'function' ? new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) wake(); }) : null;
  sight?.observe(host);
  const hidden = () => { if (!document.hidden) wake(); };
  document.addEventListener('visibilitychange', hidden);

  // The caller may turn the model: sideways and (once the stroke is the model's, not the page's) up and down with a
  // finger, any way with a mouse, closer or further with two fingers, a trackpad pinch or ctrl and the wheel. A quick
  // stroke flings it on. The button in the corner, or a double tap, takes it back to the step's own view.
  const pointers = new Map();
  let pinch = 0, lastTap = 0, returning = 0, last = null;
  const HOLD_MS = 8000, STEP_HOLD_MS = 2500;
  const clampTilt = tilt => Math.max(-85, Math.min(85, tilt));
  const back = document.createElement('button');
  back.type = 'button'; back.className = 'board-model-back'; back.textContent = '↺'; back.title = '回到讲解视角';
  back.setAttribute('aria-label', '回到讲解视角');
  host.append(back);
  function hold(time) {
    if (!held) held = {turn: cam.turn, tilt: cam.tilt, dist: cam.dist, base: cam.dist, target: cam.target.clone(), at: time, stepped: false};
    held.at = time; fling = {turn: 0, tilt: 0};
    host.dataset.held = 'true';
  }
  function release(time = performance.now()) {
    if (!held) return;
    held = null; fling = {turn: 0, tilt: 0}; returning = time + 900; spinFrom = time;
    delete host.dataset.held; wake();
  }
  const zoomBy = factor => { if (!held) return; held.dist = Math.max(held.base / 5, Math.min(held.base * 3, held.dist / factor)); };
  back.addEventListener('click', () => release());
  canvas.addEventListener('pointerdown', event => {
    // (A stroke is the model's only once it has gone sideways, or with a mouse once it moves at all: a touch, or a
    // finger going up the page to scroll it, leaves the step's view as it is.)
    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY, from: [event.clientX, event.clientY], type: event.pointerType, ours: false});
    if (event.pointerType === 'mouse') canvas.setPointerCapture?.(event.pointerId);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y);
      for (const pointer of pointers.values()) pointer.ours = true;
      if (cam.ready) hold(performance.now());
    }
    if (event.timeStamp - lastTap < 300 && pointers.size === 1) { lastTap = 0; release(); return; }
    lastTap = event.timeStamp; last = {time: event.timeStamp, turn: 0, tilt: 0};
  });
  canvas.addEventListener('pointermove', event => {
    const was = pointers.get(event.pointerId);
    if (!was || !cam.ready) return;
    if (!was.ours) {
      const ax = Math.abs(event.clientX - was.from[0]), ay = Math.abs(event.clientY - was.from[1]);
      if (was.type === 'mouse' ? ax + ay < 3 : ax < 8 || ax < ay * 1.2) { if (was.type !== 'mouse' && ay > 10 && ay > ax) pointers.delete(event.pointerId); return; }
      was.ours = true; hold(performance.now()); host.dataset.dragging = 'true';
    }
    const dx = event.clientX - was.x, dy = event.clientY - was.y;
    pointers.set(event.pointerId, {...was, x: event.clientX, y: event.clientY});
    held.at = performance.now();
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()], apart = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0) zoomBy(apart / pinch);
      pinch = apart; last = null;
    } else {
      // (The same feel on every screen: a stroke across the stage turns the model about half way round.)
      const per = 200 / Math.max(240, Math.min(host.clientWidth, 900));
      const turn = -dx * per, tilt = dy * per * .8;
      held.turn += turn; held.tilt = clampTilt(held.tilt + tilt);
      // How fast it is turning, for the fling (smoothed over the last strokes).
      const gap = Math.max(1, event.timeStamp - (last?.time ?? event.timeStamp - 16)) / 1000;
      last = {time: event.timeStamp, turn: (last?.turn ?? 0) * .4 + turn / gap * .6, tilt: (last?.tilt ?? 0) * .4 + tilt / gap * .6};
      onTurn();
    }
    wake();
  });
  const up = event => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = 0;
    if (pointers.size) return;
    delete host.dataset.dragging;
    // (A stroke the page took over, to scroll, is no fling; nor is one that had stopped before it was let go.)
    if (held && event.type === 'pointerup' && last && event.timeStamp - last.time < 80) {
      const cap = value => Math.max(-720, Math.min(720, value));
      fling = {turn: cap(last.turn), tilt: cap(last.tilt) * .6};
    }
    if (held) held.at = performance.now();
    last = null; wake();
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    if (cam.ready) hold(performance.now());
    zoomBy(Math.exp(-event.deltaY * .01)); wake();
  }, {passive: false});
  canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); destroy(); onFail(); });

  function destroy() {
    if (dead) return;
    dead = true;
    if (frame) cancelAnimationFrame(frame);
    sizes?.disconnect(); sight?.disconnect();
    document.removeEventListener('visibilitychange', hidden);
    clear();
    sky.geometry.dispose(); sky.material.dispose();
    renderer.dispose();
    canvas.remove(); labels.remove(); back.remove();
  }
  return {show, destroy};
}

globalThis.VBoardThree = {supported, mount};
