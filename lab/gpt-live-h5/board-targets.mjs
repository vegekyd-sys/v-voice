// Build one index per immutable page snapshot. Numbers are private handles for
// this request, never persistent object identities. A picture may be printed
// in a gallery, in a comparison and in an authored document at the same time.
// The media key identifies the subject. The block/item/cell identifies a
// placement, and a landmark belongs to the media, not to its array offset.
const name = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
const index = value => typeof value==='string' && /^@?[1-9]\d{0,5}$/u.test(value) ? Number(value.replace('@','')) : value;
const pen = step => step?.op==='point' || step?.op==='ring';
const put = (map,key,row) => {
  if (!key) return;
  if (!map.has(key)) map.set(key,[]);
  map.get(key).push(row);
};
const refusal = (reason, detail) => {
  throw Object.assign(Error('invalid board request',{cause:reason}),{detail,stage:'address'});
};
const slot = r => r.cell ? r.id+'@'+r.cell.join(',') : r.id;
const primary = r => r.pin!=null || r.root || r.key==='label' || r.key==='h' ||
  r.cell?.[0]===-1 || r.label==='图中区域' || r.block?.t==='table' && r.cell?.[1]===0;

export function boardTargets(scene,refs,notebook) {
  const byPath=new Map(), byName=new Map(), byImage=new Map(), byAsset=new Map();
  const screen=notebook.info.screen;
  const visible=screen?.version===scene.rev && screen.visible;
  const attention=notebook.attention;
  const rows=[];
  for (const [n,r] of refs.entries()) {
    if (r?.page!==scene || !r.id) continue;
    const pin=scene.pins?.[r.pin];
    if (pin && notebook.photoVisible?.(pin.img)===false) continue;
    const row={n,r,img:pin?.img || r.img,name:name(r.text)};
    rows.push(row);
    if (r.pin==null && primary(r)) {
      if (!r.cell || r.id.includes('/')) put(byPath,r.id,row);
      if (r.id.includes('/')) put(byPath,r.id.split('/')[1],row);
    }
    put(byName,row.name,row);
    if (row.img && primary(r)) {
      put(byImage,row.img,row);
      put(byAsset,notebook.alias(row.img),row);
    }
  }
  const recent=rows.find(({r,img})=>{
    if (!attention || r.pin==null || attention.img!==img) return false;
    const p=scene.pins[r.pin];
    return p.q===attention.q && p.h===attention.h;
  });
  // Prefer a real occurrence in the current viewport. A repeated name
  // alone cannot merge different images or equal values in different rows.
  function choose(hits, {part,exact=false,image=false}={}) {
    if (!hits?.length) return;
    if (hits.length===1) return hits[0];
    const photos=new Set(hits.map(h=>h.img).filter(Boolean));
    if (photos.size>1) return;
    const first=hits[0].r;
    const sameLocation=hits.every(h=>slot(h.r)===slot(first));
    if (!photos.size && !sameLocation) return;
    if (!exact && !image && !sameLocation && hits.some(h=>!primary(h.r))) return;
    // A bare path to a table names the block, not one of its columns.
    if (exact) {
      const root=hits.find(h=>h.r.root);
      if (root && hits.every(h=>h.r.block===root.r.block)) return root;
    }
    const score=h=> {
      const {r}=h;
      let s=Number(primary(r))*3 + Number(Boolean(h.img))*8;
      if (visible && visible.includes(r.id.split('/')[0])) s+=32;
      if (r.pin!=null) {
        if (part && h.name===name(part)) s+=80;
        else if (image || part || exact) s-=40;
        else s+=h===recent ? 18 : 1;
      }
      return s;
    };
    return hits.reduce((best,h)=>score(h)>score(best)?h:best);
  }
  // The author can refer to an object within a titled section or to a
  // measurement by its two axes. Resolve both qualifiers against the
  // original projection, never a fuzzy match on an unrelated paragraph.
  const fold=s=>name(s).replace(/[\s\p{P}]/gu,'');
  function qualified(value,opts) {
    const phrase=fold(value);
    if (!phrase) return;
    const contains=v=>fold(v).length>=2 && phrase.includes(fold(v));
    const cells=rows.filter(({r})=>{
      if (!r.cell && r.block?.t!=='html') return false;
      const pair=r.label.split(' · ');
      return pair.length===2 && pair.every(contains);
    });
    if (cells.length===1) return cells[0];
    const groups=rows.filter(({r})=>r.root && contains(r.block?.h)).map(h=>h.r.block);
    const candidates=rows.filter(({r})=>primary(r) && !r.root && contains(r.text) &&
      (!groups.length || groups.includes(r.block)));
    // Nested names ("A" vs "A Pro") refer to the longer spelling only
    // when no independent occurrence of the shorter label is present.
    const hits=candidates.filter(a=>!candidates.some(b=>b!==a && fold(b.name).includes(fold(a.name)) &&
      fold(b.name)!==fold(a.name) && !phrase.replace(fold(b.name),'').includes(fold(a.name))));
    // An unspecified detail of one picture is not the whole picture.
    if (groups.length===1 && new Set(hits.map(h=>h.name)).size===1)
      return choose(hits,opts);
  }
  function get(value,opts={}) {
    const n=index(value);
    if (Number.isInteger(n)) return refs[n]?.page===scene ? rows.find(row=>row.n===n) : undefined;
    if (typeof value!=='string' || !value.trim() || value.length>260) return;
    const key=value.trim();
    // pN names a library photo. An element named pN can always be
    // addressed explicitly as its section/pN, even if the photo exists.
    if (byAsset.has(key)) return choose(byAsset.get(key),{...opts,image:true});
    const location=byPath.get(key);
    if (location?.length) return choose(location,{...opts,exact:true});
    const exact=byName.get(name(key));
    return exact?.length ? choose(exact,opts) : qualified(key,opts);
  }
  function resolve(step) {
    const isPen=pen(step);
    const n=index(step.n);
    if (!isPen && !['read','set','remove','append','swap'].includes(step.op)) return step;
    // Old pages are explicitly addressed by a handle from their own sheet.
    if (Number.isInteger(n) && refs[n] && refs[n].page!==scene) return {...step,n};
    if (!isPen) {
      if (Number.isInteger(n) && refs[n]) return {...step,n};
      // Never infer a write from a similar caption. Accept a unique
      // structural address only. Numeric fields must still name their cell.
      const path=step.n ?? step.id ?? step.target;
      const match=byPath.get(path);
      if (match?.length===1) return {...step,n:match[0].n};
      return step;
    }
    let row=get(n,step);
    for (const value of [step.target,step.id,step.name,step.value]) {
      if (row) break;
      row=get(value,step);
    }
    if (!row) refusal('target','指圈需要本页已有对象的名称、完整编号或位置。');
    let part=step.part;
    if (row.img && part) {
      const known=(byImage.get(row.img) ?? []).filter(h=>h.r.pin!=null && h.name===name(part));
      if (known.length===1) {row=known[0];part=undefined;}
      else if (row.r.pin!=null) {
        // A new subregion on the same image needs a fresh visual lookup.
        row=choose(byImage.get(row.img).filter(h=>h.r.pin==null),{image:true});
        if (!row) refusal('target','图片上的新位置需要有配图的对象。');
      }
    }
    return {...step,n:row.n,part};
  }
  function bind(draft) {
    if (!draft || typeof draft!=='object') return draft;
    const {focus,target,show,ops,edit,html,paper}=draft;
    if (html!=null || edit!=null || paper || draft.blocks || draft.block || draft.t) return draft;
    const op=typeof focus==='object' ? focus?.op : focus;
    const value=typeof focus==='object' ? focus?.target ?? focus?.n ?? target : target;
    const pointer=op==='point'||op==='ring';
    const changes=Array.isArray(ops) ? ops : draft.op ? [draft] : [];
    if ((!changes.length && pointer) || show!=null && changes.length && changes.every(pen)) {
      // A directed cue already scrolls to the target. Do not discard a
      // requested ring just because the author also asked to reveal it.
      const steps=changes.length ? changes : [{op,target:value ?? show,part:focus?.part ?? draft.part}];
      return {ops:steps.map(resolve),speak:draft.speak};
    }
    if (show!=null) {
      const at=get(show);
      return at ? {...draft,show:at.n} : draft;
    }
    if (!changes.length) return draft;
    const bound=changes.map(step=>step && typeof step==='object' ? resolve(step) : step);
    if (pointer && !bound.some(pen) && bound.every(s=>s?.op==='set'))
      bound.push(resolve({op,target:value ?? bound.at(-1).n}));
    // A pen can choose several representations of the same picture. Keep
    // the most useful one, including a previously observed landmark.
    if (bound.length>1 && bound.every(s=>pen(s) && !s.part)) {
      const targets=bound.map(s=>rows.find(r=>r.n===s.n));
      const [first]=targets;
      if (first?.img && targets.every(h=>h?.img===first.img && h.name===first.name)) {
        // Several placements of the same subject denote the subject,
        // not its label. Use a matching observed outline when available.
        // A single explicit location above is left untouched.
        const marks=byImage.get(first.img)?.filter(h=>h.r.pin!=null && h.name===first.name) ?? [];
        const mark=marks.length===1?marks[0]:marks.find(h=>h===recent);
        const best=choose(mark ? [...targets,mark] : targets);
        if (best) return {...draft,ops:[{op:bound.some(s=>s.op==='ring')?'ring':'point',n:best.n}]};
      }
    }
    return Array.isArray(ops) || bound.length>1 ? {...draft,ops:bound} : bound[0];
  }
  return {bind,get,recent:recent?.n};
}
