// Offline rehearsal only. No transport, session, tools, transcript or contacts.
// Events represent an interpreter's structured observations, NOT raw ASR or
// arbitrary model-generated replies. Only the supplied brief can be spoken.
export function reservationBrief({branch, date, times, party, alias}) {
  const label = s => typeof s === 'string' && /^[\p{Script=Han}a-zA-Z· ]+$/u.test(s) && s.trim();
  if (!label(branch) || !label(alias) || !Number.isSafeInteger(party) || party < 1 ||
      typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date ||
      !Array.isArray(times) || !times.length ||
      !times.every(t => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(t))) {
    throw Error('Incomplete reservation brief');
  }
  return Object.freeze({branch,date,times:Object.freeze([...new Set(times)]),party,alias});
}

export function rehearseReservation(input) {
  const {branch,date,times,party,alias} = reservationBrief(input);
  const allowed = new Set(times), preferred = times[0];
  const [,month,day] = date.split('-');
  const slot = time => month + '月' + day + '日' + time + '，' + party + '位';
  let phase = 'branch', selected;
  const proceed = say => ({status:'pending', say});
  const finish = (status, say, detail = {}) => {
    phase = 'done';
    return {status, say, ...detail};
  };
  const review = reason => finish('review', '我先和委托人确认一下，谢谢您。', {reason});
  const exact = e => e.branch === branch && e.date === date && e.party === party && allowed.has(e.time);
  return {
    opening:'您好，我是 AI 助手 V，帮客人订位。请问是' + branch + '吗？',
    next(e) {
      if (phase === 'done') throw Error('Rehearsal already ended');
      if (e.type === 'disconnect') return finish('unknown', '');
      if (e.type === 'deposit' || e.type === 'minimum' || e.type === 'contact') return review(e.type);
      if (e.type === 'wrong-branch') return finish('wrong-branch','不好意思，打扰了。');
      if (phase === 'branch' && e.type === 'branch' && e.branch === branch) {
        phase = 'availability';
        return proceed('请问' + slot(preferred) + '，还有桌吗？');
      }
      if (phase === 'availability') {
        if (e.type === 'full') return finish('full','好的，谢谢您。');
        if (e.type === 'offer') {
          if (!exact(e)) return review('changed-terms');
          selected = e.time;
          phase = 'readback';
          return proceed('麻烦帮我订' + slot(selected) + '，留名' + alias + '。请问已经登记好了吗？');
        }
      }
      if (phase === 'readback' && e.type === 'confirmed' && exact(e) &&
          e.time === selected && e.alias === alias) {
        return finish('confirmed','好的，谢谢您，再见。',{branch, date, time:selected, party, alias});
      }
      return review('unverified');
    },
  };
}
