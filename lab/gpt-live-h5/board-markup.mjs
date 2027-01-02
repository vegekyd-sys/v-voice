// The editable part of a sheet is data, including in replays. Never mount a
// writer's HTML in the host DOM. Revalidate the tree at both ends of the wire.
// A node is [tag, attributes, ...children]. Each text or image leaf is an
// index into items, so speech, swaps and the pen address the same live value.
const tags = new Set('article section aside header footer div span main h1 h2 h3 h4 h5 h6 p b strong em i u s sub sup small mark code pre blockquote br hr ul ol li dl dt dd table caption thead tbody tfoot tr th td figure figcaption img'.split(' '));
const svgTags = new Set('svg g path line polyline polygon circle ellipse rect text tspan'.split(' '));
const svgNumbers = new Set('x y x1 y1 x2 y2 cx cy r rx ry dx dy width height stroke-width font-size opacity fill-opacity stroke-opacity'.split(' '));
const properties = new Set(('position left top right bottom inset overflow display grid-template-columns grid-column grid-row grid-auto-flow gap row-gap column-gap flex flex-direction flex-wrap flex-basis flex-grow flex-shrink align-items align-content align-self justify-content justify-items justify-self place-items '+
  'width max-width min-width height max-height min-height aspect-ratio object-fit padding margin padding-top padding-bottom padding-left padding-right margin-top margin-bottom margin-left margin-right '+
  'color background background-color border border-width border-color border-style border-radius border-top border-right border-bottom border-left box-shadow '+
  'text-align text-decoration font-size font-weight font-style line-height letter-spacing vertical-align white-space word-break overflow-wrap list-style list-style-type table-layout border-collapse border-spacing').split(' '));
const cssFunctions = new Set(['repeat','minmax','fit-content','clamp','min','max','rgb','rgba','hsl','hsla','linear-gradient','radial-gradient']);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/u.test(value);
const numeric = /^-?(?:\d{1,5}\.?\d{0,5}|\.\d{1,5})(?:%|px|em)?$/u;
const palette = /^(?:#[a-f0-9]{3,8}|[a-z]{1,24}|(?:rgb|hsl)a?\([\d., %/-]{3,48}\))$/iu;
const safeText = (text, limit) => typeof text === 'string' && text.trim() && text.length <= limit &&
  !/[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text);

export function paperStyle(value) {
  if (typeof value !== 'string' || value.length > 800) return null;
  const style = {};
  for (const part of value.split(';')) {
    if (!part.trim()) continue;
    const pair = part.split(':');
    if (pair.length !== 2) return null;
    const [key,v] = pair.map(s=>s.trim().toLowerCase());
    // Hexadecimal colours can be all digits or contain a digit-e-digit
    // sequence. Reject excessive *lengths* without rejecting those colours.
    const sizes=v.replace(/#[0-9a-f]{3,8}\b/gu,'#');
    if (!properties.has(key) || !/^[a-z0-9. %#(),/-]{1,180}$/u.test(v) ||
        /(?:\/\*|--|[0-9]e[+-]?\d|[0-9]{5}|(?:^|\s)-[.\d])/u.test(sizes)) return null;
    for (const m of v.matchAll(/([a-z-]+)\s*\(/gu)) if (!cssFunctions.has(m[1])) return null;
    // Positioning is confined to the illustration's own paint container.
    // No viewport escape, arbitrary stacking levels or event handlers.
    if (key==='position' && v!=='relative' && v!=='absolute') return null;
    if (key==='overflow' && !['clip','hidden'].includes(v)) return null;
    if (['left','top','right','bottom','inset'].includes(key) &&
        !/^(?:0|auto|(?:\d{1,2}(?:\.\d+)?|100)%|\d{1,3}(?:\.\d+)?px)$/u.test(v)) return null;
    if (key === 'display' && !/^(?:inline-)?(?:grid|flex|block)$|^inline$/u.test(v)) return null;
    if (key === 'white-space' && !['normal','pre-wrap','pre-line'].includes(v)) return null;
    if (key.startsWith('grid-') && (/\b\d{3,}\b(?!px)/u.test(v) || /repeat\(\s*(?:[2-9]\d|\d{3,})\s*,/u.test(v))) return null;
    if (key === 'font-size' && !/^(?:\d{1,2}(?:\.\d+)?px|[0-3]?(?:\.\d+)?(?:r?em)|\d{2,3}%|small|large|larger|smaller)$/u.test(v)) continue;
    const name = key.replace(/-([a-z])/gu, (_,c)=>c.toUpperCase());
    if (key === 'font-size' && /^[\d.]/u.test(v)) style[name] = 'clamp(12px,' + v + ',44px)';
    else if (key==='min-width') style.minWidth = 'min(100%,'+v+')';
    else if (key==='grid-template-columns') style[name] = v.replace(/repeat\(\s*(\d+)\s*,\s*1fr\s*\)/gu,'repeat($1,minmax(0,1fr))');
    else style[name] = v;
  }
  return style;
}

// Only these attributes will ever be forwarded by the React renderer.
// Neither ids nor classes from a document enter the page's own namespace.
function goodAttribute(tag, key, value, svg) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  if (key === 'id') return id(value);
  if (key === 'aria-label') return Boolean(safeText(value,80));
  if (key === 'class') return /^[a-z0-9_ -]{1,100}$/iu.test(value);
  if (key === 'style') return paperStyle(value) !== null;
  if (tag==='svg' && key==='data-anchor') return Boolean(safeText(value,48));
  if (tag==='svg' && key==='data-box') {
    const a=value.split(' ').map(Number);
    return a.length===4 && a.every(n=>Number.isInteger(n) && n>=0 && n<=1000) && a[0]<a[2] && a[1]<a[3];
  }
  if (!svg) return ((tag==='th' || tag==='td') && ['colspan','rowspan'].includes(key) ||
    (tag==='ol' && key==='start')) && /^[1-9]\d?$/u.test(value);
  if (svgNumbers.has(key)) return numeric.test(value);
  if (['fill','stroke','color'].includes(key)) return palette.test(value);
  if (key === 'viewbox') return tag==='svg' && /^-?[\d.]+[ ,]+-?[\d.]+[ ,]+[\d.]+[ ,]+[\d.]+$/u.test(value);
  if (key === 'd') return tag==='path' && /^[MmLlTtCcSsQqHhVvAaZzEe0-9., +\-]+$/u.test(value);
  if (['points','stroke-dasharray'].includes(key)) return /^[-+0-9., ]+$/u.test(value);
  if (key === 'transform') return /^(?:(?:translate|rotate|scale|matrix)\([-+0-9., ]{1,80}\) *){1,6}$/u.test(value);
  return ['font-weight','text-anchor','dominant-baseline','stroke-linejoin','stroke-linecap','fill-rule'].includes(key) && /^[a-z0-9-]{1,24}$/iu.test(value);
}

export function paperProps(attrs) {
  const props = {};
  for (const [key,value] of Object.entries(attrs)) {
    if (key==='id' || key==='data-anchor') continue;
    if (key==='data-box') {
      const [l,t,r,b]=value.split(' ').map(Number);
      props['data-layer-box']=value;
      props.style={...props.style,left:l/10+'%',top:t/10+'%',width:(r-l)/10+'%',height:(b-t)/10+'%'};
      continue;
    }
    if (key==='aria-label') props[key]=value;
    else if (key==='class') props.className=value.trim().split(/\s+/u).map(c=>'paper-'+c).join(' ');
    else if (key==='style') {
      props.style={...paperStyle(value),...props.style};
      if (props.style.position==='absolute') props['data-placed']='true';
    }
    else {
      const attr=key==='viewbox'?'viewBox':key==='colspan'?'colSpan':key==='rowspan'?'rowSpan':key.replace(/-([a-z])/gu,(_,c)=>c.toUpperCase());
      props[attr]=value;
    }
  }
  return props;
}

export function normalizeMarkup(raw) {
  if (!Array.isArray(raw.tree) || !raw.tree.length || !Array.isArray(raw.items) || raw.items.length > 260) return null;
  const items=[], ids=new Set(), nodes=new Set();
  let size=0, count=0, images=0, shapes=0;
  for (const item of raw.items) {
    if (!id(item?.id) || ids.has(item.id) || !safeText(item.h,1200)) return null;
    ids.add(item.id); size+=item.h.length;
    if (item.img != null && (!safeText(item.img,60) || /[\\/:@#?=&<>\u0000-\u001f]|\.\./u.test(item.img) || ++images>24)) return null;
    items.push({id:item.id,h:item.h,...item.img && {img:item.img}});
  }
  const used=new Set();
  function valid(node, parent, depth, inside) {
    if (depth>22 || ++count>640) return false;
    if (Number.isInteger(node)) {
      if (!items[node] || used.has(node) || Boolean(items[node].img)!==(parent==='img') ||
          inside && !['text','tspan'].includes(parent)) return false;
      used.add(node);
      return true;
    }
    if (!Array.isArray(node) || node.length<2) return false;
    const [tag,attrs,...children]=node;
    const svg=inside || tag==='svg';
    if (!(svg?svgTags:tags).has(tag) || !attrs || typeof attrs!=='object' || Array.isArray(attrs)) return false;
    if (svg && !['svg','g','text','tspan'].includes(tag)) shapes++;
    if (tag==='img' && (children.length!==1 || !Number.isInteger(children[0])) ||
        ['hr','br'].includes(tag) && children.length) return false;
    for (const [k,v] of Object.entries(attrs)) {
      if (!goodAttribute(tag,k,v,svg)) return false;
      size+=k.length+v.length;
    }
    if (attrs.id && nodes.has(attrs.id)) return false;
    if (attrs.id) nodes.add(attrs.id);
    return children.every(n=>valid(n,tag,depth+1,svg));
  }
  if (!raw.tree.every(n=>valid(n,'',0,false)) || used.size!==items.length || !items.length && !shapes || size>20000) return null;
  return {tree:raw.tree,items};
}

// Some useful targets have no individual text leaf: an arrow, a complete
// figure, a row or a group of shapes. Keep their names out of spoken prose.
export function markupTargets(block) {
  if (block?.t!=='html') return [];
  const taken=new Set(block.items.map(i=>i.id)), targets=[];
  const visit=node=>{
    if (Number.isInteger(node)) return;
    const [tag,attrs,...children]=node;
    if (attrs.id && !taken.has(attrs.id) && !['br','hr'].includes(tag))
      targets.push({id:attrs.id,label:attrs['aria-label'] || attrs.id});
    children.forEach(visit);
  };
  block.tree.forEach(visit);
  return targets;
}
