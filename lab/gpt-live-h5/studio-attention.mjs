// The only projection of the task list that can reach the portrait. No task
// identifiers, arguments, progress labels, results or tools in either direction.
const activities=['memory','web','calendar','phone','background'];
const kind=value=>activities.includes(value);
export function paintedAttention(value) {
  if(!kind(value?.activity)||!Number.isFinite(value.weight)||value.weight<=0||value.weight>1)return;
  const milli=n=>Math.round(n*1000)/1000||0;
  const weight=milli(value.weight);
  if(!weight)return;
  const observed={activity:value.activity,weight};
  // Both the client and director project this snapshot. Use the actual
  // gaze target from the drawn frame, never the old additive gaze deltas.
  const {aimX,aimY,brow,pending}=value;
  const ended=Number.isSafeInteger(pending)&&pending>=0&&pending<=99
    ?pending===0:pending===undefined?value.ended:undefined;
  if(Number.isFinite(aimX)&&Math.abs(aimX)<=1&&Number.isFinite(aimY)&&Math.abs(aimY)<=1&&
     Number.isFinite(brow)&&brow>=0&&brow<=.32&&typeof ended==='boolean'){
    return {...observed,aimX:milli(aimX),aimY:milli(aimY),brow:milli(brow),ended};
  }
  return observed;
}
export function attentionInput(value) {
  if(!kind(value?.activity)||!Number.isSafeInteger(value.pending)||value.pending<1||value.pending>99||
     !Number.isFinite(value.elapsed)||value.elapsed<0||value.elapsed>3600||
     (value.waiting!==undefined&&value.waiting!==true))return;
  return {activity:value.activity,pending:value.pending,elapsed:Math.round(value.elapsed*10)/10,
    ...(value.waiting?{waiting:true}:{})};
}
