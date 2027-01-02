// A short-lived, per-call view of the visible renderer. This never subscribes
// to the motion journal. No audio, text, identity or model instructions from
// the page are accepted here. Only a server-admitted movement may be named.
import {bothWaving,smileLevel} from './studio-repertoire.mjs';
const own=(o,k)=>Object.hasOwn(o,k);
const phases=['visible','off','acting','wave','completed','interrupted'];
const serial=n=>Number.isSafeInteger(n)&&n>=0;
const lease=10_000, lifetime=6_000;
function valid(p,{poses,hands}){
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length!==(own(p,'smileEyes')?8:7)||
    p.v!==1||!serial(p.seq)||!p.seq||!serial(p.epoch)||!serial(p.revision)||
    !phases.includes(p.phase)||typeof p.pose!=='string'||!own(poses,p.pose)||
    typeof p.hand!=='string'||!(p.hand==='none'||own(hands,p.hand)))return false;
  if(own(p,'smileEyes')&&(!(smileLevel(p.smileEyes)>0)||!['acting','wave'].includes(p.phase)))return false;
  if(p.phase==='visible'||p.phase==='off')return !p.revision&&p.hand==='none';
  return !!p.revision&&(p.phase==='acting'?p.hand!=='both':p.hand!=='none');
}

export function createStudioBody(profile,now=()=>performance.now()){
  const {poses,expressions,hands,instruction,words}=profile;
  const choices=new Map();
  let closing=null;
  let seq=0,epoch=-1,revision=0,active=false,at=-Infinity,pose='',acting=null,wave=null;
  // A selection can arrive before an older draw finishes uploading.
  // Keep this cursor separate from the last *observed* revision.
  let selectedId=0,selectedEpoch=-1,generation=-1,requested=false;
  function suspend(){
    active=false;
    choices.clear();
    closing=wave=acting=null;
    requested=false;
    pose='';
  }
  function selected(result,{role,partial,from}={}){
    const {revision:id,studio}=result;
    const c=studio?.choice,gen=studio?.generation;
    if(result.reason!=='selected'||!serial(id)||id<=selectedId||!serial(studio?.epoch)||
       studio.epoch<Math.max(epoch,selectedEpoch)||!c||
       gen!==undefined&&(!serial(gen)||gen<generation))return;
    if(studio.epoch!==selectedEpoch||serial(gen)&&gen!==generation){
      // ASR finalizes the current utterance in another request generation.
      // A director who leaves this same beat running can receive the rise
      // after the final caption. Preserve the original grant, not credit.
      // Other generations, cuts or a fresh turn inherit no grant.
      closing=null;
      const prior=serial(from)&&choices.get(from);
      const attached=role==='user'&&!partial&&prior?.fragment&&gen===generation+1&&
        studio.epoch===selectedEpoch&&prior.epoch===epoch&&now()-prior.at<=lifetime;
      const continuing=attached&&c.reading==='hold'&&c.intent==='hold'&&
        (!studio.proposal||studio.proposal.intent==='hold');
      const moving=attached&&wave?.revision===from&&wave.phase==='wave';
      choices.clear();
      if(continuing){
        choices.set(from,{...prior,fragment:false});
        if(prior.intent==='wave'&&wave?.revision!==from)wave={at:prior.at,phase:'pending'};
      }else if(moving){
        if(c.intent==='wave'||studio.proposal?.intent==='wave')closing={...prior,revision:from};
        else choices.set(from,{...prior,fragment:false});
      }
      acting=null;
      if(!continuing&&wave?.phase==='wave')wave.liveUntil=-Infinity;
      requested=false;
    }
    selectedId=id;
    selectedEpoch=studio.epoch;
    if(serial(gen))generation=gen;
    const t=now();
    // A fresh caller cue supersedes the previous result even if the wrist
    // is busy and admission substituted a hold. An ASR fragment or the
    // assistant echoing the request does not erase a genuine receipt.
    const caller=role==='user'||role===undefined&&(!requested||gen===undefined);
    if(caller&&!partial&&
       (c.intent==='wave'||studio.proposal?.intent==='wave')){
      choices.clear();
      acting=null;
      requested=true;
      wave={at:t,phase:'pending'};
    }
    if(c.intent!=='wave'&&!own(expressions,c.intent))return;
    const limbs=c.intent==='wave'&&bothWaving(c.reading)?'both':c.hand;
    choices.set(id,{epoch:studio.epoch,at:t,intent:c.intent,hand:limbs,smile:profile.smiles?.includes(c.reading)===true,
      fragment:role==='user'&&partial===true&&c.reading!==undefined});
    while(choices.size>8)choices.delete(choices.keys().next().value);
  }
  function accept(p){
    if(!valid(p,profile)||p.seq<=seq||p.epoch<epoch||p.epoch<selectedEpoch&&p.phase!=='off')return false;
    const t=now(),id=p.revision;
    if(active&&t-at>lease)suspend();
    if(id){
      // Confirm the old wrist stopped without attributing it to the new
      // request or refreshing the lifetime of either body or pose.
      if(closing&&id===closing.revision&&id===revision&&p.epoch===closing.epoch&&
          t-closing.at<=lifetime&&p.hand===closing.hand&&p.phase==='interrupted'){
        seq=p.seq;
        closing=null;
        return true;
      }
      const c=choices.get(id);
      if(!c||c.epoch!==p.epoch||t-c.at>lifetime||id<revision||own(p,'smileEyes')&&!c.smile||
        (p.hand!=='none'&&p.hand!==c.hand))return false;
      if(p.phase==='acting'){
        if(id===revision||c.intent==='wave')return false;
        acting={at:t,label:expressions[c.intent],hand:hands[p.hand],smile:own(p,'smileEyes')};
      }else{
        if(c.intent!=='wave')return false;
        if(p.phase==='wave'){
          if(id===revision)return false;
        }else if(wave?.revision!==id||wave.phase!=='wave'||epoch!==p.epoch)return false;
        acting=own(p,'smileEyes')?{at:t,smile:true}:null;
        // A slow upload proves past motion, not another 1.2s of live motion.
        wave={at:t,revision:id,phase:p.phase,hand:hands[p.hand],liveUntil:Math.min(t+1200,c.at+1700)};
      }
      revision=id;
    }
    seq=p.seq;
    if(epoch!==p.epoch){
      if(!id)acting=null;
      if(wave?.phase==='wave'&&wave.revision!==id)wave=null;
      epoch=p.epoch;
    }
    if(p.phase==='off'){suspend();return true;}
    at=t;
    active=true;
    pose=poses[p.pose];
    return true;
  }
  function note(){
    const t=now();
    if(!active||t-at>lease)return '';
    const facts=[];
    if(pose&&t-at<1400)facts.push(words.pose+pose);
    if(acting&&t-acting.at<2200){
      if(acting.label)facts.push(words.action+acting.label+words.suffix+(acting.hand?'，'+acting.hand+words.ending:''));
      if(acting.smile)facts.push(words.smile);
    }
    if(wave?.phase==='pending'&&t-wave.at<24000){
      facts.push(words.pending);
    }else if(wave&&t-wave.at<24000){
      const side=wave.hand;
      facts.push(wave.phase==='completed'?words.completed+side:
        wave.phase==='interrupted'?words.interrupted+side+words.breakEnd:
        t<wave.liveUntil?words.live+side+words.liveEnd:
        words.settling+side+words.settleEnd);
    }else facts.push(words.absent);
    return instruction+'\n'+facts.join('。')+'。';
  }
  return {selected,accept,note,suspend};
}
