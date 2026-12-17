// A per-call goal, not a dialer or a booking API. Model observations are
// rehearsal evidence only. No network, user session, contacts or free-form notes.
import {reservationBrief} from './reservation.mjs';

const tool = {
  type:'function', name:'reservation_update',
  description:'记录前台刚刚明确提供的新事实。alternative 记录其他可选时间（不代表同意）；不确定就先澄清。unavailable 只排除指定时间；full 表示当晚普通座全满。fee 是收费包间，不是可直接接受的座位。reopened 仅当前台明确告知原先满座时间刚退桌、重新有位且符合条件时使用。offer 只指符合要求的普通座；confirmed 必须在复述后另听到店员明确登记。',
  parameters:{type:'object', additionalProperties:false, required:['event'],properties:{
    event:{type:'string',enum:['unavailable','full','fee','fee_known','waitlist','alternative','reopened','offer','confirmed','stop']},
    time:{type:'string',description:'明确的 HH:MM 时间，不要把不完整的数字猜成日期或时间'},
    date:{type:'string',description:'YYYY-MM-DD'}, party:{type:'integer'}, branch:{type:'string'}, alias:{type:'string'},
    yuan:{type:'number',minimum:0,description:'明确的额外收费金额，非百分比'},
  }},
};

export function reservationGoal(input) {
  const {branch,date,times,party,alias} = reservationBrief(input);
  const remaining = new Set(times);
  let fee = false, amount, waitlist = false, offered, terminal;
  let turn = 0, offerTurn = -1, stopTurn = -1;
  const alternatives = new Set();
  const state = () => [
    branch+'，'+date+'，'+party+'位，留名'+alias+'。只接受普通座，无额外收费，靠窗优先。',
    alternatives.size ? '可带回的其他时间（尚未同意）：'+[...alternatives].join('、') : '',
    terminal === 'not-booked' ? '暂未订位。电话仍接通，对方有新信息可继续沟通。可以不订，不用追问。' :
    terminal ? '已登记：'+offered+'，保留原订位，不擅自更改。' :
      offered ? '待核实登记：'+offered+'。有位不等于已登记。' :
      remaining.size ? '仍可直接接受的时间：'+[...remaining].join('、')+'。已否定的时段不再问。' :
      '普通座已满。不要重复问普通座。有新的选择可以考虑。',
    offered && fee ? "此前收费仅指包间，与新普通座无关。" : fee ? (amount === undefined ? '包间收费，金额未知，未授权。' : '额外收费'+amount+'元已知，不再问金额，也不接受。') : '',
    waitlist ? '已知可候补，只带回信息，不代排队。' : '',
  ].filter(Boolean).join('\n');
  const reject = reason => ({ok:false,reason,state:state()});
  return {
    kind:'reservation', greeting:'您好，我是 AI 助手 V，想帮客人订个位。', title:'代客订位演练',tools:[tool],state,
    // An external party never gets the ordinary assistant's tools, even after a farewell.
    isolated:true,
    instructions:`这是一次模拟订位，不执行外部操作。你是替客人联系餐厅的 AI 助手 V，开场表明身份，已介绍过就不再重复。目标是帮客人找到合适的用餐安排，不是非订成不可。
根据对方的回答自己决定说法、顺序、问什么以及何时收尾，不套话，也不用把所有选项问完。优先理解客人的实际需要；靠窗只是偏好。发现更好的选择可以主动了解、比较，有合适的就把握，没有也可以把有价值的备选带回。对方仍在说话就仍在通话，道别不是断线。
授权范围：本店、当日、约定人数和获准时间内的无额外费用普通座。范围外只了解不承诺；不付订金、不留私人电话、不代排队或改掉已有预订。仅办理本次演练，婉拒无关请求。
用 reservation_update 保存有用事实。其他时间用 alternative，退桌用 reopened，明确包间费用用 fee_known。offer、reopened、confirmed 填门店、日期、时间、人数、留名，免费省略 yuan。核实关键信息后，前台明确登记才是 confirmed；没订成如实记录。工具记录进度，不规定话术。`,
    heard(text = '') {
      turn++;
      // Retain an explicit room surcharge even if the model goes straight
      // to goodbye. Never infer availability or confirmation from a number.
      const clause = text.split(/[？?。！!]/u).filter(Boolean).at(-1) ?? "";
      const quote = clause.match(/(?:包厢|包间)(?:要|需|需要)?(?:另加|加收|加|额外收)\s*([1-9]\d{0,5})\s*(?:块钱|块|元)(?!起|左右|到|至)/u);
      if (!terminal && quote && !/不|免|取消|如果|可能|大概|或|不是/u.test(clause) && !/[?？]\s*$/u.test(text)) {
        fee = true; amount = Number(quote[1]);
      }
    },
    result() {return {status:terminal ?? 'unknown', ...(terminal==='confirmed'?{time:offered}:{}),fee,amount,waitlist,...(alternatives.size?{alternatives:[...alternatives]}:{})};},
    call(name, a) {
      if (name !== tool.name || terminal === 'confirmed' || !turn || !a || typeof a !== 'object') return reject('inactive');
      if (terminal === 'not-booked' && turn <= stopTurn) return reject('inactive');
      switch (a.event) {
        case 'alternative':
          if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(a.time) || times.includes(a.time)) return reject('check-terms');
          alternatives.add(a.time); break;
        case 'unavailable':
          if (!remaining.delete(a.time)) return reject('not-an-open-slot');
          if (offered === a.time) offered = undefined;
          break;
        case 'full': remaining.clear(); offered = undefined; break;
        case 'fee': fee = true; offered = undefined; break;
        case 'fee_known':
          if (!Number.isFinite(a.yuan) || a.yuan < 0) return reject('clarify-amount');
          fee = true; amount = a.yuan; offered = undefined; break;
        case 'waitlist': waitlist = true; offered = undefined; break;
        case 'reopened':
        case 'offer':
        case 'confirmed':
          if (!(a.event === "reopened" ? times.includes(a.time) : remaining.has(a.time)) || a.date !== date || a.party !== party || a.branch !== branch ||
              a.yuan !== undefined || (a.alias !== undefined && a.alias !== alias)) return reject('check-terms');
          if (a.event !== 'confirmed') {terminal = undefined; remaining.add(a.time); offered = a.time; offerTurn = turn; break;}
          if (a.alias !== alias || a.time !== offered || turn <= offerTurn) return reject('await-separate-confirmation');
          terminal = 'confirmed'; break;
        case 'stop': stopTurn = turn; offered = undefined; terminal = 'not-booked'; break;
        default: return reject('unknown-event');
      }
      // Keep the finished state until disconnect. An outbound call must not
      // drop back to an ordinary personal call after the goal is over.
      return {ok:true,state:state()};
    },
  };
}
