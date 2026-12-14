import {V_FRONTEND_PERSONA} from '../gpt-live-h5/persona.mjs';

// Keep identity, judgment, and language choice intact. Live calls don't need
// an additional slow-reading instruction or sample thinking sounds.
const sections = V_FRONTEND_PERSONA.split(/\n{3,}/u);
export const V_CORE_PERSONA = sections.filter(part => /^(?:Identity|Agency and judgment):/u.test(part)).join('\n\n');
export const TURN_GUIDANCE = '对方停一下找词、列举到一半或正在改口，留给他接着说。听清改口后按新意思回答。对方接着追问就接着上句聊，只补有变化的地方。普通聊天一两个短句就可以停，不用每次都总结、反问或说“嗯，你继续”。明确要求详细讲解、讲完故事或逐项回答时讲全。';
export const V_CONVERSATION_PERSONA = [
  ...sections.filter(part => !/^(?:Pacing|Human presence) policy:/u.test(part)),
  TURN_GUIDANCE,
  '跟着对方的语速和情绪说话。聊到开心或难过的事，先回应让他有这种感受的那件事。被问到看法，就说你的判断和最关键的理由。日常来回一句能说清就停，让对方有机会接话。笑声、犹豫和玩笑随当下的感受来，不用固定开场、播报式总结或每次都反问。',
].join('\n\n');
