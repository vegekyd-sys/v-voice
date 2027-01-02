// Optional Ultra portrait. One bounded visual decision, never a routing,
// turn-taking, permission, tool or speech decision. No generated strings
// are sent to the renderer. The caller and V remain the only speakers.
function spatialCue(value,role,partial,questions) {
  const {subject:{criteria:subject},direction:{criteria:direction},extent:{criteria:extent}}=questions;
  const safe=(field,key,fallback)=>typeof value?.[field]==='string'&&Object.hasOwn(key,value[field])?value[field]:fallback;
  let size=safe('extent',extent,'quiet');
  if(role==='user'){
    return {subject:'partner',direction:'stay',extent:size==='slight'?'slight':'quiet'};
  }
  const who=safe('subject',subject,null),where=safe('direction',direction,null);
  if(role!=='assistant'||!who||!where)return {subject:'neutral',direction:'stay',extent:'quiet'};
  if(partial&&size==='broad')size='clear';
  return {subject:who,direction:where,extent:size};
}

const signals = new Set(['soft','even','bright','rising','falling','animated']);
const pick = (answer, choices) => answer?.type === 'choice' && Object.hasOwn(choices, answer.choice) &&
  typeof answer.choice === 'string' ? answer.choice : null;

export function portraitResponder(evaluate,{question,spaceQuestions,purpose},now=Date.now) {
  const expressions=question.look.criteria, gestures=question.gesture.criteria;
  const continuous={look:question.look,movement:question.movement,...spaceQuestions};
  const owners=new Map();
  const forget=owner=>{owners.get(owner)?.controller?.abort();owners.delete(owner);};
  async function select({owner,context,isCurrent}) {
    const start=now();
    const outcome=(reason,data={})=>({reason,revision:context.revision,durationMs:now()-start,...data});
    const turns=context.turns.slice(-4).map(({role,text})=>({role,text:text.trim().slice(-220)})).filter(t=>t.text);
    if(!turns.length||!evaluate||!owner)return outcome('unavailable');
    const prior=owners.get(owner);
    if(prior && (start-prior.at<250 || (prior.count>=600 && start-prior.since<900000)))return outcome('rate_limited');
    prior?.controller?.abort();
    const controller=new AbortController();
    const next=prior&&start-prior.since<900000;
    const entry={controller,at:start,since:next?prior.since:start,count:next?prior.count+1:1};
    owners.set(owner,entry);
    if(owners.size>64)forget(owners.keys().next().value);
    const timer=setTimeout(()=>controller.abort(),1550);
    timer.unref?.();
    try{
      const state={
        purpose,
        turns, speaking:turns.at(-1).role, unfinished:context.partial===true,
        tone:signals.has(context.tone)?context.tone:'unknown'
      };
      const spatial=context.spatial===true;
      const raw=await evaluate(state,spatial?continuous:question,controller.signal);
      if(controller.signal.aborted||owners.get(owner)!==entry||!isCurrent())return outcome('superseded');
      const look=pick(raw?.answers?.look,expressions);
      const movement=pick(raw?.answers?.movement,question.movement.criteria)??'still';
      if(!look)return outcome('invalid');
      if(spatial){
        const axes=Object.fromEntries(Object.entries(spaceQuestions).map(([k,q])=>[k,pick(raw?.answers?.[k],q.criteria)]));
        return outcome('selected',{look,movement,space:spatialCue(axes,state.speaking,state.unfinished,spaceQuestions)});
      }
      const cue=pick(raw?.answers?.gesture,gestures);
      const hearing=state.speaking==='user';
      const gesture=cue&&(!hearing||cue==='listen'||!state.unfinished&&['ease','heart'].includes(cue))?cue:'rest';
      return outcome('selected',{look,movement,gesture});
    }catch{
      return outcome(controller.signal.aborted?'expired':'unavailable');
    }finally{clearTimeout(timer);}
  }
  return {select,forget};
}
