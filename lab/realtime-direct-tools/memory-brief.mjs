// What V's memory says about the caller's own world — the people close to them, what they are working on — read
// with the call's own memory_search and given to the voice model when a call starts, so it knows who a nickname
// is before it is asked (production 12-09: a child's name and age said in passing were taken for "twelve years
// old"). Nothing about anyone is written here: which searches to run is the deployment's private configuration
// (VOICE_MEMORY_BRIEF_QUERIES), and what comes back is whatever V's memory holds today.
//
// A dial never waits long for it. The brief is kept per agent and refreshed in the background once it is old; a
// call with nothing kept waits at most `waitMs` and otherwise starts without it (the search keeps going and the
// next call has it). The voice model is still told to look up anything the brief does not answer.

const clip=(text,limit)=>{const chars=Array.from(String(text??''));return chars.length<=limit?chars.join(''):chars.slice(0,limit-1).join('')+'…';};
// Identifiers and addresses mean nothing in speech and are not the voice model's to repeat.
const plain=text=>String(text??'').replace(/https?:\/\/\S+/gu,'').replace(/\b(?:ou|oc|on)_[0-9a-f]{16,}\b/gu,'').replace(/[`*_#>|]+/gu,' ').replace(/\s+/gu,' ').trim();

/** The text a brief puts before the call's conversation record (empty when there is nothing). */
export function briefText(results,{maxChars=1600,perItemChars=320}={}){
  const seen=new Set(),lines=[];let total=0;
  for(const row of [...results].sort((a,b)=>(Number(b?.score)||0)-(Number(a?.score)||0))){
    const key=String(row?.path??row?.snippet??'');
    if(!key||seen.has(key))continue;
    const text=clip(plain(row?.snippet),perItemChars);
    if(!text)continue;
    if(total+text.length>maxChars)break;
    seen.add(key);lines.push(`- ${text}`);total+=text.length;
  }
  return lines.length?`【V 的记忆里关于来电者身边的人和事（自动摘录，可能不全、可能过时；这里没写的人、项目和安排，用 memory_search 查）】\n${lines.join('\n')}`:'';
}

/**
 * Kept per conversation (sessionKey), never per agent: one agent also answers other people's conversations, and
 * a brief read for one must not reach another. Each read is the call's own memory_search (`search(query)`, the
 * call's Gateway identity), so the Gateway decides what that conversation may see. `queries` are the deployment's
 * own; with none the brief is always empty and nothing is searched.
 */
export function createMemoryBrief({queries=[],ttlMs=20*60000,waitMs=1500,maxChars=1600,now=Date.now,audit=()=>{}}={}){
  const wanted=queries.map(query=>String(query).trim()).filter(Boolean);
  const kept=new Map();
  function refresh(key,search){
    const entry=kept.get(key)??{text:'',at:0,pending:null};
    if(entry.pending)return entry.pending;
    const startedAt=now();
    entry.pending=Promise.all(wanted.map(query=>Promise.resolve().then(()=>search(query)).catch(()=>[])))
      .then(lists=>{
        const text=briefText(lists.flat(),{maxChars});
        // A failed or empty refresh keeps the brief there was.
        if(text){entry.text=text;entry.at=now();}
        audit({type:'memory.brief-refreshed',ms:now()-startedAt,chars:text.length});
        return entry.text;
      })
      .finally(()=>{entry.pending=null;});
    kept.set(key,entry);
    return entry.pending;
  }
  return {
    enabled:wanted.length>0,
    /** The brief for a call in this conversation: kept text at once, or a short wait for the first one. */
    async get(key,search){
      if(!wanted.length||!key||typeof search!=='function')return '';
      const entry=kept.get(key);
      if(entry?.text){if(now()-entry.at>ttlMs)void refresh(key,search);return entry.text;}
      const pending=refresh(key,search);
      let timer;
      const late=new Promise(done=>{timer=setTimeout(()=>done(''),waitMs);timer.unref?.();});
      try{return await Promise.race([pending,late]);}finally{clearTimeout(timer);}
    },
  };
}
/** Queries from the environment: a JSON array of strings, or nothing. */
export function briefQueriesFromEnv(env=process.env){
  const raw=env.VOICE_MEMORY_BRIEF_QUERIES;
  if(!raw)return [];
  const value=JSON.parse(raw);
  if(!Array.isArray(value)||value.some(item=>typeof item!=='string'))throw Error('VOICE_MEMORY_BRIEF_QUERIES must be a JSON array of strings');
  return value.slice(0,6);
}
