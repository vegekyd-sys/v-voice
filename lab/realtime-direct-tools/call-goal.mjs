// A goal on a call: something the call is now for ("teach this lesson to the end"; later "book the table", "get the
// parcel redelivered"), carried by the call's own voice agent instead of taking the call over. The call keeps its
// instructions, its tools and its conversation; the goal adds its own rules and tools on top, and its state is put in
// front of the model on every request, so every word the caller says is understood inside the goal and the agent
// decides what comes next (do the goal's next step, answer and come back, ask whether to go on), never a fixed phrase.
//
// A goal is a plain object:
//   kind, title               what it is ("lesson", "讲完《…》")
//   instructions              its rules, added to the call's for as long as it is on
//   tools                     its tools ({type:'function', name, description, parameters}), added to the call's
//   drops                     names of the call's own tools it stands in for while it is on (they come back after)
//   state()                   its current state, one short text: given to the model at the end of every request
//   call(name, args)          runs one of its tools: a result for the model ({..., end: true} ends the goal)
//   speechRate()              optional relative synthesis rate for this reply (0 = normal pace)
//   ownsTurn()                true while the caller's words are the goal's to judge, not a turn of the model's
//                             (a lesson in silent mode: the teacher is talking to the class)

export const GOAL_RULES = `# 目标模式
这通电话现在有一个进行中的目标（规则在下面，进度在每一轮最后的【进行中的目标】里）。
- 对方说的每一句话，都先放在这个目标里理解。跟目标有关的，用目标给的工具去做；做完以后，你自己判断目标下一步该怎么走——接着做、先回应再继续、还是问一句对方的意思——不要等对方说某个固定的词。
- 跟目标无关的事，可以用你平常的能力简短办掉（一两句话），然后自然地把话题带回目标。
- 目标做完了，或者对方明确不想要了，就用目标的工具结束它，回到平常的通话。`;

/** The state line the model reads at the end of a request. */
export function goalNote(goal) {
  let state = '';
  try { state = String(goal?.state?.() ?? '').trim(); } catch {}
  return state ? `【进行中的目标】${goal.title ? goal.title + '\n' : ''}${state}` : '';
}

/** Whether `name` is one of the goal's tools. */
export const goalHandles = (goal, name) => Boolean(goal?.tools?.some(tool => tool?.name === name));
