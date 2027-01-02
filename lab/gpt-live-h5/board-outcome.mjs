// Receipts describe measured changes in the committed representation.
// A valid syntax tree, a new version number or an author's "done" is never
// evidence that any missing facts were filled in.
import {documentOutline,unknownCell} from './board-document.mjs';

const text=value=>String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s*]/gu,'');
const axis=value=>text(value).replace(/\([^()]*\)$/gu,'');
const key=(a,b)=>JSON.stringify([axis(a),axis(b)].sort());
const failure=(cause,detail)=>{throw Object.assign(Error('invalid board request',{cause}),{detail});};
function records(page) {
  const fields=[];
  for (const b of page.blocks) {
    const grids=b.t==='html' ? documentOutline(b).tables :
      b.t==='table' ? [[b.cols,...b.rows]] :
      b.t==='versus' ? [[['',...b.sides.map(s=>s.h)],...b.items.map(item=>[item.h,...item.cells])]] : [];
    for (const [labels,...rows] of grids) {
      if (!labels || !rows.every(r=>r.length===labels.length)) continue;
      for (const row of rows) for (let i=1;i<row.length;i++) {
        if (!row[0] || !labels[i]) continue;
        fields.push({block:b.id,row:row[0],column:labels[i],value:row[i],key:key(row[0],labels[i])});
      }
    }
  }
  return fields;
}
const names=values=>Array.isArray(values) ? values.filter(x=>typeof x==='string' && x.trim()).slice(0,40) : [];
const describe=fields=>fields.slice(0,12).map(f=>[String(f.row).slice(0,64),String(f.column).slice(0,48)]);
const digits=s=>String(s).normalize('NFKC').replace(/(?<=\d),(?=\d{3}(\D|$))/gu,'').match(/\d+(?:\.\d+)?/gu) ?? [];

// Rows and columns are interchangeable. Do not guess a missing value by
// copying its neighbour or by interpreting zero as "unknown".
export function boardOutcome(scene,{ask,request,evidence}) {
  const empty=records(scene).filter(f=>unknownCell(f.value));
  const source=text(ask || request);
  const axes=field=>[axis(field.row),axis(field.column)];
  const mentioned=empty.filter(f=>axes(f).some(label=>label.length>=2 && source.includes(label)));
  const all=/(?:空(?:着|白|格|缺)|缺(?:少|失|的)|剩下的|其[余他]的|blank|missing)/iu.test(source);
  // This only verifies an authored change. It cannot dispatch an edit,
  // choose what to write, do a search or change how much the voice says.
  const filling=empty.length && (/(?:补齐|补全|填(?:充|上|一下|好|一填|全|满|进)|写进|填空|\b(?:fill|populate|complete)\b)/iu.test(ask || request) ||
    evidence && (mentioned.length || all));
  const desired=filling ? (all || !mentioned.length ? empty : mentioned) : [];
  const offered=new Set(digits([ask,request,evidence].join('\n')));
  const gaps=empty.length ? describe(desired.length?desired:empty) : undefined;
  function verify(plan,before,draft,words) {
    if (!plan?.write || !plan.page || ['swap','undo'].includes(plan.mode)) return plan;
    // The author can state extra verifiable postconditions with the same
    // draft. Never let it relax the scope derived from the original request.
    const expect=draft?.expect;
    if (expect?.present || expect?.absent) {
      const final=words().map(text);
      const has=name=>final.some(v=>v.includes(text(name)));
      const missing=names(expect.present).filter(v=>!has(v));
      const retained=names(expect.absent).filter(has);
      if (missing.length || retained.length) failure('unmet',{missing,retained});
    }
    if (before.serial!==scene.serial || !empty.length) return plan;
    const fill=names(expect?.fill).map(axis);
    // The author can map a synonym in speech to an axis label, but cannot
    // reduce an explicit "all blanks" request to one successful column.
    const named=empty.filter(field=>axes(field).some(label=>fill.includes(label)));
    const wanted=all && filling || expect?.fill==='all' ? empty :
      named.length ? [...new Set([...named,...mentioned])] : desired;
    if (!wanted.length) return plan;
    const after=records(plan.page), left=[], unsupported=[], lost=[];
    const changed=[];
    for (const field of wanted) {
      const candidates=after.filter(f=>f.key===field.key);
      const result=candidates.length===1 ? candidates[0] : candidates.find(f=>f.block===field.block);
      if (!result) {lost.push(field);continue;}
      if (unknownCell(result.value)) {left.push(field);continue;}
      // A source-backed fill should never turn an empty cell into an
      // invented measurement. Retain quoted facts from the caller as well.
      if (evidence && digits(result.value).some(n=>!offered.has(n))) unsupported.push(field);
      else changed.push(result);
    }
    if (lost.length || unsupported.length || !changed.length)
      failure('unmet',{stillEmpty:describe(left),missing:describe(lost),unverified:describe(unsupported)});
    const outcome={filled:changed.length,remaining:left.length};
    const partial=left.length ? '补了'+changed.length+'处，还有'+left.length+'处没查实。' : undefined;
    const summary=partial || '已补齐'+changed.length+'处。';
    return {...plan,outcome,...partial && {partial,missed:left.length},
      result:summary+(left.length?'未确认'+JSON.stringify(describe(left))+'。':'')+plan.result};
  }
  return {gaps,verify,requiresFill:Boolean(desired.length)};
}
