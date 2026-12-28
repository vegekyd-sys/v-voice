// `v-voice calls … --table`: the service returns JSON; this only lays it out for a terminal.
// Ships in the CLI package, so it imports nothing but the contract.
import {CALL_ENTRY_LABELS as ENTRY_LABELS} from './voice-cli-contract.mjs';

const TERMINALS = {web: '网页', ios: 'App', device: '设备', cli: 'CLI'};
const width = text => [...String(text)].reduce((n, ch) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u.test(ch) ? 2 : 1), 0);
const fit = (text, max) => {
  let out = '', used = 0;
  for (const ch of String(text ?? '')) { const w = width(ch); if (used + w > max - (width(text) > max ? 1 : 0)) return out + '…'; out += ch; used += w; }
  return out;
};
const pad = (text, size) => { const value = fit(text, size); return value + ' '.repeat(Math.max(0, size - width(value))); };
const table = (columns, rows) => [columns.map(([title, size]) => pad(title, size)).join(' ').trimEnd(),
  ...rows.map(row => columns.map(([, size], i) => pad(row[i] ?? '', size)).join(' ').trimEnd())].join('\n');

const parts = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
export function clock(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '—';
  const [day, time] = parts.format(new Date(at)).split(' ');
  return day === parts.format(new Date(now)).split(' ')[0] ? time : day.slice(5) + ' ' + time.slice(0, 5);
}
export function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
const kind = value => ENTRY_LABELS[value] ?? value ?? '—';

export function renderActive(result, now = Date.now()) {
  const calls = result.calls ?? [], connecting = calls.filter(c => c.connecting).length;
  const head = `现在 ${calls.length - connecting} 通在打${connecting ? `，${connecting} 通正在建连` : ''} · 后台任务 ${result.backgroundTasks ?? 0}`;
  if (!calls.length) return head + '\n';
  return head + '\n\n' + table([['开始', 9], ['时长', 8], ['入口', 12], ['名称', 18], ['来电人', 10], ['模型', 22], ['端', 5], ['状态', 6]],
    calls.map(c => [clock(c.startedAt, now), duration(c.durationMs), kind(c.entryKind), c.label ?? '—', c.caller ?? '—', c.model ?? '—', TERMINALS[c.terminal] ?? '—', c.connecting ? '建连中' : '通话中'])) + '\n';
}

export function renderList(result, now = Date.now()) {
  const sessions = result.sessions ?? [];
  const calls = sessions.reduce((n, s) => n + s.calls, 0);
  const head = `${clock(result.window?.since, now)} 起 · ${result.total ?? sessions.length} 个会话 · ${calls} 通电话${result.truncated ? '（只显示前 ' + sessions.length + ' 个）' : ''}`;
  if (!sessions.length) return head + '\n';
  return head + '\n\n' + table([['最近一次', 12], ['次数', 4], ['总时长', 8], ['入口', 12], ['名称', 18], ['模型', 22], ['怎么结束', 18], ['sessionKey', 60]],
    sessions.map(s => [clock(s.lastCall.startedAt, now), String(s.calls), duration(s.totalMs), kind(s.entryKind), s.label ?? '—', s.models.join(','), s.lastCall.ended ?? '未结束', s.sessionKey])) + '\n';
}

const SPEAKER = {user: '对方', assistant: 'V', tool: '工具'};
export function renderMessages(result, now = Date.now()) {
  const byCall = new Map((result.calls ?? []).map(c => [c.voiceSessionId, c]));
  const lines = [`${byCall.size} 通电话 · ${result.total ?? 0} 条${result.truncated ? `（只显示最后 ${result.messages.length} 条）` : ''}`];
  let current = null;
  for (const message of result.messages ?? []) {
    if (message.voiceSessionId !== current) {
      current = message.voiceSessionId;
      const call = byCall.get(current) ?? {};
      lines.push('', `── ${clock(call.startedAt, now)} 通话 ${current} · ${kind(call.entryKind)}${call.label ? ' ' + call.label : ''} · ${call.model ?? '—'} · ${duration(call.durationMs)} · ${call.ended ?? '未结束'}`);
    }
    const m=message.tool?.media;
    const detail=m?' · '+[m.upper,m.operation,m.requested&&('请求:'+m.requested),'回执:'+(m.confirmed??'未确认'),m.mode,m.refs?.map(r=>r.source+':'+(r.id??'?')).join('+'),m.resultId,m.shown===true?'已确认展示':null,m.chat].filter(Boolean).join(' '):'';
    const text = message.role === 'tool' ? `${message.tool.name ?? '?'} → ${message.tool.status}${detail}` :
      message.text + (message.partial ? '（未说完）' : '') + (message.source ? ` [${message.source}]` : '');
    lines.push(`${clock(message.at, now).padEnd(11)} ${pad(SPEAKER[message.role] ?? message.role, 4)} ${text.replace(/\s*\n\s*/gu, ' ')}`);
  }
  return lines.join('\n') + '\n';
}

export const RENDERERS = {'calls.active': renderActive, 'calls.list': renderList, 'calls.messages': renderMessages};
