// Score one original request once. Rows are source utterances, columns are
// the pre-registered listening conditions. Names stay in the private book.
// Keep timing and optional blind listening scores visible independently.
import {isDeepStrictEqual} from 'node:util';
import {compareBook} from './turn-audit.mjs';
import {evaluateCall} from './turn-ledger.mjs';
import {scorePlan} from './duplex-turns.mjs';
import {answerWindow} from './turn-content.mjs';

// After blinding has been lifted, bind each grade back to the answer that
// was actually heard. Do not award the next question for a late response
// to the preceding question merely because a fresh voice was rendered.
function gradesOf(pairs,labels) {
  if (!Array.isArray(pairs) || !pairs.length) throw Error('No listening grades');
  const rows=new Map();
  for (const pair of pairs) {
    const key=pair?.[0]?.key;
    if (!key || pair.length!==2 || rows.has(key) ||
        labels.some((t,i)=>pair[i]?.side!==t || pair[i].key!==key)) throw Error('Unpaired grades');
    rows.set(key,pair);
  }
  let seen=0;
  function check(t,call,run) {
    let heard, correct=true;
    for (const [i,turn] of call.turns.entries()) {
      if (!['reply','follow'].includes(turn.expected)) continue;
      const item=rows.get(call.key+'.'+i)?.[labels.indexOf(t)];
      if (!item || item.complete!==(call.status==='complete') ||
          ['expected','eligible','ok','replyLine','replyMs','cutMs','stopMs'].some(k=>item.turn?.[k]!==turn[k]))
        throw Error('Missing or changed listening trial');
      heard??=run?.trace ? scorePlan(run) : [];
      const window=heard[i] && run.sample ? answerWindow(run.trace,heard[i]) : null;
      if (!isDeepStrictEqual(item.window,window) ||
          !(window ? ['correct','wrong','unclear'].includes(item.grade) : item.grade==='missing'))
        throw Error('Mismatched audible answer');
      seen++;
      if (item.grade!=='correct') correct=false;
    }
    return correct;
  }
  return {check,finish(){
    if (seen!==2*rows.size) throw Error('Unregistered listening grade');
  }};
}

export function compareConditions(book, grid, labels, read, budgetMs=1000, grades) {
  return compareGrid(book,grid,labels,read,budgetMs,grades,2);
}

// One conversation is the unit here. Even a correct answer cannot
// compensate for an earlier false stop, a missed follow-up or a failed
// first dial. Use only the registered calls that require answers.
export function compareDialogues(book, labels, read, grades, budgetMs=1000) {
  const names=Object.keys(book);
  if (!Array.isArray(grades) || names.some(k=>!book[k].clips.some(c=>['reply','follow'].includes(c[2]))))
    throw Error('Include only graded conversations');
  return compareGrid(book,names.map(k=>[k]),labels,read,budgetMs,grades,1);
}

function compareGrid(book,grid,labels,read,budgetMs,grades,minimum) {
  const n=grid[0]?.length, names=grid.flat();
  if (!Number.isFinite(budgetMs) || budgetMs<=0 || !(n>=minimum) ||
      grid.some(row=>!Array.isArray(row) || row.length!==n) ||
      new Set(names).size!==names.length || names.length!==Object.keys(book).length ||
      !names.every(k=>Object.hasOwn(book,k)) ||
      new Set(names.map(k=>book[k].key)).size!==names.length) throw Error('Incomplete condition matrix');
  for (const row of grid) {
    const goals=row.map(k=>JSON.stringify(book[k].clips.map(c=>c[2])));
    if (new Set(goals).size!==1) throw Error('Inconsistent expected actions');
  }
  // Use the same validated receipt throughout, even if an operator copies
  // another trial into the evidence directory during the audit.
  const trials=new Map(labels.map(t=>[t,new Map(names.map(k=>[k,read(t,k)]))]));
  const get=(t,k)=>trials.get(t).get(k);
  const {commits,planSet,preflightFailures}=compareBook(book,labels,get,names);
  const review=grades===undefined?null:gradesOf(grades,labels);
  const leadIn=labels.map(()=>({planned:0,observed:0,interrupted:0}));
  const results=grid.map(row=>row.map(k=>labels.map(t=>{
    const {run,preflight}=get(t,k);
    const call=evaluateCall(book[k],run);
    const fast=call.ok && call.turns.every(x=>!['listen','take','reply'].includes(x.expected) ||
      (Number.isFinite(x.stopMs) && x.stopMs<=budgetMs && !x.returned));
    // A false hold on the announcement can be released before the
    // annotated caller arrives. Ordinary target scoring cannot see it.
    const counts=leadIn[labels.indexOf(t)];
    let clean=true;
    for (const [i,clip] of book[k].clips.entries()) {
      const [, ,intent,when, , , ,onset]=clip;
      if (!(onset>0) || !intent || !['elapsed','speaking'].includes(when)) continue;
      counts.planned++;
      const at=run?.clips[i]?.at;
      if (!Number.isFinite(at) || !(run.trace?.until>=at+onset)) {
        clean=false;
        continue;
      }
      counts.observed++;
      if (run.trace.events.some(e=>e.at>=at && e.at<at+onset && (e.type==='held' || e.type==='cut'))) {
        counts.interrupted++;
        clean=false;
      }
    }
    return {ok:call.ok,fast,clean,correct:review?.check(t,call,run),preflight:!!preflight};
  })));
  review?.finish();
  const count=(first,fast,clean=false,heard=false)=>{
    const bins=()=>Array(n+1).fill(0);
    const report={both:0,gained:0,lost:0,neither:0,a:bins(),b:bins()};
    for (const row of results) {
      const [a,b]=labels.map((_,j)=>row.filter(pair=>{
        const side=pair[j];
        return (!first || !side.preflight) && (!clean || side.clean) &&
          (!heard || side.correct) && (fast?side.fast:side.ok);
      }).length);
      report.a[a]++;
      report.b[b]++;
      report[a===n?(b===n?'both':'lost'):(b===n?'gained':'neither')]++;
    }
    return report;
  };
  const score=first=>({whole:count(first,false),withinBudget:count(first,true),
    uninterruptedLeadInAndWithinBudget:count(first,true,true),...(review && {
      correctContentAndWhole:count(first,false,false,true),
      correctContentAndCleanWithinBudget:count(first,true,true,true)})});
  return {commits,planSet,preflightFailures,budgetMs,leadIn,sources:grid.length,conditions:n,
    firstAttempt:score(true),all:score(false)};
}
