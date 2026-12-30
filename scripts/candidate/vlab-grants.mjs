// Server-owned grants for installations whose Gateway does not publish
// complete risk metadata. No selectors, permissions or return projections
// come from the caller, tool description or skill text.
const name=/^[a-zA-Z][\w.-]{0,78}$/u;
const field=/^[a-zA-Z][\w]{0,48}$/u;
const safe=k=>field.test(k) && !/^(?:constructor|prototype)$/iu.test(k);
const args={
  text:s=>typeof s==='string' && !!s.trim() && s.length<=1000 && !s.includes('\0'),
  id:s=>typeof s==='string' && name.test(s),
  integer:v=>Number.isSafeInteger(v) && v>=0 && v<100001,
  boolean:v=>typeof v==='boolean'
};
const returns={
  ...Object.fromEntries(Object.entries(args).map(([kind,test])=>[kind,v=>test(v)?v:undefined])),
  count:v=>Array.isArray(v)?v.length:undefined
};
const valueAt=(obj,path)=>path.reduce((v,k)=>v!=null && Object.hasOwn(v,k)?v[k]:undefined,obj);

export function gatewayGrants(bindings=[]) {
  const grants=new Map();
  for (const b of bindings) {
    const {source,pluginId,id,inputs={},required=[],result,usage,write=false}=b;
    const input=Object.entries(inputs);
    if (!name.test(id) || grants.has(id) || !['plugin','core','mcp'].includes(source) ||
        (source==='core' ? pluginId!=null : !pluginId || !name.test(pluginId)) ||
        typeof usage!=='string' || !usage.trim() || usage.length>200 || typeof write!=='boolean' ||
        !required.every(k=>Object.hasOwn(inputs,k)) || !Object.keys(result).length ||
        !input.every(([k,t])=>safe(k) && (Array.isArray(t)?t.length && t.every(args.id):Object.hasOwn(args,t))))
      throw Error('Invalid Gateway grant');
    const fields=Object.entries(result).map(([key,{path,as}])=>{
      const parts=path==='' ? [] : path.split('.');
      if (!safe(key) || !parts.every(safe) || !Object.hasOwn(returns,as)) throw Error('Invalid Gateway output');
      return [key,parts,returns[as]];
    });
    grants.set(id,{
      source,pluginId,write,
      usage:usage+' '+(input.length?input.map(([k,t])=>k+(required.includes(k)?'':'?')+'='+(Array.isArray(t)?t.join('|'):t)).join(', '):'无参数'),
      parse(values) {
        if (required.some(k=>!Object.hasOwn(values,k)) || Object.keys(values).some(k=>!Object.hasOwn(inputs,k))) return;
        const parsed={};
        for (const [k,t] of input) {
          if (!Object.hasOwn(values,k)) continue;
          if (!(Array.isArray(t)?t.includes(values[k]):args[t](values[k]))) return;
          parsed[k]=values[k];
        }
        return parsed;
      },
      project(details) {
        const receipt={};
        for (const [k,path,convert] of fields) {
          const value=convert(valueAt(details,path));
          if (value===undefined) return;
          receipt[k]=value;
        }
        return receipt;
      }
    });
  }
  return grants;
}
