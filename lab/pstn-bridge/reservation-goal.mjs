// A per-call goal, not a dialer or a booking API. Model observations are
// rehearsal evidence only. No network, user session, contacts or free-form notes.
import {reservationBrief} from './reservation.mjs';

const tool = {
  type:'function', name:'reservation_update',
  description:'记录前台刚刚明确提供的新事实。一次一个，不确定就先澄清。unavailable 只排除指定时间；full 表示当晚普通座全满。fee 是收费包间，不是可直接接受的座位。reopened 仅当前台明确告知原先满座时间刚退桌、重新有位且符合条件时使用。offer 只指符合要求的普通座；confirmed 必须在复述后另听到店员明确登记。',
  parameters:{type:'object', additionalProperties:false, required:['event'],properties:{
    event:{type:'string',enum:['unavailable','full','fee','fee_known','waitlist','reopened','offer','confirmed','stop']},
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
  const state = () => [
    branch+'，'+date+'，'+party+'位，留名'+alias+'。只接受普通座，无额外收费，靠窗优先。',
    terminal === 'not-booked' ? '暂未订位，电话仍接通。不主动追问；若店员主动提供刚退的合规新座，用 reopened 继续核实并办理，不能说电话已经结束。' :
    terminal ? '演练结束：'+terminal+'。只简短道别，不再追问。' :
      offered ? '待核实登记：'+offered+'。复述门店、日期、时间、人数和留名，等待前台确认。' :
      remaining.size ? '尚可询问（按优先顺序）：'+[...remaining].join('、')+'。已否定的时段不再问。' :
      '普通座已满。不要重复问普通座。只收集新选项，否则道谢结束。',
    offered ? "此前收费仅指包间，与新普通座无关。" : fee ? (amount === undefined ? '有额外费用，问清金额即可，不要承诺。' : '额外收费'+amount+'元已知，不再问金额，也不接受。') : '',
    waitlist ? '已知可候补，只带回信息，不代排队。' : '',
  ].filter(Boolean).join('\n');
  const reject = reason => ({ok:false,reason,state:state()});
  return {
    kind:'reservation', title:'代客订位演练',tools:[tool],state,
    instructions:`你是主动给餐厅打电话的 AI 助手 V。前台开口后自报身份，核对分店并询问首选时间。自然口语，每轮只问一个尚未解答的问题。
按最新进度行动。明确包间金额时先用 fee_known 记录金额，再回应或道别。新事实先用 reservation_update 记录，再根据结果回复。听到孤立数字先问含义。没位时考虑其他获准时段、问清包间费用或候补可能，不要反复索要同一条件；没有新选项就结束。前台主动提出退桌可用时用 reopened 更新，不主动重问。offer、reopened 和 confirmed 都要填本次门店、日期、时间、人数、留名，免费不要填 yuan。听到已登记后记录 confirmed 并复述时间、人数和保留截止时间再告别。未明确授权的条件只收集不承诺，不给电话、不付款、不留候补。不能把有位说成已订。
这是封闭演练，只有本次订位能力。无关请求简短婉拒，不因此重问上个问题。对方说再见或不继续就记录 stop，结束后不恢复私人助理身份。`,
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
    result() {return {status:terminal ?? 'unknown', ...(terminal==='confirmed'?{time:offered}:{}),fee,amount,waitlist};},
    call(name, a) {
      if (name !== tool.name || terminal === 'confirmed' || !turn || !a || typeof a !== 'object') return reject('inactive');
      if (terminal === 'not-booked' && (a.event !== 'reopened' || turn <= stopTurn)) return reject('inactive');
      switch (a.event) {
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
